import { expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { nativeTestPython } from "./nativePython.js";
import { captureNativeRuntime, prepareNativeAudit, inspectNativeAudit } from "../extensions/native-audit.js";
import { fixtureRepository, fixtureSearchPath, nativeScratch } from "./nativeFixtures.js";

it("uses the production launcher/finalizer with real upstream bootstrap and synthetic evidence", async () => {
	const root = nativeScratch("native-production-");
	const source = fixtureRepository(root);
	const home = path.join(root, "home"); fs.mkdirSync(home);
	const config = path.join(home, ".config");
	const pack = path.join(config, "nono/packages/jedisct1/swival"); fs.mkdirSync(path.join(pack, "profiles"), { recursive: true });
	const reviewed = path.resolve(import.meta.dirname, "fixtures/nono-availability");
	fs.copyFileSync(path.join(reviewed, "package.json"), path.join(pack, "package.json"));
	fs.copyFileSync(path.join(reviewed, "policy.json"), path.join(pack, "profiles/swival.json"));
	// Synthetic registration proves availability only, never authenticity/enforcement.
	fs.writeFileSync(path.join(config, "nono/packages/lockfile.json"), JSON.stringify({ lockfile_version: 4,
		packages: { "jedisct1/swival": { version: "0.1.2", installed_at: "2000-01-01T00:00:00Z" } } }));
	const syntheticAuth = path.join(home, ".config/litellm/chatgpt");
	fs.mkdirSync(syntheticAuth, { recursive: true });
	fs.writeFileSync(path.join(syntheticAuth, "auth.json"), JSON.stringify({ access_token: "synthetic-expired",
		expires_at: 1, refresh_token: "synthetic-refresh" }), { mode: 0o600 });
	const selected = path.join(fs.realpathSync(path.dirname(nativeTestPython)), path.basename(nativeTestPython));
	const cli = path.join(root, "offline-cli");
	fs.writeFileSync(cli, `#!${selected}
import json, os, socket, sys
from pathlib import Path
from unittest.mock import patch
sys.dont_write_bytecode = True
with patch.object(socket, 'socket', side_effect=AssertionError('network forbidden')), \\
     patch.object(socket, 'create_connection', side_effect=AssertionError('network forbidden')), \\
     patch.object(socket, 'getaddrinfo', side_effect=AssertionError('DNS forbidden')):
 from swival import agent
 def fixture_only(**_kwargs):
  assert not os.environ.get("AGENTFS")
  assert not os.environ.get('SWIVAL_AGENTFS_ACTIVE')
  import httpx
  from litellm.llms.chatgpt import authenticator
  requests = []
  def auth_http(request):
   requests.append(request)
   return httpx.Response(200, json={'access_token':'synthetic-refreshed','id_token':'synthetic-id','refresh_token':'synthetic-new-refresh'})
  with httpx.Client(transport=httpx.MockTransport(auth_http)) as client, patch.object(authenticator, 'get_httpx_client', return_value=client):
   auth = authenticator.Authenticator()
   returned = auth.get_access_token() == 'synthetic-refreshed'
   persisted = auth._read_auth_file().get('access_token') == 'synthetic-refreshed'
  snapshot = Path(sys.argv[sys.argv.index('--base-dir') + 1])
  from swival.session import Session
  from swival import tools
  session = Session(base_dir=str(snapshot), files='some', commands='none', network='provider-only',
   no_instructions=True, no_skills=True, memory=False, history=False, subagents=False, lifecycle_enabled=False)
  with patch.object(agent, 'resolve_provider', return_value=('gpt-offline',None,None,128000,{'provider':'chatgpt'})):
   session._setup()
  context = session._make_input_context(session._make_per_run_state(system_content='synthetic'))
  tool_options = {key:value for key,value in context.loop_kwargs.items() if key != 'base_dir'}
  assert not tools.dispatch('read_file', {'file_path':str(snapshot / 'code.py')}, str(snapshot), **tool_options).startswith('error:')
  assert not tools.dispatch('write_file', {'file_path':str(snapshot / 'tool-control.txt'),'content':'synthetic'}, str(snapshot), **tool_options).startswith('error:')
  denied_read = tools.dispatch('read_file', {'file_path':auth.auth_file}, str(snapshot), **tool_options).startswith('error:')
  denied_write = tools.dispatch('write_file', {'file_path':auth.auth_file,'content':'forbidden'}, str(snapshot), **tool_options).startswith('error:')
  assert auth._read_auth_file().get('access_token') == 'synthetic-refreshed'
  session.close()
  manifest = json.loads((snapshot.parent / 'manifest.json').read_text())
  state = {'scope':manifest['scope'],'reviewed_files':manifest['scope']['mandatory_files'],
   'candidate_files':manifest['scope']['mandatory_files'],'deep_reviewed_files':manifest['scope']['mandatory_files'],
   'phase':'done','proposed_findings':[],'verified_findings':[],'verification_state':{},'artifact_state':{},'metrics':{},'truncated_files':{}}
  directory = snapshot / '.swival/audit/abc12345'
  directory.mkdir(parents=True)
  (directory / 'state.json').write_text(json.dumps(state))
  report = {'version':1,'task':manifest['command'],'provider':'chatgpt','model':'gpt-offline',
   'synthetic_auth_probe':{'refresh_called':len(requests)==1,'token_returned':returned,'store_updated':persisted,'model_read_denied':denied_read,'model_write_denied':denied_write},
   'settings':{'commands':'none','files':'some','instructions_status':'disabled','skills_discovered':[]},
   'sandbox':{'mode':'builtin'},'network':'provider-only',
   'result':{'outcome':'success','exit_code':0,'answer':'synthetic result after real bootstrap'}}
  (snapshot / 'native-cli-report.json').write_text(json.dumps(report))
  print('REAL_PRODUCTION_LAUNCHER_BOOTSTRAP_REACHED', flush=True)
  raise SystemExit(0)
 agent.resolve_provider = fixture_only
 agent.main()
`, { mode: 0o700 });
	const runtime = { ...captureNativeRuntime(), python: selected, cli,
		searchPath: fixtureSearchPath(),
		environment: { HOME: home, XDG_CONFIG_HOME: config, TMPDIR: path.join(root, "tmp"), NONO_NO_UPDATE_CHECK: "1" } };
	fs.mkdirSync(runtime.environment.TMPDIR);
	const params = { audit: { all: true, workers: 1, patchMaxTurns: 5 }, providerOverride: "chatgpt", modelOverride: "gpt-offline", timeoutMs: 30_000 };
	const artifactDir = path.join(root, "artifacts");
	const run = await prepareNativeAudit(source, params, { paths: [], all: true, workers: 1, patchMaxTurns: 5 }, runtime,
		artifactDir, "real-bootstrap", 35_000);
	let fixtureDiagnostics = "";
	for (const stream of [run.proc.stdout, run.proc.stderr]) stream?.on("data", (chunk) => {
		fixtureDiagnostics = (fixtureDiagnostics + chunk).slice(0, 65536);
	});
	try {
		const term = await run.completion;
		fs.writeFileSync(path.join(root, "production-result.json"), JSON.stringify({ terminal: term, fixtureDiagnostics,
			completion: await inspectNativeAudit(artifactDir, term.exitCode), source: fs.readFileSync(path.join(source, "code.py"), "utf8") }, null, 2));
		expect(term, JSON.stringify({ term, fixtureDiagnostics })).toMatchObject({ exitCode: 0, shutdown: "verified" });
		expect((await inspectNativeAudit(artifactDir, term.exitCode)).status).toBe("completed");
		const report = JSON.parse(fs.readFileSync(path.join(artifactDir, "evidence/native-cli-report.json"), "utf8"));
		expect(report.synthetic_auth_probe).toEqual({ refresh_called: true, token_returned: true,
			store_updated: true, model_read_denied: true, model_write_denied: true });
		const evidence = fs.readFileSync(path.join(artifactDir, "evidence/native-cli-report.json"), "utf8");
		for (const value of ["synthetic-refreshed", "synthetic-new-refresh", "synthetic-login-access", "synthetic-login-refresh"]) expect(evidence).not.toContain(value);
		expect(fs.existsSync(path.join(artifactDir, "snapshot"))).toBe(false);
		expect(fs.readFileSync(path.join(source, "code.py"), "utf8")).toBe("def answer(): return 42\n");
	} finally {
		run.cancel("Fixture cleanup"); await run.completion;
		console.log(`Production native audit evidence: ${root}`);
	}
}, 60_000);

it.each(["auth-runtime", "evidence-alias"])("rejects %s before the native CLI starts", async (kind) => {
	const root = nativeScratch("native-refusal-"); const source = fixtureRepository(root);
	const home = path.join(root, "home"); fs.mkdirSync(home);
	const selected = path.join(fs.realpathSync(path.dirname(nativeTestPython)), path.basename(nativeTestPython));
	const marker = path.join(root, "worker-started"); const cli = path.join(root, "offline-cli");
	fs.writeFileSync(cli, `#!${selected}\nfrom pathlib import Path\nPath(${JSON.stringify(marker)}).write_text('forbidden')\n`, { mode: 0o700 });
	if (kind === "evidence-alias") {
		fs.mkdirSync(path.join(source, "AUDIT-FINDINGS")); fs.writeFileSync(path.join(source, "AUDIT-FINDINGS/injected.md"), "source-controlled evidence");
		const { fixtureGit } = await import("./nativeFixtures.js");
		fixtureGit(source, "add", "."); fixtureGit(source, "commit", "-m", "evidence alias fixture");
	}
	const directory = path.join(home, ".cache/native-auth");
	const runtime = { ...captureNativeRuntime(), python: selected, cli, searchPath: fixtureSearchPath(),
		environment: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), TMPDIR: path.join(root, "tmp"),
			...(kind === "auth-runtime" ? { CHATGPT_TOKEN_DIR: directory } : {}) } };
	fs.mkdirSync(runtime.environment.TMPDIR);
	const artifacts = path.join(root, "artifacts");
	await expect(prepareNativeAudit(source, { audit: { all: true }, providerOverride: "chatgpt", modelOverride: "gpt-offline" },
		{ paths: [], all: true, workers: 1, patchMaxTurns: 5 }, runtime, artifacts, "refused", 30_000))
		.rejects.toThrow(kind === "auth-runtime" ? /auth.*runtime scope/i : /unsupported.*path/i);
	expect(fs.existsSync(marker)).toBe(false); expect(fs.existsSync(artifacts)).toBe(false);
	if (kind === "auth-runtime") expect(fs.existsSync(directory)).toBe(false);
}, 30_000);
