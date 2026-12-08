import { describe, expect, it } from "vitest";
import { validateNativeAuditParams } from "../extensions/native-audit.js";
import * as native from "../extensions/native-audit.js";
import { NATIVE_CHATGPT_ENDPOINT, type NativeAuditRoute } from "../extensions/contracts.js";

const chatgptRoute: NativeAuditRoute = { version: 2, runtime: { swival: "1.9.8", litellm: "1.111.1" },
	provider: "chatgpt", model: "gpt-offline", endpoint: null, profile: null, reasoningEffort: null, options: {},
	selection: { profileSource: null, explicitFields: [] }, reportIdentity: { provider: "chatgpt", model: "gpt-offline" } };

describe("native CLI launch contract", () => {
	it("refuses native async before preparation", () => {
		expect(() => validateNativeAuditParams({ audit: {}, async: true })).toThrow(/synchronous|async.*unsupported/i);
	});
	it("builds a single source-only /audit argv item after --", () => {
		const build = native.buildNativeAuditArgs;
		expect(build, "The native adapter must invoke the public CLI").toBeTypeOf("function");
		const args = build("/owned/snapshot", chatgptRoute,
			{ paths: ["src/*"], all: true, workers: 2, patchMaxTurns: 5 });
		expect(args.slice(-2)).toEqual(["--", "/audit src/* --all --workers 2 --patch-max-turns 5"]);
		for (const flag of ["--no-instructions", "--no-skills", "--no-metaskills", "--no-mcp", "--no-a2a",
			"--no-subagents", "--no-lifecycle", "--no-history", "--no-continue", "--no-memory",
			"--no-web-search", "--no-model-routing", "--no-decisions", "--oneshot-commands"]) {
			expect(args).toContain(flag);
		}
		expect(args).toEqual(expect.arrayContaining(["--sandbox", "builtin", "--network", "provider-only", "--commands", "none", "--files", "some"]));
		expect(args).not.toContain("--add-dir"); expect(args).not.toContain("--sandbox-session");
	});
	it.each([null, NATIVE_CHATGPT_ENDPOINT] as const)("passes only the official endpoint when specified: %s", (endpoint) => {
		const args = native.buildNativeAuditArgs("/owned/snapshot", { ...chatgptRoute, endpoint },
			{ paths: [], all: true, workers: 1, patchMaxTurns: 5 });
		expect(args.includes("--base-url")).toBe(endpoint !== null);
		if (endpoint) expect(args[args.indexOf("--base-url") + 1]).toBe(endpoint);
	});
	it("withholds credentials from preflight and forwards only the ChatGPT key to the worker", () => {
		const input = { HOME: "/synthetic/home", CHATGPT_TOKEN_DIR: "/synthetic/auth", CHATGPT_API_KEY: "synthetic-chatgpt",
			OPENROUTER_API_KEY: "synthetic-api", ANTHROPIC_API_KEY: "synthetic-other", AWS_SESSION_TOKEN: "synthetic-aws",
			GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic-google", CHATGPT_API_BASE: "https://offline.invalid/secret" };
		const env = native.nativePreflightEnvironment(input, "/trusted/bin");
		expect(env).toMatchObject({ CHATGPT_API_BASE: "present", LITELLM_MODE: "PRODUCTION" });
		const worker = native.nativeEnvironment(input, "/trusted/bin", "chatgpt");
		expect(worker.CHATGPT_API_KEY).toBe("synthetic-chatgpt");
		for (const name of Object.keys(input).filter((key) => key !== "HOME")) {
			if (name !== "CHATGPT_API_BASE") expect(env[name]).toBeUndefined();
			if (name !== "CHATGPT_API_KEY") expect(worker[name]).toBeUndefined();
		}
	});
	it.each([
		["anthropic", ["ANTHROPIC_API_KEY"]], ["openrouter", ["OPENROUTER_API_KEY"]],
		["bedrock", ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]], ["geap", []],
		["google", ["GEMINI_API_KEY"]], ["huggingface", ["HF_TOKEN"]], ["lmstudio", []],
		["llamacpp", []], ["applefm", []], ["generic", ["OPENAI_API_KEY"]],
	] as const)("passes only the selected %s credential variables", (provider, keys) => {
		const names = ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
			"AWS_PROFILE", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "HF_TOKEN", "OPENAI_API_KEY", "CHATGPT_API_KEY"];
		const input = Object.fromEntries(names.map((key) => [key, `synthetic-${key}`]));
		const worker = native.nativeEnvironment(input, "/trusted/bin", provider);
		expect(names.filter((key) => key in worker).sort()).toEqual([...keys].sort());
		for (const key of keys) expect(worker[key]).toBe(input[key]);
	});
	it.each(["openrouter", "anthropic", "bedrock", "geap"])("admits %s through the pinned metadata contract", (provider) => {
		const model = provider === "geap" ? "claude-sonnet-5-5@default" : chatgptRoute.model;
		const route = { ...chatgptRoute, provider, model, reportIdentity: { provider, model },
			...(provider === "bedrock" ? { endpoint: "us-east-2" } : {}),
			...(provider === "geap" ? { project: "legacy-project", location: "global" } : {}) };
		expect(native.parseNativeRoute(route)).toEqual(route);
		expect(native.parseNativePreflight(JSON.stringify(route), true).route).toEqual(route);
	});
	it.each([
		["fixture/model", true],
		["huggingface/novita/fixture/model", true],
		["fixture/model:preferred", true],
		["https://fixture.invalid/model", false],
		["huggingface/https://fixture.invalid/model", false],
	])("requires a Hugging Face repository ID: %s", (model, allowed) => {
		const provider = "huggingface";
		const route = { ...chatgptRoute, provider, model, reportIdentity: { provider, model } };
		const parse = () => native.parseNativePreflight(JSON.stringify(route), true);
		if (allowed) expect(parse().route).toEqual(route);
		else expect(parse).toThrow(/preflight/);
	});
	it("rejects malformed route metadata and unknown failure codes without echoing values", () => {
		const parse = (native as any).parseNativePreflight;
		expect(parse).toBeTypeOf("function");
		for (const output of ['{}', '{"version":1}', '{"ok":false,"reason":"synthetic-secret"}',
			'{"ok":false,"reason":"POLICY_NOT_PROPAGATED","field":"synthetic-secret"}']) {
			expect(() => parse(output, false)).toThrow(/preflight|configuration/i);
			try { parse(output, false); } catch (error) { expect(String(error)).not.toContain("synthetic-secret"); }
		}
		const route = chatgptRoute;
		expect(parse(JSON.stringify(route), true).route).toEqual(route);
		for (const mutation of [{ version: 1 }, { endpoint: "http://user:synthetic-secret@offline.invalid" }, { endpoint: "https://offline.invalid" },
			{ provider: "synthetic\nsecret" }, { provider: "command", reportIdentity: { provider: "command", model: route.model } }, { options: { api_key: "synthetic-secret" } },
			{ runtime: { swival: "unproved", litellm: "1.111.1" } }, { selection: { profileSource: "explicit", explicitFields: [] } },
			{ reportIdentity: { provider: "chatgpt", model: "replacement" } },
			{ selection: { profileSource: null, explicitFields: ["baseUrl"] } }]) {
			expect(() => parse(JSON.stringify({ ...route, ...mutation }), true)).toThrow(/preflight/i);
		}
		expect(() => parse('{"ok":false,"reason":"PROFILE_UNAVAILABLE"}', false)).toThrow(/profile.*unavailable.*no fallback/i);
		expect(() => parse('{"ok":false,"reason":"POLICY_NOT_PROPAGATED","field":"extra_body"}', false)).toThrow(/extra_body.*not propagated/i);
	});
	it("strips inherited execution and sandbox markers without changing standard auth", () => {
		const environment = (native as any).nativeEnvironment;
		expect(environment).toBeTypeOf("function");
		const env = environment({ HOME: "/synthetic/home", PATH: "/trusted/bin", CHATGPT_TOKEN_DIR: "/synthetic/auth",
			NODE_OPTIONS: "hostile", PYTHONPATH: "/hostile", AGENTFS: "1", NONO_ACTIVE: "1", SWIVAL_AGENTFS_ACTIVE: "1",
			LITELLM_LOCAL_MODEL_COST_MAP: "False", UNRELATED_TOKEN: "synthetic" }, "/trusted/bin", "chatgpt");
		expect(env).toMatchObject({ HOME: "/synthetic/home", PATH: "/trusted/bin",
			LITELLM_LOCAL_MODEL_COST_MAP: "True", NONO_NO_UPDATE_CHECK: "1" });
		for (const name of ["CHATGPT_TOKEN_DIR", "NODE_OPTIONS", "PYTHONPATH", "AGENTFS", "NONO_ACTIVE", "SWIVAL_AGENTFS_ACTIVE", "UNRELATED_TOKEN"]) expect(env[name]).toBeUndefined();
	});
});
