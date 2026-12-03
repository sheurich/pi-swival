import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Only the version probe runs. Tests must intercept the child that would launch AgentFS.
export function mockOrdinaryAgentfsExecutables() {
	const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swival-agentfs-bin-")));
	const python = path.join(bin, "python");
	fs.writeFileSync(python, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
	fs.writeFileSync(path.join(bin, "swival"), `#!${python}\nfrom swival.agent import main\n`, { mode: 0o700 });
	fs.writeFileSync(path.join(bin, "agentfs"), `#!/bin/sh
[ "$1" = --version ] || exit 99
printf 'agentfs 0.6.4\\n'
`, { mode: 0o700 });
	return { bin, cleanup: () => fs.rmSync(bin, { recursive: true, force: true }) };
}
