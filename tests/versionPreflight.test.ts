import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SwivalAgentConfig } from "../extensions/agents.js";
import {
	compareSemver,
	evaluateSwivalVersion,
	parseSemver,
	preflightSwivalVersion,
	RECOMMENDED_SWIVAL_VERSION,
	MIN_COMPATIBLE_SWIVAL_VERSION,
	resetSwivalVersionCache,
	runSingleSwival,
	runSingleSwivalAsync,
} from "../extensions/index.js";

describe("version preflight semantics", () => {
	beforeEach(() => {
		resetSwivalVersionCache();
	});

	afterEach(() => {
		resetSwivalVersionCache();
	});

	it("parses valid semver strings and noisy CLI output", () => {
		expect(parseSemver("1.0.44")).toEqual([1, 0, 44]);
		expect(parseSemver("v1.0.40")).toEqual([1, 0, 40]);
		expect(parseSemver("1.0.44-alpha.1")).toEqual([1, 0, 44]);
		expect(parseSemver("swival 1.0.44")).toEqual([1, 0, 44]);
		expect(parseSemver("swival v1.0.40")).toEqual([1, 0, 40]);
		expect(parseSemver("warning: deprecation\n0.9.0")).toEqual([0, 9, 0]);
		expect(parseSemver("not-a-version")).toBeNull();
	});

	it("evaluates noisy CLI output correctly", () => {
		expect(evaluateSwivalVersion("swival 0.9.0").isIncompatible).toBe(true);
		expect(evaluateSwivalVersion("warn: check\nswival 1.9.7").isIncompatible).toBe(true);
		expect(evaluateSwivalVersion("warn: check\nswival 1.9.8").isIncompatible).toBe(false);
		expect(evaluateSwivalVersion(`swival ${RECOMMENDED_SWIVAL_VERSION}`).isOutdated).toBe(false);
	});

	it("compares semver correctly", () => {
		expect(compareSemver("1.0.44", "1.0.40")).toBeGreaterThan(0);
		expect(compareSemver("1.0.40", "1.0.44")).toBeLessThan(0);
		expect(compareSemver("1.0.44", "1.0.44")).toBe(0);
		expect(compareSemver("2.0.0", "1.99.99")).toBeGreaterThan(0);
	});

	it("treats the recommended version as up to date", () => {
		const check = evaluateSwivalVersion(RECOMMENDED_SWIVAL_VERSION);
		expect(check.isOutdated).toBe(false);
		expect(check.isIncompatible).toBe(false);
		expect(check.advisoryMessage).toBeUndefined();
		expect(check.errorMessage).toBeUndefined();
	});

	it("treats 1.9.7 as incompatible, not just outdated", () => {
		const check = evaluateSwivalVersion("1.9.7");
		expect(check.isOutdated).toBe(true);
		expect(check.isIncompatible).toBe(true);
		expect(check.errorMessage).toContain(MIN_COMPATIBLE_SWIVAL_VERSION);
		expect(check.errorMessage).toContain("uv tool upgrade swival");
	});

	it("treats missing/undefined version as incompatible", () => {
		const check = evaluateSwivalVersion(undefined);
		expect(check.isOutdated).toBe(true);
		expect(check.isIncompatible).toBe(true);
		expect(check.errorMessage).toContain("Could not determine installed Swival version");
	});

	it("treats unparseable version string as incompatible", () => {
		const check = evaluateSwivalVersion("not-a-version");
		expect(check.isOutdated).toBe(true);
		expect(check.isIncompatible).toBe(true);
		expect(check.errorMessage).toContain("could not be parsed as semver");
	});

	it("caches version probe and re-evaluates when cache is cleared", async () => {
		let callCount = 0;
		const mockExec = async () => {
			callCount++;
			return RECOMMENDED_SWIVAL_VERSION;
		};

		const check1 = await preflightSwivalVersion(mockExec);
		const check2 = await preflightSwivalVersion(mockExec);
		expect(callCount).toBe(1);
		expect(check1.isOutdated).toBe(false);
		expect(check2.isOutdated).toBe(false);

		resetSwivalVersionCache();
		await preflightSwivalVersion(mockExec);
		expect(callCount).toBe(2);
	});

	it.each([
		{ version: "1.9.7", sandbox: "builtin", error: /minimum required: 1\.9\.8/ },
		{ version: "1.9.8", sandbox: "builtin" },
		{ version: "1.9.9", sandbox: "builtin" },
		{ version: "1.9.9", sandbox: "agentfs", error: /verified with Swival 1\.9\.8/ },
	] as const)("checks real version preflight before $sandbox launch with $version", async (sample) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "swival-version-"));
		try {
			const bin = path.join(root, "bin"), cwd = path.join(root, "cwd"), artifacts = path.join(root, "artifacts");
			const observed = path.join(root, "observed");
			for (const dir of [bin, cwd, artifacts]) fs.mkdirSync(dir);
			fs.writeFileSync(path.join(bin, "package.json"), '{"type":"commonjs"}\n');
			fs.writeFileSync(path.join(bin, "swival"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const probe = args[0] === "--version";
fs.appendFileSync(${JSON.stringify(observed)}, probe ? "probe\\n" : "launch\\n");
if (probe) console.log(${JSON.stringify(sample.version)});
else console.log("offline ordinary launch");
`, { mode: 0o700 });
			vi.stubEnv("PATH", bin);
			vi.stubEnv("HOME", root);
			vi.stubEnv("XDG_CONFIG_HOME", path.join(root, "config"));
			const agent: SwivalAgentConfig = { name: "version-test", source: "user", description: "offline fixture",
				filePath: "fixture.md", systemPrompt: "", sandbox: sample.sandbox };
			const result = await runSingleSwival(cwd, [agent], agent.name, "offline task", undefined, {}, undefined, undefined,
				(results) => ({ mode: "single", results }), artifacts);
			if ("error" in sample) {
				const observedAfterSync = fs.readFileSync(observed, "utf8");
				expect(observedAfterSync).toBe("probe\n");
				expect(result.reason).toMatchObject({ code: "config_error", text: expect.stringMatching(sample.error) });
				await expect(runSingleSwivalAsync(cwd, [agent], agent.name, "offline task", undefined, {}, artifacts))
					.rejects.toThrow(sample.error);
				expect(fs.readFileSync(observed, "utf8")).toBe("probe\n");
			} else {
				expect(result.exitCode, result.errorMessage).toBe(0);
				expect(result.finalOutput).toContain("offline ordinary launch");
				expect(fs.readFileSync(observed, "utf8")).toBe("probe\nlaunch\n");
			}
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
