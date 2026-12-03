import { expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveSwivalSandboxConfig } from "../extensions/child-env.js";

it.each([
	{ args: ["--sandbox", "agentfs"], project: "", global: "", expected: { mode: "agentfs" } },
	{ args: ["--sandbox=builtin"], project: 'sandbox="agentfs"', global: "", expected: { mode: "builtin" } },
	{ args: [], project: 'sandbox="agentfs"', global: 'sandbox="nono"', expected: { mode: "agentfs" } },
	{ args: [], project: "", global: 'sandbox="agentfs"', expected: { mode: "agentfs" } },
	{ args: ["--profile", "chosen"], project: '[profiles.chosen]\nsandbox="agentfs"', global: "", expected: {} },
	{ args: ["--sandbox", "agentfs", "--network=none"], project: "", global: "", expected: { mode: "agentfs", network: "none" } },
	{ args: ["--sandbox", "agentfs"], project: 'network="none"', global: "", expected: { mode: "agentfs", network: "none" } },
	{ args: [], project: 'sandbox="agentfs"', global: 'network="none"', expected: { mode: "agentfs", network: "none" } },
	{ args: ["--network", "provider-only"], project: 'sandbox="agentfs"', global: 'network="none"', expected: { mode: "agentfs", network: "provider-only" } },
	{ args: ["--", "--sandbox", "agentfs"], project: "", global: "", expected: {} },
	{ args: [], project: "", global: 'sandbox="agentfs"', emptyProject: true, expected: { mode: "agentfs" } },
	{ args: [], project: 'sandbox="agentfs"', global: 'network="none"', symlinked: true, expected: { mode: "agentfs", network: "none" } },
	{ args: [], project: "", global: 'sandbox="agentfs"', symlinked: true, expected: { mode: "agentfs" } },
	// Unrelated plain quoted keys stay inert; quoted or escaped spellings of the queried key fail closed.
	{ args: ["--sandbox", "agentfs"], project: "", global: '"provider" = "chatgpt"\nmodel = "gpt-offline"', expected: { mode: "agentfs" } },
	{ args: [], project: '"provider" = "chatgpt"\nsandbox = "agentfs"', global: "", expected: { mode: "agentfs" } },
	{ args: [], project: "'provider' = 'chatgpt'\nsandbox = \"agentfs\"", global: "", expected: { mode: "agentfs" } },
	{ args: [], project: "", global: '"provider" = "chatgpt"\nsandbox = "agentfs"', expected: { mode: "agentfs" } },
	{ args: [], project: '"sandbox" = "agentfs"', global: "", expected: { unresolved: true } },
	{ args: [], project: '"\\u0073andbox" = "agentfs"', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: '"network" = "full"', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: '"stray"\nnetwork = "full"', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: '"a".b = "c"\nnetwork = "full"', global: "", expected: { unresolved: true } },
	// Multiline strings can hide a header or a key line from the line-oriented reader.
	{ args: ["--sandbox", "agentfs"], project: 'system_prompt = """\n[notes]\n"""\nnetwork = "none"', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: "system_prompt = '''\n[notes]\n'''\nnetwork = \"none\"", global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: 'sandbox = "agentfs" # """\nnetwork = "full"', global: "", expected: { unresolved: true } },
	{ args: [], project: 'sandbox = "agentfs"\n[profiles.x]\nnote = """inert"""', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: '"note" = """\nnetwork = "none"\n"""', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: '"note" = "unclosed\nnetwork = "full"', global: "", expected: { unresolved: true } },
	// A multiline array continuation opening on `[` is array content, not a table header.
	{ args: ["--sandbox", "agentfs"], project: 'commands = [\n  []\n]\nnetwork = "none"', global: "", expected: { mode: "agentfs", network: "none" } },
	{ args: ["--sandbox", "agentfs"], project: 'commands = [\n  [1],\n]\nnetwork = "provider-only"', global: "", expected: { mode: "agentfs", network: "provider-only" } },
	{ args: [], project: 'commands = [\n  "sandbox = \\"builtin\\"",\n]\nsandbox = "agentfs"', global: "", expected: { mode: "agentfs" } },
	{ args: ["--sandbox", "agentfs"], project: 'extra = { a = [\n  []\n] }\nnetwork = "none"', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: 'profiles.p.network = "none"', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: 'commands = [\n]]\nnetwork = "full"', global: "", expected: { unresolved: true } },
	{ args: ["--sandbox", "agentfs"], project: 'commands = [\n] stray\nnetwork = "full"', global: "", expected: { unresolved: true } },
])("resolves effective Swival sandbox configuration: %j", ({ args, project, global, emptyProject, symlinked, expected }) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "swival-sandbox-config-"));
	try {
		const cwd = path.join(root, "cwd"), base = path.join(cwd, "base"), xdg = path.join(root, "xdg");
		fs.mkdirSync(base, { recursive: true });
		fs.mkdirSync(path.join(xdg, "swival"), { recursive: true });
		for (const [file, content] of [[path.join(base, "swival.toml"), project], [path.join(xdg, "swival/config.toml"), global]]) {
			if (!content && !emptyProject) continue;
			fs.writeFileSync(symlinked ? `${file}.target` : file, content);
			if (symlinked) fs.symlinkSync(`${file}.target`, file);
		}
		const sandbox = resolveSwivalSandboxConfig(["--base-dir", "base", ...args], { XDG_CONFIG_HOME: xdg }, root, cwd);
		if ("unresolved" in expected) expect(sandbox.unresolved).toBe(true);
		else expect(sandbox).toEqual(expected);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
