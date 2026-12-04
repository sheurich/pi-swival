import { beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import registerExtension, { runSingleSwival, runSingleSwivalAsync } from "../extensions/index.js";
import { resetSwivalVersionCache } from "../extensions/process.js";
import type { SwivalAgentConfig } from "../extensions/agents.js";
import { nativeTestPython } from "./nativePython.js";

beforeEach(resetSwivalVersionCache);

function realAgentfs(): string {
	const candidates = (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute).map((dir) => path.join(dir, "agentfs"));
	const agentfs = candidates.find((file) => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } });
	expect(agentfs, "Real AgentFS is required for this integration gate").toBeDefined();
	return fs.realpathSync(agentfs!);
}

function scratchRoot(prefix: string): string {
	const temporary = path.resolve(import.meta.dirname, ".scratch/tmp");
	fs.mkdirSync(temporary, { recursive: true });
	expect(fs.realpathSync(temporary)).toBe(temporary);
	return fs.mkdtempSync(path.join(temporary, prefix));
}

async function awaitCompleted(artifactDir: string, timeoutMs: number): Promise<{ exitCode: number | null }> {
	const completed = path.join(artifactDir, "completed.json");
	const deadline = Date.now() + timeoutMs;
	while (!fs.existsSync(completed)) {
		if (Date.now() > deadline) throw new Error("AgentFS evidence export timed out");
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	return JSON.parse(fs.readFileSync(completed, "utf8"));
}

// Only the model is replaced, by Swival's command provider. Pi must launch
// real AgentFS and export report and trace evidence after the run.
it.each([
	{ mode: "sync", sandbox: "agentfs", config: "" },
	{ mode: "async", sandbox: "agentfs", config: "" },
	{ mode: "refuse inherited AgentFS", config: 'sandbox = "agentfs"' },
	{ mode: "async refuse inherited AgentFS", config: 'sandbox = "agentfs"' },
	{ mode: "missing bootstrap", sandbox: "agentfs", config: "" },
	{ mode: "refuse network none", sandbox: "agentfs", config: 'network = "none"' },
	{ mode: "async refuse network none", sandbox: "agentfs", config: 'network = "none"' },
	{ mode: "refuse strict read", sandbox: "agentfs", config: 'sandbox_strict_read = true' },
	{ mode: "refuse project config", project: 'sandbox = "agentfs"', config: "" },
] as const)("checks real Swival under AgentFS: $mode / $config", async (sample) => {
	const { mode } = sample;
	const agentfs = realAgentfs();
	const root = scratchRoot("async-real-swival-agentfs-");
	const base = path.join(root, "base"), artifacts = path.join(root, "artifacts"), bin = path.join(root, "bin"), home = path.join(root, "home");
	const config = path.join(home, ".config");
	for (const dir of [base, artifacts, bin, path.join(config, "swival"), path.join(home, ".cache")]) fs.mkdirSync(dir, { recursive: true });
	const session = `async-real-swival-${randomBytes(16).toString("hex")}`;
	const recordedArgv = path.join(root, "agentfs-run-argv");
	// Record the wrapper argv before the real AgentFS binary takes over.
	fs.writeFileSync(path.join(bin, "agentfs"), `#!/bin/sh
if [ "$1" = run ]; then
  printf '%s\\000' "$@" > ${JSON.stringify(recordedArgv)}
  ${mode === "missing bootstrap" ? 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"' : ":"}
fi
exec ${JSON.stringify(agentfs)} "$@"
`, { mode: 0o700 });
	const answer = path.join(root, "answer.sh");
	fs.writeFileSync(answer, `#!/bin/sh
[ "$AGENTFS" = 1 ] || exit 7
grep -q 'offline task' || exit 8
if (printf 'must not reach host' > ../artifacts/unexported.txt) 2>/dev/null; then exit 9; fi
printf 'offline async evidence\\n'
`, { mode: 0o700 });
	// An unrelated quoted key must not make the conservative TOML reader drop the grant.
	fs.writeFileSync(path.join(config, "swival", "config.toml"), `"max_context_tokens" = 128000\n${sample.config}\n`);
	if ("project" in sample) fs.writeFileSync(path.join(base, "swival.toml"), sample.project);
	vi.stubEnv("HOME", home);
	vi.stubEnv("XDG_CONFIG_HOME", config);
	vi.stubEnv("XDG_CACHE_HOME", path.join(home, ".cache"));
	vi.stubEnv("LITELLM_LOCAL_MODEL_COST_MAP", "True");
	vi.stubEnv("PATH", [bin, path.dirname(nativeTestPython), process.env.PATH].join(path.delimiter));
	let tool: any;
	registerExtension({ registerTool: (value: any) => { tool = value; } } as any, { artifactRoot: artifacts });
	let runId: string | undefined;
	try {
		const agent: SwivalAgentConfig = { name: "real-swival-agentfs", description: "offline command-provider fixture", source: "user",
			filePath: "fixture.md", systemPrompt: "", provider: "command", model: answer,
			...("sandbox" in sample ? { sandbox: sample.sandbox } : {}), sandboxSession: session,
			commands: "none", noInstructions: true, noSkills: true };
		if (mode === "missing bootstrap") vi.stubEnv("AGENTFS", "1");
		if (mode.startsWith("async refuse")) {
			await expect(runSingleSwivalAsync(base, [agent], agent.name, "offline task", undefined, {}, artifacts))
				.rejects.toThrow(mode === "async refuse network none" ? /explicit network/ : /explicit sandbox/);
			expect(fs.existsSync(recordedArgv)).toBe(false);
			return;
		}
		let artifactDir: string;
		let stderr: string;
		if (mode !== "async") {
			const result = await runSingleSwival(base, [agent], agent.name, "offline task", undefined,
				{ timeoutMs: 30_000 }, undefined, undefined, (results) => ({ mode: "single", results }), artifacts);
			stderr = result.stderrTail.join("\n");
			if (mode.startsWith("refuse")) {
				expect(result.exitCode).not.toBe(0);
				if (mode === "refuse strict read") {
					expect(stderr).toMatch(/strict read/);
					expect(result.finalOutput).not.toContain("offline async evidence");
				} else {
					expect(result.errorMessage).toMatch(mode === "refuse network none" ? /explicit network/ :
						mode === "refuse inherited AgentFS" ? /explicit sandbox/ : /project configuration exists/);
					expect(fs.existsSync(recordedArgv)).toBe(false);
				}
				return;
			}
			if (mode === "missing bootstrap") {
				expect(stderr).toContain("AgentFS bootstrap missing; Swival was not started.");
				expect(result.exitCode).not.toBe(0);
				expect(result.finalOutput).not.toContain("offline async evidence");
				return;
			}
			expect(result.exitCode, stderr).toBe(0);
			expect(result.artifactDir, stderr).toBeDefined();
			artifactDir = result.artifactDir!;
		} else {
			const started = await runSingleSwivalAsync(base, [agent], agent.name, "offline task", undefined, {}, artifacts);
			runId = started.runId;
			artifactDir = started.artifactDir;
			const completed = await awaitCompleted(artifactDir, 50000);
			stderr = fs.readFileSync(path.join(artifactDir, "stderr.txt"), "utf8");
			expect(completed.exitCode, stderr).toBe(0);
		}
		expect(fs.existsSync(path.join(artifacts, "unexported.txt"))).toBe(false);
		if (runId) {
			const meta = JSON.parse(fs.readFileSync(path.join(artifactDir, "run-meta.json"), "utf8"));
			expect(meta.agentFsRequested).toBe(true);
			expect(meta.scratch).toBeUndefined();
			expect(meta.scratchDir).toBeUndefined();
		}
		const report = JSON.parse(fs.readFileSync(path.join(artifactDir, "report.json"), "utf8"));
		expect(report.sandbox, stderr).toMatchObject({ mode: "agentfs", agentfs_version: expect.any(String) });
		expect(report.result).toMatchObject({ outcome: "success", answer: expect.stringContaining("offline async evidence") });
		const traces = fs.readdirSync(path.join(artifactDir, "trace")).filter((name) => name.endsWith(".jsonl"));
		expect(traces, stderr).not.toHaveLength(0);
		const runArgv = fs.readFileSync(recordedArgv, "utf8").split("\0").slice(0, -1);
		const boundary = runArgv.indexOf("--");
		expect(boundary).toBeGreaterThan(0);
		expect(runArgv.slice(-4)).toEqual(["--sandbox", "builtin", "--", expect.stringContaining("offline task")]);
		const allowed = runArgv.slice(0, boundary).flatMap((value, index, argv) => (value === "--allow" ? [argv[index + 1]] : []));
		const evidenceDir = path.dirname(runArgv[runArgv.indexOf("--report") + 1]);
		const canonicalTmp = fs.realpathSync(path.dirname(evidenceDir));
		expect(allowed, "The AgentFS launcher must grant writes to evidence scratch")
			.toContain(path.join(canonicalTmp, path.basename(evidenceDir)));
		expect(canonicalTmp).toBe(fs.realpathSync(os.tmpdir()));
		expect(allowed).not.toContain(artifacts);
		expect(runArgv.slice(0, boundary)).toContain(session);
		expect(fs.existsSync(evidenceDir), "scratch evidence is removed after export").toBe(false);
		expect(execFileSync(agentfs, ["ps"], { encoding: "utf8", timeout: 10_000 })).not.toContain(session);
		// completed.json can land slightly before the runner's close event is observed.
		for (const action of runId ? ["status", "resume"] : []) {
			await vi.waitFor(async () => {
				const result = await tool.execute("offline", { action, id: runId }, undefined, undefined, { cwd: base, hasUI: false });
				expect(result.content[0].text).not.toMatch(/still running/);
				expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
			}, { timeout: 3000 });
		}
	} finally {
		if (runId) await tool.execute("cleanup", { action: "interrupt", id: runId }, undefined, undefined, { cwd: base, hasUI: false });
		vi.unstubAllEnvs();
		fs.rmSync(root, { recursive: true, force: true });
	}
}, 90000);
