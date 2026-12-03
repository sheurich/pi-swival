import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { expandTildePath, foldPathCase, PROTECTED_HOME_SUBDIRS } from "./child-env.js";
import {
	MIN_AGENTFS_VERSION, NATIVE_COMPATIBILITY_MANIFEST, SCRIPT_ROOT, SwivalArgumentError,
	type LaunchPlan, allCliOptionValues, cliOptionEntries, hasCliFlag, lastCliOptionValue,
} from "./contracts.js";
import { compareSemver, parseSemver, walkCanonicalPathSync } from "./paths.js";

const FIRST_WITHOUT_INTERNAL_AGENTFS = "1.9.7";
const LEGACY_OPTIONS = new Set(["--sandbox", "--sandbox-session", "--sandbox-strict-read", "--no-sandbox-auto-session"]);

function externalAgentfsError(reason: string): never {
	throw new SwivalArgumentError(`AgentFS launch refused: ${reason} No fallback.`);
}

function executable(name: "agentfs" | "swival", search: string, base: string): string {
	for (const directory of search.split(path.delimiter)) {
		if (!path.isAbsolute(directory)) continue;
		const candidate = path.join(directory, name);
		try { fs.accessSync(candidate, fs.constants.X_OK); } catch { continue; }
		const resolved = fs.realpathSync(candidate);
		if (!fs.statSync(resolved).isFile() || within(resolved, base)) {
			externalAgentfsError(`${name} must resolve to an executable outside the workspace.`);
		}
		return resolved;
	}
	return externalAgentfsError(`Cannot find ${name} on PATH.`);
}

const within = (location: string, root: string) => {
	const relative = path.relative(foldPathCase(root), foldPathCase(location));
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/** Keep the old reports and lifecycle for the Swival releases that owned this boundary. */
export function externalAgentfsLaunch(plan: LaunchPlan, swivalVersion: string | undefined,
	evidenceDir: string, home: string): LaunchPlan | undefined {
	if (!plan.sandbox.agentFsRequested || !swivalVersion || compareSemver(swivalVersion, FIRST_WITHOUT_INTERNAL_AGENTFS) < 0) return;
	const supported = NATIVE_COMPATIBILITY_MANIFEST.swival;
	if (parseSemver(swivalVersion)?.join(".") !== supported) {
		externalAgentfsError(`The external launcher is verified with Swival ${supported}.`);
	}
	if (plan.sandbox.unresolved) externalAgentfsError("Cannot verify the effective Swival sandbox configuration.");
	if (plan.sandbox.network === "none") {
		externalAgentfsError("Swival requires its nono sandbox for network none.");
	}
	if (hasCliFlag(plan.argv, "--sandbox-strict-read")) {
		externalAgentfsError("AgentFS does not provide strict read isolation here.");
	}
	if (plan.taskTransport !== "argv" || plan.argv.at(-2) !== "--") {
		externalAgentfsError("Expected a positional task after the Swival options.");
	}
	const base = fs.realpathSync(plan.baseDir);
	if (base !== fs.realpathSync(plan.cwd)) {
		externalAgentfsError("The selected base directory must be the working directory.");
	}
	const env = { ...(plan.env ?? process.env) };
	delete env.AGENTFS;
	delete env.SWIVAL_AGENTFS_ACTIVE;
	delete env.SWIVAL_AGENTFS_VERSION;
	delete env.SWIVAL_AGENTFS_SESSION;
	delete env.PI_SWIVAL_EVIDENCE_DIR;
	const search = env.PATH ?? "";
	const agentfs = executable("agentfs", search, base);
	const swival = executable("swival", search, base);
	if (fs.statSync(swival).size > 64 * 1024) externalAgentfsError("Expected an installed Swival Python entrypoint.");
	const entry = fs.readFileSync(swival, "utf8");
	const python = /^#!([^\r\n]+)\n/.exec(entry)?.[1];
	if (!python || !path.isAbsolute(python) || !/^python(?:\d+(?:\.\d+)*)?$/.test(path.basename(python))
		|| !entry.includes("from swival.agent import main")) {
		return externalAgentfsError("Expected an installed Swival Python entrypoint.");
	}
	fs.accessSync(python, fs.constants.X_OK);
	if (within(fs.realpathSync(python), base) || within(fs.realpathSync(path.dirname(python)), base)) {
		externalAgentfsError("Swival's Python must be outside the workspace.");
	}
	let version: string | undefined;
	try {
		version = parseSemver(execFileSync(agentfs, ["--version"], {
			cwd: SCRIPT_ROOT, env, timeout: 5000, maxBuffer: 8192, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
		}))?.join(".");
	} catch { /* Invalid or unavailable version is not evidence. */ }
	if (!version || compareSemver(version, MIN_AGENTFS_VERSION) < 0) {
		return externalAgentfsError(`AgentFS ${MIN_AGENTFS_VERSION} or newer is required.`);
	}
	const homePath = fs.realpathSync(home);
	const protectedRoots = PROTECTED_HOME_SUBDIRS.flatMap((entry) => {
		const lexical = path.join(homePath, entry);
		return [lexical, walkCanonicalPathSync(lexical)];
	});
	const extra = allCliOptionValues(plan.argv, "--add-dir").map((entry) => {
		const absolute = expandTildePath(entry, homePath);
		const grant = fs.realpathSync(path.isAbsolute(absolute) ? absolute : `${base}${path.sep}${absolute}`);
		return grant;
	});
	for (const grant of [base, ...extra]) {
		if (within(homePath, grant) || protectedRoots.some((root) => within(root, grant) || within(grant, root))) {
			externalAgentfsError("A workspace or explicit write grant overlaps a protected directory.");
		}
	}
	const requestedSession = lastCliOptionValue(plan.argv, "--sandbox-session");
	if (requestedSession !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(requestedSession)) {
		externalAgentfsError("Invalid AgentFS session name.");
	}
	const session = requestedSession ?? (hasCliFlag(plan.argv, "--no-sandbox-auto-session") ? undefined
		: `swival-${createHash("sha256").update(base).digest("hex").slice(0, 12)}`);
	const removed = new Set<number>();
	for (const option of cliOptionEntries(plan.argv)) {
		if (LEGACY_OPTIONS.has(option.flag)) for (let i = option.start; i < option.end; i++) removed.add(i);
	}
	// The extension owns the final sandbox option and argv task transport.
	const boundary = plan.argv.length - 2;
	const inner = plan.argv.slice(0, boundary).filter((_, index) => !removed.has(index));
	const grants = new Set([base, ...extra, fs.realpathSync(evidenceDir)]);
	const launcher = fs.realpathSync(path.join(SCRIPT_ROOT, "agentfs_swival.py"));
	return {
		...plan,
		executable: agentfs,
		argv: ["run", "--no-default-allows", ...[...grants].flatMap((grant) => ["--allow", grant]),
			...(session ? ["--session", session] : []), "--", python, launcher, version, supported, swival,
			...inner, "--sandbox", "builtin", ...plan.argv.slice(boundary)],
		cwd: base,
		env,
	};
}
