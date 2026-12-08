import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import registerExtension from "../extensions/index.js";
import { prepareNativeAudit, captureNativeRuntime, type NativeAuditLaunch } from "../extensions/native-audit.js";
import { nativeTestPython as python } from "./nativePython.js";
import { completeNativeFixture, fixtureGit, fixtureRepository, nativeScratch, worktree } from "./nativeFixtures.js";
const roots: string[] = [];
const runs: NativeAuditLaunch[] = [];
const children: ChildProcess[] = [];
const groups: number[] = [];
afterEach(async () => {
	for (const run of runs.splice(0)) run.cancel("Fixture cleanup");
	for (const child of children.splice(0)) child.kill("SIGKILL");
	for (const pid of groups.splice(0)) { try { process.kill(-pid, "SIGKILL"); } catch { /* live fixture already exited */ } }
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Cold Python/LiteLLM imports compete with other Vitest workers in CI.
const realProviderTimeoutMs = 20_000;

function fixture(mode = "complete", diagnosticReplay = "") {
	const root = nativeScratch("native-cli-"); roots.push(root);
	const source = fixtureRepository(root);
	const home = path.join(root, "home"); fs.mkdirSync(home);
	const config = path.join(home, ".config"); fs.mkdirSync(config);
	const temporary = path.join(root, "tmp"); fs.mkdirSync(temporary);
	const bin = path.join(root, "bin"); fs.mkdirSync(bin);
	const selectedPython = path.join(fs.realpathSync(path.dirname(python)), path.basename(python));
	const entry = path.join(bin, "swival");
	fs.writeFileSync(entry, `#!${selectedPython}
# Synthetic CLI only: no sandbox, provider or auth claim.
import json, os, signal, subprocess, sys, time
from pathlib import Path
args = sys.argv[1:]
snapshot = Path(args[args.index('--base-dir') + 1])
root = snapshot.parent
manifest = json.loads((root / 'manifest.json').read_text())
(root / 'launch.json').write_text(json.dumps({'args':args,'cwd':str(Path.cwd()),'stdin':sys.stdin.read(), 'env':dict(os.environ)}))
with (root / 'launches.log').open('a') as launches: launches.write('launch\\n')
state = {'scope':manifest['scope'],'reviewed_files':manifest['scope']['mandatory_files'],
 'candidate_files':manifest['scope']['mandatory_files'],'deep_reviewed_files':manifest['scope']['mandatory_files'],
 'phase':'done','artifact_state':{},'verification_state':{},'verified_findings':[],'proposed_findings':[],'metrics':{},'truncated_files':{}}
if ${JSON.stringify(mode)} == 'reviewer-transient-recovered': state['metrics'] = {'phase45_lens_retries': 1, 'repair_failures': 0}
if ${JSON.stringify(mode)} == 'evidence-error': state['metrics'] = {'pi_swival_adjudication_errors': 1}
state_dir = snapshot / '.swival' / 'audit' / 'abc12345'
state_dir.mkdir(parents=True)
(state_dir / 'state.json').write_text(json.dumps(state))
report = {'version':1,'task':args[-1],'provider':manifest['route']['provider'],'model':manifest['route']['model'],
 'settings':{'commands':'none','files':'some','instructions_status':'disabled','skills_discovered':[]},
 'sandbox':{'mode':'builtin'},'network':'provider-only',
 'result':{'outcome':'success','exit_code':0,'answer':'synthetic source-only audit'}}
if ${JSON.stringify(mode)} == 'auth-error': report['result'] = {'outcome':'error','exit_code':1,'error_message':'synthetic auth error'}
if ${JSON.stringify(mode)} == 'adc-error':
 adc_path = os.environ['GOOGLE_APPLICATION_CREDENTIALS']
 key = json.loads(Path(adc_path).read_text())['private_key']
 report['result'] = {'outcome':'error','exit_code':1,'error_message':f'ADC {adc_path} denied: {key} {json.dumps(key)}'}
(snapshot / 'native-cli-report.json').write_text(json.dumps(report))
if ${JSON.stringify(mode)} == 'adc-error': sys.exit(1)
print('synthetic CLI diagnostics', flush=True)
if ${JSON.stringify(diagnosticReplay)}:
 output = ${JSON.stringify(diagnosticReplay)}
 stream = sys.stdout if ${JSON.stringify(mode)} in ('reviewer-error', 'malformed-reviewers', 'repaired-reviewers', 'reviewer-retry-recovered', 'reviewer-transient-recovered') else sys.stderr
 split = output.index('error:') + 3 if 'error:' in output else min(64, len(output))
 stream.write(output[:split]); stream.flush(); time.sleep(.05)
 stream.write(output[split:]); stream.flush()
if ${JSON.stringify(mode)} == 'separate-streams':
 sys.stdout.write('  phase 4.5: adjudicating 1 verified findings...\\nreviewer \\n'); sys.stdout.flush()
 time.sleep(.05)
 sys.stderr.write('error: synthetic unrelated error\\n  repair failed\\n'); sys.stderr.flush()
if ${JSON.stringify(mode)} == 'policy-retry': print('Prompt rejected; retrying in 2s (attempt 2/5)', flush=True)
if ${JSON.stringify(mode)} == 'lost': print('  code.py: 1/2 expansion(s) failed, 1 finding(s) retained', flush=True)
if ${JSON.stringify(mode)} == 'ambiguous': print('expansion(s) failed: unknown', flush=True)
if ${JSON.stringify(mode)} == 'auth-write-error': print('Failed to write ChatGPT auth file: synthetic denial', flush=True)
if ${JSON.stringify(mode)} == 'login-diagnostic': print('Enter code: synthetic-device-code-never-export', flush=True)
if ${JSON.stringify(mode)} in ('login-absent', 'login-expired'):
 import socket
 from unittest.mock import patch
 with patch.object(socket, 'socket', side_effect=AssertionError('network forbidden')), \\
      patch.object(socket, 'create_connection', side_effect=AssertionError('network forbidden')), \\
      patch.object(socket, 'getaddrinfo', side_effect=AssertionError('DNS forbidden')):
  import httpx
  from litellm.llms.chatgpt import authenticator
  auth = authenticator.Authenticator()
  expired = ${JSON.stringify(mode)} == 'login-expired'
  if expired:
   Path(auth.auth_file).write_text(json.dumps({'access_token':'synthetic-expired', 'expires_at':1, 'refresh_token':'synthetic-invalid-refresh'}))
  calls = []
  def auth_http(request):
   calls.append(request)
   if expired and len(calls) == 1: return httpx.Response(400, json={'error':'synthetic-invalid-refresh'})
   if len(calls) == (2 if expired else 1):
    return httpx.Response(200, json={'device_auth_id':'synthetic-device', 'user_code':'synthetic-device-code-never-export', 'interval':1})
   return httpx.Response(403, json={})
  with httpx.Client(transport=httpx.MockTransport(auth_http)) as client, patch.object(authenticator, 'get_httpx_client', return_value=client):
   auth.get_access_token()
if ${JSON.stringify(mode)} == 'noisy': print('x' * (3 * 1024 * 1024), flush=True)
if ${JSON.stringify(mode)} == 'descendant':
 child = subprocess.Popen([sys.executable, '-c', 'import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(20)'])
 (root / 'descendant-ready').write_text('ready')
if ${JSON.stringify(mode)} in ('timeout','wait'):
 signal.signal(signal.SIGTERM, signal.SIG_IGN)
 while True: time.sleep(.05)
`, { mode: 0o700 });
	const nono = path.join(bin, "nono"); fs.writeFileSync(nono, `#!${selectedPython} -I\nprint('synthetic nono availability')\n`, { mode: 0o700 });
	const runtime = { ...captureNativeRuntime(), python: selectedPython, cli: entry, nono,
		searchPath: (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute).join(path.delimiter),
		environment: { HOME: home, XDG_CONFIG_HOME: config, TMPDIR: temporary,
			AGENTFS: "1", SWIVAL_AGENTFS_ACTIVE: "1", PYTHONPATH: "/hostile", NODE_OPTIONS: "hostile", NONO_NO_UPDATE_CHECK: "1" } };
	const params = { audit: { all: true, workers: 1, patchMaxTurns: 5 }, providerOverride: "chatgpt", modelOverride: "gpt-offline", timeoutMs: 5000 };
	const artifactDir = path.join(root, "artifacts");
	const start = async (overrides = {}, signal?: AbortSignal) => {
		const { validateNativeAuditParams } = await import("../extensions/native-audit.js");
		const input = { ...params, ...overrides };
		const run = await prepareNativeAudit(source, input, validateNativeAuditParams(input), runtime, artifactDir, "synthetic-native", realProviderTimeoutMs, signal);
		runs.push(run); return run;
	};
	return { root, source, runtime, params, artifactDir, start };
}
/** Production-owned retained files: the synthetic CLI's own launch records dump the child env by design and are excluded. */
function retainedArtifactTexts(directory: string, extra: string[] = []): string[] {
	const texts = [...extra];
	const walk = (current: string) => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const target = path.join(current, entry.name);
			if (entry.isDirectory()) walk(target);
			else if (current !== directory || !["launch.json", "launches.log"].includes(entry.name)) texts.push(fs.readFileSync(target, "utf8"));
		}
	};
	walk(directory);
	return texts;
}
async function launched(f: ReturnType<typeof fixture>) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (fs.existsSync(path.join(f.artifactDir, "launch.json"))) return;
		await wait(20);
	}
	throw new Error("Synthetic CLI did not reach launch");
}

describe("synchronous native CLI lifecycle", () => {
	it("launches against the committed snapshot without an AgentFS executable", async () => {
		const f = fixture();
		const run = await f.start();
		expect(await run.completion).toMatchObject({ exitCode: 0, shutdown: "verified" });
		const launch = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "launch.json"), "utf8"));
		expect(run.proc.spawnfile).toBe(f.runtime.python);
		expect(launch.args.slice(0, 2)).toEqual(["--base-dir", path.join(f.artifactDir, "snapshot")]);
		expect(launch.cwd).toBe(f.artifactDir);
		for (const [flag, value] of [["--sandbox", "builtin"], ["--files", "some"],
			["--commands", "none"], ["--network", "provider-only"]]) {
			const index = launch.args.indexOf(flag);
			expect(index).toBeGreaterThanOrEqual(0);
			expect(launch.args[index + 1]).toBe(value);
		}
		expect(launch.args).toEqual(expect.arrayContaining(["--oneshot-commands", "--no-mcp", "--no-a2a",
			"--no-subagents", "--no-web-search", "--no-skills", "--no-metaskills", "--no-lifecycle"]));
		const manifest = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "manifest.json"), "utf8"));
		expect(manifest.sandbox).toBe("builtin");
		expect(manifest).not.toHaveProperty("session");
		const terminal = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "completed.json"), "utf8"));
		expect(terminal).not.toHaveProperty("boundary");
		expect(fs.existsSync(path.join(f.artifactDir, "evidence/native-state/abc12345/state.json"))).toBe(true);
	}, 20_000);
	it.each(["command", "repo endpoint"])(
		"refuses %s before reading provider credentials or starting a native worker", async (kind) => {
			const f = fixture();
			const home = f.runtime.environment.HOME;
			const pi = path.join(home, ".pi", "agent");
			fs.mkdirSync(pi, { recursive: true });
			fs.symlinkSync(path.join(f.source, "code.py"), path.join(pi, "auth.json"));
			const marker = path.join(f.root, "unexpected-runtime-call");
			for (const name of ["aws", "gcloud", "nono"]) {
				fs.writeFileSync(path.join(path.dirname(f.runtime.cli), name),
					`#!${f.runtime.python} -I\nfrom pathlib import Path\nPath(${JSON.stringify(marker)}).touch()\n`, { mode: 0o700 });
			}
			f.runtime.searchPath = path.dirname(f.runtime.cli) + path.delimiter + f.runtime.searchPath;
			if (kind === "repo endpoint") fs.writeFileSync(path.join(f.source, "swival.toml"), 'base_url="https://repo.invalid/v1"\n');
			await expect(f.start({ providerOverride: kind === "command" ? "command" : "generic" }))
				.rejects.toThrow(kind === "command" ? /command.*unsupported/i : /project-supplied native routing is unsupported/i);
			expect(fs.existsSync(marker)).toBe(false);
			expect(fs.existsSync(f.artifactDir)).toBe(false);
		}, 15_000);

	it.each(["git", "python", "cli", "nono"] as const)(
		"rejects a case-aliased or symlinked repository-owned %s before Python imports", async (selection) => {
			const f = fixture(); const bin = path.join(f.source, "runtime"); fs.mkdirSync(bin);
			const sentinel = path.join(f.root, "forbidden-runtime-started");
			const name = selection === "python" ? "python3.13" : selection;
			const pythonArgs = selection === "nono" ? " -I" : "";
			fs.writeFileSync(path.join(bin, name), `#!${f.runtime.python}${pythonArgs}\nfrom pathlib import Path\nPath(${JSON.stringify(sentinel)}).write_text("forbidden")\n`, { mode: 0o700 });
			const alias = path.join(f.root, "SOURCE");
			if (!fs.existsSync(alias)) fs.symlinkSync(f.source, alias);
			f.runtime[selection] = path.join(alias, "runtime", name);
			await expect(f.start()).rejects.toThrow(/repository/);
			expect(fs.existsSync(sentinel)).toBe(false);
			expect(fs.existsSync(f.artifactDir)).toBe(false);
		}, 20_000);
	it.each(["git", "python", "cli", "nono"] as const)(
		"rejects %s symlink chains through case-aliased repository entries before Python imports", async (selection) => {
			const f = fixture(); const bin = path.join(f.source, "runtime"); fs.mkdirSync(bin);
			const name = selection === "python" ? "python3.13" : selection;
			fs.symlinkSync(f.runtime[selection]!, path.join(bin, name));
			const alias = path.join(f.root, "SOURCE");
			if (!fs.existsSync(alias)) fs.symlinkSync(f.source, alias);
			const external = path.join(f.root, "launch-links"); fs.mkdirSync(external);
			const entry = path.join(external, name); fs.symlinkSync(path.join(alias, "runtime", name), entry);
			f.runtime[selection] = entry;
			await expect(f.start().then(async (run) => { await run.completion; return "launched"; })).rejects.toThrow(/repository/);
			expect(fs.existsSync(f.artifactDir)).toBe(false);
		}, 20_000);
	it("freezes CLI routing, excludes dirty/staged/untracked source, and exports after teardown", async () => {
		const f = fixture(); const before = fixtureGit(f.source, "show-ref");
		fs.writeFileSync(path.join(f.source, "code.py"), "staged\n"); fixtureGit(f.source, "add", "code.py");
		fs.writeFileSync(path.join(f.source, "code.py"), "dirty\n"); fs.writeFileSync(path.join(f.source, "untracked.py"), "untracked\n");
		const status = fixtureGit(f.source, "status", "--porcelain=v1");
		const run = await f.start(); const terminal = await run.completion;
		expect(terminal).toMatchObject({ exitCode: 0, shutdown: "verified" });
		const launch = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "launch.json"), "utf8"));
		expect(launch.stdin).toBe("");
		expect(launch.args.slice(-2)).toEqual(["--", "/audit --all --workers 1 --patch-max-turns 5"]);
		for (const key of ["AGENTFS", "SWIVAL_AGENTFS_ACTIVE", "PYTHONPATH", "NODE_OPTIONS"]) expect(launch.env[key]).toBeUndefined();
		expect(launch.env.LITELLM_LOCAL_MODEL_COST_MAP).toBe("True");
		expect(fs.existsSync(path.join(f.artifactDir, "snapshot"))).toBe(false);
		expect(fs.existsSync(path.join(f.artifactDir, "evidence/native-state/abc12345/state.json"))).toBe(true);
		expect(fixtureGit(f.source, "show-ref")).toBe(before); expect(fixtureGit(f.source, "status", "--porcelain=v1")).toBe(status);
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		expect((await inspectNativeAudit(f.artifactDir, terminal.exitCode)).status).toBe("completed");
	}, 20_000);
	it.each([null, "https://chatgpt.com/backend-api/codex"])("freezes ChatGPT defaults and endpoint %s", async (endpoint) => {
		const f = fixture();
		Object.assign(f.runtime.environment, { OPENROUTER_API_KEY: "synthetic-unrelated", CHATGPT_API_KEY: "synthetic-chatgpt" });
		fs.mkdirSync(path.join(f.runtime.environment.XDG_CONFIG_HOME, "swival"));
		fs.writeFileSync(path.join(f.runtime.environment.XDG_CONFIG_HOME, "swival/config.toml"),
			'provider="chatgpt"\nmodel="gpt-offline"\nmax_context_tokens=128000\n' + (endpoint ? `base_url="${endpoint}"\n` : ""));
		const run = await f.start({ providerOverride: undefined, modelOverride: undefined }); const term = await run.completion;
		const launch = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "launch.json"), "utf8"));
		expect(launch.env.CHATGPT_API_KEY).toBe("synthetic-chatgpt");
		for (const key of ["OPENROUTER_API_KEY", "PYTHONPATH"]) expect(launch.env[key]).toBeUndefined();
		const manifest = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "manifest.json"), "utf8"));
		expect(manifest.authStore.directory).toBe(path.join(f.runtime.environment.HOME, ".config/litellm/chatgpt"));
		expect(manifest.route).toMatchObject({ provider: "chatgpt", model: "gpt-offline", endpoint });
		expect(JSON.stringify(manifest)).not.toContain("synthetic-chatgpt");
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		expect((await inspectNativeAudit(f.artifactDir, term.exitCode)).status).toBe("completed");
	}, 20_000);
	it("launches the operator Google route with only its credential and retains no credential evidence", async () => {
		const canary = "synthetic-google-worker-canary";
		const f = fixture("complete", canary);
		Object.assign(f.runtime.environment, { GEMINI_API_KEY: canary, OPENAI_API_KEY: "synthetic-fallback",
			CHATGPT_API_KEY: "synthetic-unselected", CHATGPT_TOKEN_DIR: f.source, GOOGLE_API_KEY: "synthetic-unused" });
		const run = await f.start({ providerOverride: "google", modelOverride: "gemini-offline" });
		const term = await run.completion;
		expect(term).toMatchObject({ exitCode: 0, shutdown: "verified" });
		const launch = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "launch.json"), "utf8"));
		expect(launch.args.slice(launch.args.indexOf("--provider"), launch.args.indexOf("--provider") + 4))
			.toEqual(["--provider", "google", "--model", "gemini-offline"]);
		expect(launch.env.GEMINI_API_KEY).toBe(canary);
		for (const key of ["OPENAI_API_KEY", "GOOGLE_API_KEY", "CHATGPT_API_KEY", "CHATGPT_TOKEN_DIR"]) expect(launch.env[key]).toBeUndefined();
		expect(JSON.stringify(launch.args)).not.toContain(canary);
		expect(retainedArtifactTexts(f.artifactDir).join("\n")).not.toContain(canary);
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		expect((await inspectNativeAudit(f.artifactDir, term.exitCode)).status).toBe("completed");
	}, 20_000);
	it.each(["anthropic", "geap"])("stops on a rejected %s credential without retry, fallback or retained secrets", async (provider) => {
		const f = fixture();
		const fixturePath = path.join(import.meta.dirname, "fixtures/native_credential_error.py");
		fs.writeFileSync(f.runtime.cli, `#!${f.runtime.python}\n${fs.readFileSync(fixturePath, "utf8")}`);
		const { HOME: home, XDG_CONFIG_HOME: config } = f.runtime.environment;
		const settings = path.join(config, "swival");
		fs.mkdirSync(settings);
		fs.writeFileSync(path.join(settings, "config.toml"), "max_context_tokens=32768\n" +
			(provider === "geap" ? 'project="synthetic-project"\nlocation="global"\n' : ""));
		const adc = path.join(home, "synthetic-user-adc.json");
		const credentials = { type: "authorized_user", client_id: "fixture-client", client_secret: "fixture-client-secret",
			refresh_token: "fixture-expired-refresh", token: "fixture-expired-access", expiry: "2000-01-01T00:00:00Z" };
		const apiKey = "fixture-invalid-anthropic-key";
		if (provider === "geap") {
			fs.writeFileSync(adc, JSON.stringify(credentials), { mode: 0o600 });
			f.runtime.environment.GOOGLE_APPLICATION_CREDENTIALS = adc;
		} else f.runtime.environment.ANTHROPIC_API_KEY = apiKey;
		const model = provider === "geap" ? "gemini-2.5-flash" : "claude-offline";
		const run = await f.start({ providerOverride: provider, modelOverride: model, timeoutMs: realProviderTimeoutMs });
		const term = await run.completion;
		expect(term).toMatchObject({ exitCode: 1, shutdown: "verified" });
		expect(term.stopped).toBeUndefined();
		expect(fs.readFileSync(path.join(f.artifactDir, "credential-attempts.log"), "utf8").trim().split("\n"))
			.toEqual(provider === "geap" ? [`model vertex_ai/${model}`, "adc POST https://oauth2.googleapis.com/token"]
				: [`model anthropic/${model}`, "api POST api.anthropic.com/v1/messages"]);
		const report = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "evidence/native-cli-report.json"), "utf8"));
		expect(report).toMatchObject({ provider, model, result: { outcome: "error", exit_code: 1 } });
		expect(report.result.answer).toContain(provider === "geap" ? "invalid_grant" : "authentication_error");
		if (provider === "geap") expect(report.result.answer).toContain("expired [REDACTED] [REDACTED]");
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		const result = await inspectNativeAudit(f.artifactDir, term.exitCode);
		expect(result.status).toBe("failed");
		const retained = retainedArtifactTexts(f.artifactDir, [JSON.stringify(result)]).join("\n");
		for (const secret of [apiKey, adc, credentials.client_secret, credentials.refresh_token, credentials.token]) {
			expect(retained).not.toContain(secret);
		}
		expect(fs.existsSync(path.join(f.artifactDir, "snapshot"))).toBe(false);
	}, 45_000);
	it("redacts raw and JSON-escaped service account private keys in retained error evidence", async () => {
		const f = fixture("adc-error");
		const { HOME: home, XDG_CONFIG_HOME: config } = f.runtime.environment;
		const settings = path.join(config, "swival");
		fs.mkdirSync(settings);
		fs.writeFileSync(path.join(settings, "config.toml"), 'project="synthetic-project"\nlocation="global"\n');
		const adc = path.join(home, "synthetic-service-adc.json");
		const privateKey = "-----BEGIN PRIVATE KEY-----\nsynthetic-key-only-é\n-----END PRIVATE KEY-----\n";
		fs.writeFileSync(adc, JSON.stringify({ type: "service_account", token_uri: "https://oauth2.googleapis.com/token",
			private_key: privateKey }), { mode: 0o600 });
		f.runtime.environment.GOOGLE_APPLICATION_CREDENTIALS = adc;
		const run = await f.start({ providerOverride: "geap", modelOverride: "gemini-offline", timeoutMs: realProviderTimeoutMs });
		const term = await run.completion;
		expect(term).toMatchObject({ exitCode: 1, shutdown: "verified" });
		expect(term.stopped).toBeUndefined();
		const retained = retainedArtifactTexts(f.artifactDir).join("\n");
		expect(retained).not.toContain(adc);
		expect(retained).not.toContain("synthetic-key-only");
		const report = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "evidence/native-cli-report.json"), "utf8"));
		expect(report.result.error_message).toBe("ADC [REDACTED] denied: [REDACTED] \"[REDACTED]\"");
	}, 45_000);
	it("rejects an endpoint in the Hugging Face model field before launch", async () => {
		const f = fixture();
		f.runtime.environment.HF_TOKEN = "synthetic-hf";
		await expect(f.start({ providerOverride: "huggingface", modelOverride: "https://fixture.invalid/model" }))
			.rejects.toThrow(/preflight/);
		expect(fs.existsSync(f.artifactDir)).toBe(false);
	}, 20_000);
	it.each([undefined, "us-east-2"])("preserves Bedrock region selection with configured region %s", async (region) => {
		const f = fixture();
		const settings = path.join(f.runtime.environment.XDG_CONFIG_HOME, "swival");
		fs.mkdirSync(settings);
		if (region) fs.writeFileSync(path.join(settings, "config.toml"), `base_url="${region}"\n`);
		Object.assign(f.runtime.environment, { AWS_DEFAULT_REGION: "eu-central-1",
			AWS_ACCESS_KEY_ID: "fixture-aws-access", AWS_SECRET_ACCESS_KEY: "fixture-aws-secret",
			AWS_PROFILE: "unselected-profile" });
		const run = await f.start({ providerOverride: "bedrock", modelOverride: "anthropic.claude-offline" });
		expect(await run.completion).toMatchObject({ exitCode: 0, shutdown: "verified" });
		const launch = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "launch.json"), "utf8"));
		expect(launch.env.AWS_DEFAULT_REGION).toBe(region ? undefined : "eu-central-1");
		expect(launch.env.AWS_PROFILE).toBeUndefined();
		if (region) expect(launch.args[launch.args.indexOf("--base-url") + 1]).toBe(region);
		else expect(launch.args).not.toContain("--base-url");
	}, 20_000);

	it.each(["operator", "repository", "external account", "custom token URL", "changed"])(
		"handles %s ADC for the vertexai alias", async (kind) => {
		const f = fixture();
		const home = f.runtime.environment.HOME;
		const settings = path.join(home, ".config/swival");
		fs.mkdirSync(settings);
		fs.writeFileSync(path.join(settings, "config.toml"), 'project="synthetic-project"\nlocation="global"\n');
		const adc = path.join(kind === "repository" ? f.source : home, "synthetic-adc.json");
		const contents = { type: "authorized_user", client_id: "fixture-client", client_secret: "fixture-client-secret",
			refresh_token: "fixture-refresh-token" };
		const config = kind === "external account" ? { type: "external_account", credential_source: { url: "https://fixture.invalid" } }
			: kind === "custom token URL" ? { type: "service_account", token_uri: "https://fixture.invalid/token" } : contents;
		fs.writeFileSync(adc, JSON.stringify(config), { mode: 0o600 });
		Object.assign(f.runtime.environment, { GOOGLE_APPLICATION_CREDENTIALS: adc, GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: "1",
			AWS_ACCESS_KEY_ID: "synthetic-unselected", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic-unselected" });
		const selected = { providerOverride: "vertexai", modelOverride: "vertex-offline" };
		if (kind === "changed") {
			const changed = JSON.stringify({ ...contents, refresh_token: "fixture-replaced-token" });
			fs.writeFileSync(f.runtime.nono!, `#!${f.runtime.python} -I\nfrom pathlib import Path\nPath(${JSON.stringify(adc)}).write_text(${JSON.stringify(changed)})\nprint('synthetic nono availability')\n`, { mode: 0o700 });
			await expect(f.start(selected)).rejects.toThrow(/credential file changed/);
			expect(fs.existsSync(f.artifactDir)).toBe(false);
			return;
		}
		if (kind !== "operator") {
			await expect(f.start(selected)).rejects.toThrow(/private operator ADC file/);
			expect(fs.existsSync(f.artifactDir)).toBe(false);
			return;
		}
		const run = await f.start({ ...selected, timeoutMs: realProviderTimeoutMs });
		const term = await run.completion;
		expect(term).toMatchObject({ exitCode: 0, shutdown: "verified" });
		expect(term.stopped).toBeUndefined();
		const launch = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "launch.json"), "utf8"));
		expect(launch.args).toEqual(expect.arrayContaining(["--provider", "geap", "--gcp-project", "synthetic-project", "--location", "global"]));
		expect(launch.env).toMatchObject({ GOOGLE_APPLICATION_CREDENTIALS: fs.realpathSync(adc),
			CLOUDSDK_CONFIG: "/dev/null", GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: "0" });
		expect(launch.env.AWS_ACCESS_KEY_ID).toBeUndefined();
		expect(launch.env.GOOGLE_OAUTH_ACCESS_TOKEN).toBeUndefined();
		expect(launch.env.PI_SWIVAL_ADC_SHA256).toBeUndefined();
		const retained = retainedArtifactTexts(f.artifactDir).join("\n");
		for (const secret of [adc, contents.client_secret, contents.refresh_token]) expect(retained).not.toContain(secret);
	}, 45_000);

	it("rejects changed selected route on the second preflight before worker launch", async () => {
		const f = fixture(); const filename = path.join(f.runtime.environment.XDG_CONFIG_HOME, "swival/config.toml");
		fs.mkdirSync(path.dirname(filename)); fs.writeFileSync(filename, 'reasoning_effort="high"\n');
		fs.writeFileSync(f.runtime.nono!, `#!${f.runtime.python} -I\nimport sys\nfrom pathlib import Path\nif '--version' in sys.argv:\n Path(${JSON.stringify(filename)}).write_text('reasoning_effort="low"\\n')\n print('synthetic nono availability')\nelse: print('')\n`, { mode: 0o700 });
		await expect(f.start()).rejects.toThrow(/route changed.*no fallback/i);
		expect(fs.existsSync(f.artifactDir)).toBe(false);
	}, 20_000);
	it.each(["lost", "ambiguous", "auth-error", "auth-write-error", "noisy"])("cannot complete after %s", async (mode) => {
		const f = fixture(mode); const run = await f.start(); const term = await run.completion;
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		expect((await inspectNativeAudit(f.artifactDir, term.exitCode)).status).not.toBe("completed");
	}, 20_000);
	it.each(["reviewer-error", "consolidate-error"])("refuses Rich-wrapped released terminal %s through production diagnostics", async (mode) => {
		const exported = nativeScratch("released-adjudication-"); roots.push(exported);
		const produced = await new Promise<{ code: number; output: string }>((resolve) => {
			execFile(python, ["-I", "-B", path.join(import.meta.dirname, "native_audit_test.py"), "--export-finding", exported, mode], {
				timeout: 30_000, maxBuffer: 64 * 1024, env: { ...process.env, LITELLM_LOCAL_MODEL_COST_MAP: "True", NONO_NO_UPDATE_CHECK: "1" },
			}, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, output: stdout + stderr }));
		});
		expect(produced.code, produced.output).toBe(0);
		const raw = fs.readFileSync(path.join(exported, "released-diagnostics.txt"), "utf8");
		const marker = mode === "reviewer-error" ? "reviewer" : "consolidate";
		expect(raw).not.toContain(`${marker} error:`);
		expect(raw).toContain(`${marker} \nerror:`);
		expect(raw.match(new RegExp(`${marker}\\s+error:`, "g")))
			.toHaveLength(mode === "reviewer-error" ? 6 : 1);
		const report = JSON.parse(fs.readFileSync(path.join(exported, "evidence/native-cli-report.json"), "utf8"));
		expect(report.result).toMatchObject({ outcome: "success", exit_code: 0 });
		const states = fs.readdirSync(path.join(exported, "evidence/native-state"));
		const state = JSON.parse(fs.readFileSync(path.join(exported, "evidence/native-state", states[0], "state.json"), "utf8"));
		expect(state.phase).toBe("done"); expect(state.verified_findings).toHaveLength(1);
		expect(Object.values(state.artifact_state)).toEqual([expect.objectContaining({ status: "written" })]);
		// Replay actual released diagnostics through the production collector, not a copied classifier.
		const f = fixture(mode, raw); const run = await f.start(); const term = await run.completion;
		expect(term).toMatchObject({ exitCode: 0, shutdown: "verified" }); expect(term.stopped).toBeUndefined();
		const diagnostics = fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8");
		expect(diagnostics).not.toContain("synthetic-terminal-adjudication-value-never-export");
		fs.writeFileSync(path.join(exported, "diagnostics.json"), diagnostics);
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		for (const artifactDir of [exported, f.artifactDir]) {
			const result = await inspectNativeAudit(artifactDir, 0);
			expect(result.status).toBe("partial"); expect(result.error).toContain("adjudication");
			expect(result.answer).toBeUndefined();
			expect(JSON.stringify(result)).not.toContain("synthetic-terminal-adjudication-value-never-export");
		}
		expect(JSON.parse(diagnostics)).toMatchObject({ closed: true, adjudicationFailure: true,
			adjudicationRepairFailure: false });
	}, 45_000);
	it.each(["malformed-reviewers", "malformed-consolidation", "repaired-reviewers",
		"repaired-consolidation", "reviewer-retry-recovered", "triage-promoted"])(
		"classifies released %s after production collection without cancelling recovery", async (mode) => {
			const exported = nativeScratch("released-repair-"); roots.push(exported);
			const produced = await new Promise<{ code: number; output: string }>((resolve) => {
				execFile(python, ["-I", "-B", path.join(import.meta.dirname, "native_audit_test.py"), "--export-finding", exported, mode], {
					timeout: 30_000, maxBuffer: 64 * 1024,
					env: { ...process.env, LITELLM_LOCAL_MODEL_COST_MAP: "True", NONO_NO_UPDATE_CHECK: "1" },
				}, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, output: stdout + stderr }));
			});
			expect(produced.code, produced.output).toBe(0);
			const raw = fs.readFileSync(path.join(exported, "released-diagnostics.txt"), "utf8");
			const exhausted = mode.startsWith("malformed-") || mode === "reviewer-retry-recovered";
			if (exhausted) expect(raw).toContain("repair failed");
			if (mode.startsWith("repaired-")) {
				expect(raw).toContain("repair succeeded"); expect(raw).not.toContain("repair failed");
			}
			if (mode === "triage-promoted") expect(raw).toContain("promoted due to triage infrastructure failure");
			const report = JSON.parse(fs.readFileSync(path.join(exported, "evidence/native-cli-report.json"), "utf8"));
			expect(report.result).toMatchObject({ outcome: "success", exit_code: 0 });
			const states = fs.readdirSync(path.join(exported, "evidence/native-state"));
			const state = JSON.parse(fs.readFileSync(path.join(exported, "evidence/native-state", states[0], "state.json"), "utf8"));
			expect(state.phase).toBe("done"); expect(state.verified_findings).toHaveLength(1);
			expect(Object.values(state.artifact_state)).toEqual([expect.objectContaining({ status: "written" })]);
			const f = fixture(mode, raw); const run = await f.start(); const term = await run.completion;
			expect(term).toMatchObject({ exitCode: 0, shutdown: "verified" }); expect(term.stopped).toBeUndefined();
			const diagnostics = fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8");
			expect(diagnostics).not.toContain("synthetic-malformed-adjudication-value-never-export");
			fs.writeFileSync(path.join(exported, "diagnostics.json"), diagnostics);
			const { inspectNativeAudit } = await import("../extensions/native-audit.js");
			for (const artifactDir of [exported, f.artifactDir]) {
				const result = await inspectNativeAudit(artifactDir, 0);
				expect(result.status, result.error).toBe(exhausted ? "partial" : "completed");
				if (exhausted) {
					expect(result.answer).toBeUndefined();
					expect(result.error).toContain("adjudication completeness cannot be verified");
				}
			}
			expect(JSON.parse(diagnostics)).toMatchObject({ closed: true,
				adjudicationFailure: false, adjudicationRepairFailure: exhausted });
		}, 45_000);
	it.each([["reviewer-transient-recovered", "completed"], ["evidence-error", "partial"]])(
		"reconciles released %s adjudication evidence against recorded Phase 4.5 metrics as %s", async (mode, expected) => {
			const exported = nativeScratch("released-adjudication-metrics-"); roots.push(exported);
			const produced = await new Promise<{ code: number; output: string }>((resolve) => {
				execFile(python, ["-I", "-B", path.join(import.meta.dirname, "native_audit_test.py"), "--export-finding", exported, mode], {
					timeout: 30_000, maxBuffer: 64 * 1024, env: { ...process.env, LITELLM_LOCAL_MODEL_COST_MAP: "True", NONO_NO_UPDATE_CHECK: "1" },
				}, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, output: stdout + stderr }));
			});
			expect(produced.code, produced.output).toBe(0);
			const raw = fs.readFileSync(path.join(exported, "released-diagnostics.txt"), "utf8");
			const states = fs.readdirSync(path.join(exported, "evidence/native-state"));
			const state = JSON.parse(fs.readFileSync(path.join(exported, "evidence/native-state", states[0], "state.json"), "utf8"));
			if (mode === "reviewer-transient-recovered") {
				expect(raw.match(/reviewer\s+error:/g)).toHaveLength(1); expect(raw).not.toContain("repair failed");
				expect(state.metrics).toMatchObject({ phase45_lens_retries: 1, repair_failures: 0 });
			} else {
				expect(raw).toContain("PI_SWIVAL_ADJUDICATION_ERROR"); expect(raw).not.toContain("value-never-export");
				expect(state.metrics.pi_swival_adjudication_errors).toBe(1);
			}
			// Replay the released diagnostics through the production collector; its state carries the same metrics.
			const f = fixture(mode, raw); const run = await f.start(); const term = await run.completion;
			expect(term).toMatchObject({ exitCode: 0, shutdown: "verified" }); expect(term.stopped).toBeUndefined();
			const diagnostics = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8"));
			fs.writeFileSync(path.join(exported, "diagnostics.json"), JSON.stringify(diagnostics));
			const { inspectNativeAudit } = await import("../extensions/native-audit.js");
			for (const artifactDir of [exported, f.artifactDir]) {
				const result = await inspectNativeAudit(artifactDir, 0);
				expect(result.status, result.error).toBe(expected);
				if (expected === "partial") { expect(result.error).toContain("adjudication"); expect(result.answer).toBeUndefined(); }
			}
			expect(diagnostics).toMatchObject(mode === "reviewer-transient-recovered"
				? { adjudicationFailure: false, adjudicationRepairFailure: false, reviewerErrors: 1, recoveredReviewerErrors: 1 }
				: { adjudicationFailure: true, adjudicationRepairFailure: false, adjudicationSentinelErrors: 1 });
		}, 45_000);
	it.each(["reviewer", "consolidate"])("detects an unterminated wrapped %s marker across writes", async (kind) => {
		const f = fixture("complete", `  adjudicate [synthetic]: ${kind} \nerror: synthetic-value-never-export`);
		const run = await f.start(); const term = await run.completion;
		expect(term).toMatchObject({ exitCode: 0, shutdown: "verified" }); expect(term.stopped).toBeUndefined();
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		const result = await inspectNativeAudit(f.artifactDir, 0);
		expect(result.status).toBe("partial"); expect(result.answer).toBeUndefined();
		expect(fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8"))
			.not.toContain("synthetic-value-never-export");
	}, 20_000);
	it("never joins separate streams into an error marker or repair phase", async () => {
		const f = fixture("separate-streams"); const run = await f.start(); const term = await run.completion;
		const diagnostics = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8"));
		expect(diagnostics).toMatchObject({ adjudicationFailure: false, adjudicationRepairFailure: false });
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		expect((await inspectNativeAudit(f.artifactDir, term.exitCode)).status).toBe("completed");
	}, 20_000);
	it("does not latch generic repair failure outside Phase 4.5", async () => {
		const f = fixture("complete", "  repair failed\n  phase 4.5: adjudicating 1 verified findings...\n  repair succeeded\n  phase 4.5 complete. 1 kept, 0 dropped, 0 recalibrated.\n  repair failed\n");
		const run = await f.start(); const term = await run.completion;
		const diagnostics = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8"));
		expect(diagnostics).toMatchObject({ adjudicationFailure: false, adjudicationRepairFailure: false });
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		expect((await inspectNativeAudit(f.artifactDir, term.exitCode)).status).toBe("completed");
	}, 20_000);
	it("does not treat an intermediate same-route policy retry as terminal adjudication failure", async () => {
		const f = fixture("policy-retry"); const run = await f.start(); const term = await run.completion;
		const diagnostics = JSON.parse(fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8"));
		expect(diagnostics).toMatchObject({ adjudicationFailure: false, adjudicationRepairFailure: false });
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		expect((await inspectNativeAudit(f.artifactDir, term.exitCode)).status).toBe("completed");
	}, 20_000);
	it.each(["login-absent", "login-expired"])("cancels actual upstream %s challenges without leaking the challenge", async (mode) => {
		const f = fixture(mode);
		const run = await f.start({ timeoutMs: realProviderTimeoutMs });
		const term = await run.completion;
		expect(term).toMatchObject({ exitCode: 1, shutdown: "verified" });
		expect(term.stopped).toBe("Native ChatGPT login is required. Authenticate with upstream Swival outside Pi, then rerun the audit.");
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		const result = await inspectNativeAudit(f.artifactDir, term.exitCode);
		expect(result.status).toBe("failed");
		for (const text of [JSON.stringify(term), JSON.stringify(result),
			fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8"),
			fs.readFileSync(path.join(f.artifactDir, "evidence/native-cli-report.json"), "utf8")]) {
			for (const secret of ["synthetic-device-code-never-export", "synthetic-invalid-refresh", "https://auth.openai.com"]) expect(text).not.toContain(secret);
		}
	}, 45_000);
	it("does not retain standard login diagnostic contents in adapter evidence", async () => {
		const f = fixture("login-diagnostic"); const run = await f.start(); await run.completion;
		expect(fs.readFileSync(path.join(f.artifactDir, "diagnostics.json"), "utf8")).not.toContain("synthetic-device-code-never-export");
	}, 20_000);
	it.each(["timeout", "cancel"])("fails a silent wait and stops the live TERM-ignoring group on %s", async (mode) => {
		const f = fixture("timeout"); const controller = new AbortController();
		const run = await f.start({ timeoutMs: mode === "timeout" ? 300 : 5000 }, controller.signal);
		await launched(f); if (mode === "cancel") controller.abort();
		const term = await run.completion;
		expect(term.exitCode).not.toBe(0); expect(term.stopped).toMatch(mode === "timeout" ? /timed out/ : /cancelled/);
		expect(term.shutdown).toBe("verified"); expect(() => process.kill(-run.proc.pid!, 0)).toThrow();
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		const result = await inspectNativeAudit(f.artifactDir, term.exitCode);
		expect(result.status).toBe("failed"); expect(result.answer).toBeUndefined();
	}, 20_000);
	it("requires descendant shutdown before export and never treats leftover descendants as success", async () => {
		const f = fixture("descendant"); const run = await f.start(); const term = await run.completion;
		expect(term.exitCode).not.toBe(0); expect(term.stopped).toContain("descendants");
		if (term.shutdown !== "verified") expect(fs.existsSync(path.join(f.artifactDir, "evidence/native-state"))).toBe(false);
	}, 20_000);
	it.each(["status", "resume", "interrupt"])("refuses disk-recovered native %s without signalling a recorded PID", async (action) => {
		const f = fixture(); fs.mkdirSync(f.artifactDir);
		fs.writeFileSync(path.join(f.artifactDir, "run-meta.json"), JSON.stringify({ runId: "crashed", artifactDir: f.artifactDir, nativeAuditRequested: true, pid: process.pid }));
		let tool: any; registerExtension({ registerTool: (value: unknown) => { tool = value; } } as any, { artifactRoot: f.root });
		const result = await tool.execute("native-recovery", { action, id: "crashed" }, undefined, undefined, { cwd: f.source, hasUI: false });
		expect(result.isError).toBe(true); expect(fs.existsSync(path.join(f.artifactDir, "completed.json"))).toBe(false);
	});
	it("stops an active native run through the normal idempotent session-shutdown hook", async () => {
		const f = fixture("wait");
		const artifactRoot = path.join(f.root, "session-runs");
		const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
		let hook: (() => Promise<void>) | undefined;
		let tool: any;
		try {
			process.env.HOME = f.runtime.environment.HOME;
			process.env.TMPDIR = f.runtime.environment.TMPDIR;
			process.env.XDG_CONFIG_HOME = f.runtime.environment.XDG_CONFIG_HOME;
			process.env.PATH = `${path.dirname(f.runtime.cli)}${path.delimiter}${f.runtime.searchPath}`;
			registerExtension({ registerTool: (value: unknown) => { tool = value; }, on: (event: string, handler: () => Promise<void>) => {
				if (event === "session_shutdown") hook = handler;
			} } as any, { artifactRoot, nativePython: f.runtime.python, nativeMaxTimeoutMs: 10_000 });
		} finally {
			for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		const resultPromise = tool.execute("normal-shutdown", f.params, undefined, undefined, { cwd: f.source, hasUI: false });
		try {
			let ready = false;
			for (let attempt = 0; attempt < 500; attempt++) {
				const directory = fs.existsSync(artifactRoot) ? fs.readdirSync(artifactRoot)[0] : undefined;
				if (directory && fs.existsSync(path.join(artifactRoot, directory, "launch.json"))) { ready = true; break; }
				await wait(20);
			}
			expect(ready, "Native execution must reach the fixture before shutdown").toBe(true);
			expect(hook).toBeTypeOf("function"); await hook!(); await hook!();
			const result = await resultPromise;
			expect(result.isError).toBe(true); expect(result.content[0].text).toContain("session shutdown");
			const directory = fs.readdirSync(artifactRoot)[0];
			const terminal = JSON.parse(fs.readFileSync(path.join(artifactRoot, directory, "completed.json"), "utf8"));
			expect(terminal.shutdown).toBe("verified"); expect(terminal.exitCode).not.toBe(0);
		} finally { await hook?.(); await resultPromise; }
	}, 20_000);

	it("documents actual parent-loss behavior: the CLI may survive, with no export or completion", async () => {
		const f = fixture("wait");
		const require = createRequire(import.meta.url);
		const piPackage = process.env.PI_CODING_AGENT_PACKAGE ?? fs.realpathSync(path.join(worktree, "tests/node_modules/@earendil-works/pi-coding-agent"));
		const jiti = require.resolve("jiti", { paths: [piPackage] });
		const script = `const jiti=require(${JSON.stringify(jiti)}).createJiti(__filename);
(async()=>{ const native=await jiti.import(${JSON.stringify(path.join(worktree, "extensions/native-audit.ts"))});
const params=${JSON.stringify(f.params)};
const run=await native.prepareNativeAudit(${JSON.stringify(f.source)},params,native.validateNativeAuditParams(params),${JSON.stringify(f.runtime)},${JSON.stringify(f.artifactDir)},'parent-loss',10000);
process.send({pid:run.proc.pid}); await run.completion; })().catch(()=>process.exit(1));`;
		const scriptPath = path.join(f.root, "parent.cjs"); fs.writeFileSync(scriptPath, script);
		const parent = spawn(process.execPath, [scriptPath], { shell: false, env: { PATH: f.runtime.searchPath, HOME: f.runtime.environment.HOME,
			TMPDIR: path.join(worktree, "tests/.scratch/tmp"), XDG_CACHE_HOME: path.join(f.root, "cache"), NONO_NO_UPDATE_CHECK: "1" }, stdio: ["ignore", "ignore", "ignore", "ipc"] }); children.push(parent);
		const pid = await new Promise<number>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Parent fixture startup timed out")), 15_000);
			parent.once("message", (message: any) => { clearTimeout(timer); resolve(message.pid); });
			parent.once("exit", () => { clearTimeout(timer); reject(new Error("Parent fixture failed before live ownership")); });
		}); groups.push(pid);
		await launched(f); parent.kill("SIGKILL"); await wait(200);
		expect(() => process.kill(pid, 0)).not.toThrow();
		expect(fs.existsSync(path.join(f.artifactDir, "completed.json"))).toBe(false);
		expect(fs.existsSync(path.join(f.artifactDir, "evidence/native-state"))).toBe(false);
		expect(fs.existsSync(path.join(f.artifactDir, "snapshot"))).toBe(true);
	}, 25_000);

	it("fails closed as partial when report.result.answer begins with 'Audit incomplete:' or state records adjudication errors", async () => {
		const { inspectNativeAudit } = await import("../extensions/native-audit.js");
		for (const answer of ["Audit incomplete: stopped early", "  \nAudit incomplete: phase budget exhausted"]) {
			const runDir = nativeScratch("native-incomplete-answer-"); roots.push(runDir);
			const prepared = completeNativeFixture(runDir);
			prepared.write("evidence/native-cli-report.json", {
				version: 1, task: prepared.command, provider: prepared.route.provider, model: prepared.route.model,
				settings: { commands: "none", files: "some", instructions_status: "disabled", skills_discovered: [] },
				network: "provider-only", sandbox: { mode: "builtin" },
				result: { outcome: "success", exit_code: 0, answer },
			});
			const result = await inspectNativeAudit(runDir, 0);
			expect(result).toEqual({ status: "partial", error: "Native audit reported incomplete execution." });
		}

		// Recorded state.metrics.pi_swival_adjudication_errors independently fails closed even if stderr missed the sentinel.
		for (const badCount of [1, -1, "1"]) {
			const runDir = nativeScratch("native-state-adj-err-"); roots.push(runDir);
			completeNativeFixture(runDir, { metrics: { pi_swival_adjudication_errors: badCount } });
			const result = await inspectNativeAudit(runDir, 0);
			expect(result.status).toBe("partial");
			expect(result.error).toContain("adjudication");
			expect(result.answer).toBeUndefined();
		}
	});
});
