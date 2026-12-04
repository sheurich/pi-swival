import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it } from "vitest";
import { planSwivalLaunch, type SwivalAgentConfig } from "../extensions/index.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

const endpoint = "https://gateway.example.test/v1";
const token = "synthetic-gateway-key";
function fixture(config: string, baseEnv: NodeJS.ProcessEnv = {}) {
	const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ordinary-config-"));
	roots.push(homeDir);
	const cwd = path.join(homeDir, "workspace");
	const configDir = path.join(homeDir, ".config", "swival");
	const piDir = path.join(homeDir, ".pi", "agent");
	fs.mkdirSync(cwd);
	fs.mkdirSync(configDir, { recursive: true });
	fs.mkdirSync(piDir, { recursive: true });
	fs.writeFileSync(path.join(configDir, "config.toml"), config);
	fs.writeFileSync(path.join(piDir, "models.json"), JSON.stringify({ providers: { gateway: { baseUrl: endpoint } } }));
	fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ gateway: { type: "api_key", key: token } }), { mode: 0o600 });
	return (fields: Partial<SwivalAgentConfig> = {}) => planSwivalLaunch({
		name: "fixture", description: "offline", systemPrompt: "", source: "user", filePath: "/unused", ...fields,
	}, "offline", path.join(cwd, "report.json"), cwd, {}, { homeDir, baseEnv });
}

it("bridges a pinned generic route with valid multiline TOML metadata", () => {
	const launch = fixture('system_prompt = """\nreviewer = "inert prompt text"\n"""\n[profiles."model.with-dots"]\nprovider = "generic"\n');
	const plan = launch({ provider: "generic", baseUrl: endpoint, profile: "model.with-dots" });
	expect(plan.env?.OPENAI_API_KEY).toBe(token);
});

it.each([
	['"\\u0073andbox" = "agentfs"', {}, /explicit.*sandbox/i],
	['network = "none"', {}, /explicit.*(?:nono|sandbox)/i],
	['"network" = "provider-only"', { sandbox: "agentfs" }, /explicit.*network/i],
	['sandbox = "agentfs"\nsandbox = "builtin"', {}, /cannot verify.*config/i],
] as const)("rejects unsupported inherited policy before launching: %s", (config, agent, expected) => {
	expect(() => fixture(config)(agent)).toThrow(expected);
});

const decisionModel = "typesafe/fixture";
const configuredDecision = `decision_model = "${decisionModel}"`;
const pinnedRoute = { provider: "generic", baseUrl: endpoint };

it.each([
	{ name: "root TOML", config: configuredDecision },
	{ name: "active profile TOML", config: `active_profile = "fixture"\n[profiles.fixture]\n${configuredDecision}` },
	{ name: "profile selected through extraArgs", config: `[profiles.fixture]\n${configuredDecision}`, extraArgs: ["--profile=fixture"] },
	{ name: "separate CLI value", extraArgs: ["--decision-model", decisionModel] },
	{ name: "attached CLI value", extraArgs: [`--decision-model=${decisionModel}`] },
	{ name: "abbreviated CLI option", extraArgs: [`--decision-m=${decisionModel}`] },
	{ name: "model routing disabled but decide still enabled", config: configuredDecision, extraArgs: ["--no-model-routing"] },
	{ name: "disable flag text used as a value", config: configuredDecision, extraArgs: ["--system-prompt=--no-decisions"] },
])("does not bridge Pi credentials with possible decision routing: $name", ({ config = "", extraArgs }) => {
	const plan = fixture(config)({ ...pinnedRoute, extraArgs });
	expect(plan.env?.OPENAI_API_KEY).toBeUndefined();
	expect(plan.credentialAdvisory).toMatch(/decision model/i);
});

it.each([
	{ name: "configured model explicitly disabled", config: configuredDecision, extraArgs: ["--no-decisions"] },
	{ name: "empty model in TOML", config: 'decision_model = ""' },
	{ name: "empty CLI model with no configured model", extraArgs: ["--decision-model="] },
	{ name: "decision endpoint with no model", config: 'decision_base_url = "https://decide.example.test/v1"' },
	{ name: "unselected profile", config: `[profiles.unselected]\n${configuredDecision}` },
])("bridges Pi credentials when decision routing cannot activate: $name", ({ config = "", extraArgs }) => {
	const plan = fixture(config)({ ...pinnedRoute, extraArgs });
	expect(plan.env?.OPENAI_API_KEY).toBe(token);
	expect(plan.credentialAdvisory).toBeUndefined();
});

it("preserves Swival-native environment credentials when a decision model is configured", () => {
	const baseEnv = { OPENAI_API_KEY: "synthetic-native-key" };
	const plan = fixture(configuredDecision, baseEnv)({ ...pinnedRoute, sandbox: "builtin", selfReview: false });
	expect(plan.env?.OPENAI_API_KEY).toBe(baseEnv.OPENAI_API_KEY);
});

it("does not bridge or change an inherited route, and marks its timeout unknown", () => {
	const launch = fixture(`active_profile = "gateway"\nprovider_timeout = 123\n[profiles.gateway]\nprovider = "generic"\nbase_url = "${endpoint}"`);
	for (const fields of [{}, { profile: "gateway" }]) {
		const plan = launch(fields);
		expect(plan.env?.OPENAI_API_KEY).toBeUndefined();
		expect(plan.argv).not.toContain("--provider");
		expect(plan.effectiveProviderTimeout).toEqual({ seconds: null, source: "unresolved configuration" });
		expect(plan).toMatchObject({ credentialAdvisory: expect.stringMatching(/explicit.*provider.*base URL/i) });
	}
});

it.each([
	['"\\u0072eviewer" = "ignored-command"', {}],
	['[profiles."external.agent"]\nacp_agent = "ignored-command"', { profile: "external.agent" }],
	['', { extraArgs: ["--revie=ignored-command"] }],
	['', { extraArgs: ["--repl"] }],
	['api_key = "synthetic-native-key"', {}],
] as const)("does not forward Pi credentials when launch metadata cannot pin their use: %s", (config, fields) => {
	const plan = fixture(config)({ provider: "generic", baseUrl: endpoint,
		...("profile" in fields ? { profile: fields.profile } : {}),
		...("extraArgs" in fields ? { extraArgs: [...fields.extraArgs] } : {}) });
	expect(plan.env?.OPENAI_API_KEY).toBeUndefined();
});
