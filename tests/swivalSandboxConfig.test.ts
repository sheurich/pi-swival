import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { admitSwivalSandbox, readSwivalConfigMetadata } from "../extensions/child-env.js";

it.each([
	{ name: "no user config", args: [], expected: {} },
	{ name: "explicit AgentFS", args: ["--sandbox", "agentfs"], expected: { mode: "agentfs" } },
	{ name: "explicit builtin overrides inherited AgentFS", args: ["--sandbox=builtin"],
		config: 'sandbox = "agentfs"', expected: { mode: "builtin" } },
	{ name: "inherited AgentFS requires explicit intent", args: [],
		config: 'sandbox = "agentfs"', error: /explicit sandbox/ },
	{ name: "profile sandbox requires explicit intent", args: ["--profile", "chosen"],
		config: '[profiles.chosen]\nsandbox = "agentfs"', error: /explicit sandbox/ },
	{ name: "inherited offline policy requires explicit sandbox", args: [],
		config: 'network = "none"', error: /explicit sandbox.*offline/ },
	{ name: "AgentFS cannot inherit network policy", args: ["--sandbox", "agentfs"],
		config: 'network = "none"', error: /explicit network policy for AgentFS/ },
	{ name: "AgentFS cannot inherit network policy from a profile", args: ["--sandbox", "agentfs", "--profile=chosen"],
		config: '[profiles.chosen]\nnetwork = "provider-only"', error: /explicit network policy for AgentFS/ },
	{ name: "explicit AgentFS policy overrides inherited network", args: ["--sandbox", "agentfs", "--network=provider-only"],
		config: 'network = "none"', expected: { mode: "agentfs", network: "provider-only" } },
	{ name: "explicit offline policy implies nono", args: ["--network=none"], expected: { mode: "nono", network: "none" } },
	{ name: "task text is not a sandbox option", args: ["--", "--sandbox", "agentfs"], expected: {} },
	{ name: "unverifiable config cannot supply policy", args: ["--sandbox=builtin"],
		config: 'sandbox = "unterminated', error: /cannot verify Swival config/i },
	{ name: "explicit policy does not rely on unverifiable config", args: ["--sandbox=builtin", "--network=provider-only"],
		config: 'sandbox = "unterminated', expected: { mode: "builtin", network: "provider-only" } },
] as const)("admits Swival sandbox policy: $name", (sample) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "swival-sandbox-config-"));
	try {
		const configDir = path.join(root, "swival");
		fs.mkdirSync(configDir);
		if ("config" in sample) fs.writeFileSync(path.join(configDir, "config.toml"), sample.config);
		const metadata = readSwivalConfigMetadata({ XDG_CONFIG_HOME: root }, root, root);
		if ("error" in sample) expect(() => admitSwivalSandbox(sample.args, metadata)).toThrow(sample.error);
		else expect(admitSwivalSandbox(sample.args, metadata)).toEqual(sample.expected);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
