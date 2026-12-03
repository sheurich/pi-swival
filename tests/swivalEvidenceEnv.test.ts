import { expect, it } from "vitest";
import * as path from "node:path";
import { ANTHROPIC_OAUTH_SHIM_DIR } from "../extensions/contracts.js";
import { resolveSwivalEvidenceEnv } from "../extensions/child-env.js";

it.each([
	{ mode: "agentfs", granted: true },
	{ mode: "agentfs", network: "provider-only", granted: true },
	{ mode: "agentfs", network: "none", granted: false },
	{ mode: "builtin", granted: false },
	{ mode: undefined, granted: false },
])("only the admitted legacy AgentFS launch receives evidence access: %j", ({ mode, network, granted }) => {
	const baseEnv = { PYTHONPATH: ["/other", ANTHROPIC_OAUTH_SHIM_DIR].join(path.delimiter) };
	const evidence = "/fixture/evidence";
	expect(resolveSwivalEvidenceEnv({ mode, network }, evidence, baseEnv)).toEqual(granted ? {
		...baseEnv,
		PI_SWIVAL_EVIDENCE_DIR: evidence,
		PYTHONDONTWRITEBYTECODE: "1",
		PYTHONPATH: [ANTHROPIC_OAUTH_SHIM_DIR, "/other"].join(path.delimiter),
	} : undefined);
	expect(baseEnv).not.toHaveProperty("PI_SWIVAL_EVIDENCE_DIR");
});
