/**
 * Child-process environment, inherited policy admission, and linked-worktree Git read grants.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { SwivalAgentConfig } from "./agents.js";
import {
	ANTHROPIC_OAUTH_SHIM_DIR,
	type EffectiveProviderTimeout,
	type ReportSummary,
	SwivalArgumentError,
	type SwivalOverrides,
	cliOptionEntries,
	hasCliFlag,
	lastCliOptionValue,
} from "./contracts.js";
import {
	parseCanonicalHttpsEndpoint,
	readAnthropicAuthToken,
	readPiAuthToken,
	readSafeRegularBytes,
	resolvePiCustomProviderForBaseUrl,
	walkCanonicalPathSync,
} from "./paths.js";

// Swival owns profile selection and configuration precedence. This snapshot is
// only used to check whether a delegation can safely rely on explicit options.
type TomlTable = Record<string, unknown>;
const isTable = (value: unknown): value is TomlTable =>
	value !== null && typeof value === "object" && Object.getPrototypeOf(value) === null;

export interface SwivalConfigMetadata {
	readonly dir: string;
	readonly home: string;
	readonly root: TomlTable | null;
	readonly profiles: readonly [string, TomlTable][];
	readonly credentialSafe: boolean;
}

export function readSwivalConfigMetadata(
	env: NodeJS.ProcessEnv, homeDir: string, cwd: string,
): SwivalConfigMetadata {
	const home = env.HOME || homeDir;
	const xdg = env.XDG_CONFIG_HOME || `${home}/.config`;
	// Keep '..' after a symlink for the OS to resolve, as Swival does.
	const dir = `${path.isAbsolute(xdg) ? xdg : `${cwd}/${xdg}`}/swival`;
	const file = `${dir}/config.toml`;
	const unavailable = { dir, home, root: null, profiles: [], credentialSafe: false };
	let stat: fs.Stats;
	try { stat = fs.lstatSync(file); }
	catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? { ...unavailable, root: {}, credentialSafe: true } : unavailable;
	}
	try {
		const target = stat.isSymbolicLink() ? fs.realpathSync.native(file) : file;
		const bytes = readSafeRegularBytes(target, 128 * 1024, { allowEmpty: true });
		if (bytes === undefined) return unavailable;
		const root = parseToml(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), { maxDepth: 64 });
		const profiles: [string, TomlTable][] = [];
		if (root.profiles !== undefined) {
			if (!isTable(root.profiles)) return unavailable;
			for (const [name, body] of Object.entries(root.profiles)) {
				if (!isTable(body)) return unavailable;
				profiles.push([name, body]);
			}
		}
		return { dir, home, root, profiles, credentialSafe: !stat.isSymbolicLink() && (stat.mode & 0o022) === 0 };
	} catch { return unavailable; }
}

function configMaySet(config: SwivalConfigMetadata, key: string): boolean {
	return config.root === null || Object.hasOwn(config.root, key) ||
		config.profiles.some(([, body]) => Object.hasOwn(body, key));
}

// ------------------------------------------------------- path helpers --

/** Join without normalizing so a later `..` is applied after symlink resolution, not lexically. */
export function expandTildePath(targetPath: string, homeDir: string = os.homedir()): string {
	if (targetPath === "~") return homeDir;
	if (targetPath.startsWith("~/") || targetPath.startsWith(`~${path.sep}`)) {
		return `${homeDir.replace(/[\\/]+$/, "")}${path.sep}${targetPath.slice(2)}`;
	}
	return targetPath;
}

export function canonicalPathOrResolved(targetPath: string, baseDir?: string, homeDir: string = os.homedir()): string {
	const expanded = expandTildePath(targetPath, homeDir);
	const absolute = path.isAbsolute(expanded) ? expanded : `${baseDir ?? process.cwd()}${path.sep}${expanded}`;
	let canonical: string;
	try { canonical = walkCanonicalPathSync(absolute); } catch { return path.resolve(absolute); }
	// Existing paths keep the on-disk spelling that realpath-derived Git directories use.
	try { return fs.realpathSync.native(canonical); } catch { return canonical; }
}

export const PROTECTED_HOME_SUBDIRS = [".ssh", ".gnupg", ".aws", ".config", ".pi", ".agentfs"] as const;

/** Default filesystems on these platforms are case-insensitive. */
export const foldPathCase = (location: string): string =>
	process.platform === "darwin" || process.platform === "win32" ? location.toLowerCase() : location;

/** Preserve root read grants when appending an automatic worktree grant. */
export function configuredReadGrants(config: SwivalConfigMetadata): string[] {
	const entries = config.root?.allowed_dirs_ro;
	if (config.root === null || config.profiles.some(([, body]) => Object.hasOwn(body, "allowed_dirs_ro")) ||
		(entries !== undefined && (!Array.isArray(entries) || entries.some((entry) =>
			typeof entry !== "string" || /[\x00-\x1f\x7f]/.test(entry) || /^~[^/]/.test(entry))))) {
		throw new SwivalArgumentError("Cannot preserve configured read-only grants for a linked worktree. Set the full grant list with addDirRo in a trusted agent.");
	}
	return (entries as string[] | undefined ?? []).map((entry) => {
		const expanded = expandTildePath(entry, config.home);
		return path.isAbsolute(expanded) ? expanded : `${config.dir}/${expanded}`;
	});
}

/**
 * Resolve the shared Git directory (`commondir`) for a linked Git worktree so
 * read-only Git inspection works under `--network provider-only` (`nono --read`).
 * Enforces bidirectional worktree invariants and protected-home exclusion.
 */
export function resolveLinkedWorktreeCommonGitDir(
	baseDir: string | undefined,
	homeDir: string = os.homedir(),
): string | undefined {
	if (!baseDir || !path.isAbsolute(baseDir)) return undefined;
	try {
		const realBaseDir = fs.realpathSync.native(baseDir);
		if (!fs.lstatSync(realBaseDir).isDirectory()) return undefined;
		const dotGitPath = path.join(realBaseDir, ".git");
		const dotGitStat = fs.lstatSync(dotGitPath);
		if (dotGitStat.isSymbolicLink() || !dotGitStat.isFile() || dotGitStat.size <= 0 || dotGitStat.size > 4096) return undefined;
		const dotGitMatch = /^gitdir:\s*([^\r\n\0]+)\r?\n?$/.exec(fs.readFileSync(dotGitPath, "utf-8"));
		if (!dotGitMatch) return undefined;
		const rawWorktreeGitDir = path.resolve(realBaseDir, dotGitMatch[1].trim());
		const rawWtStat = fs.lstatSync(rawWorktreeGitDir);
		if (rawWtStat.isSymbolicLink() || !rawWtStat.isDirectory()) return undefined;
		const worktreeGitDir = fs.realpathSync.native(rawWorktreeGitDir);
		for (const reqFile of ["HEAD", "commondir", "gitdir"] as const) {
			const st = fs.lstatSync(path.join(worktreeGitDir, reqFile));
			if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 4096) return undefined;
		}
		const backGitdirRaw = fs.readFileSync(path.join(worktreeGitDir, "gitdir"), "utf-8").trim();
		if (!backGitdirRaw || /[\r\n\0]/.test(backGitdirRaw)) return undefined;
		const backGitdirResolved = path.resolve(worktreeGitDir, backGitdirRaw);
		const backGitdirDir = fs.realpathSync.native(path.dirname(backGitdirResolved));
		if (backGitdirDir !== realBaseDir || path.basename(backGitdirResolved) !== ".git") return undefined;
		const commondirRaw = fs.readFileSync(path.join(worktreeGitDir, "commondir"), "utf-8").trim();
		if (!commondirRaw || /[\r\n\0]/.test(commondirRaw)) return undefined;
		const rawCommonGitDir = path.resolve(worktreeGitDir, commondirRaw);
		const rawCommonStat = fs.lstatSync(rawCommonGitDir);
		if (rawCommonStat.isSymbolicLink() || !rawCommonStat.isDirectory()) return undefined;
		const commonGitDir = fs.realpathSync.native(rawCommonGitDir);
		if (path.dirname(worktreeGitDir) !== path.join(commonGitDir, "worktrees")) return undefined;
		if (commonGitDir === path.parse(commonGitDir).root) return undefined;
		if (commonGitDir === realBaseDir || commonGitDir.startsWith(realBaseDir + path.sep)) return undefined;
		const headStat = fs.lstatSync(path.join(commonGitDir, "HEAD"));
		if (headStat.isSymbolicLink() || !headStat.isFile() || headStat.size <= 0 || headStat.size > 4096) return undefined;
		for (const reqDir of ["objects", "refs"] as const) {
			const st = fs.lstatSync(path.join(commonGitDir, reqDir));
			if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
		}
		const realHome = fs.existsSync(homeDir) ? fs.realpathSync.native(homeDir) : path.resolve(homeDir);
		const foldedCommonGitDir = foldPathCase(commonGitDir);
		if (foldedCommonGitDir === foldPathCase(realHome)) return undefined;
		for (const sub of PROTECTED_HOME_SUBDIRS) {
			const protectedRoot = foldPathCase(canonicalPathOrResolved(path.join(realHome, sub)));
			if (foldedCommonGitDir === protectedRoot || foldedCommonGitDir.startsWith(protectedRoot + path.sep) ||
				protectedRoot.startsWith(foldedCommonGitDir + path.sep)) return undefined;
		}
		return commonGitDir;
	} catch {
		return undefined;
	}
}

// ----------------------------------------------------- child environment --

export interface RouteSelection {
	provider?: string;
	profile?: string;
	baseUrl?: string;
	externalReviewer?: string;
	baseDir: string;
}

export function routeFromArgs(args: readonly string[], runCwd: string): RouteSelection {
	const base = lastCliOptionValue(args, "--base-dir") ?? runCwd;
	const absoluteBase = path.isAbsolute(base) ? base : `${runCwd}/${base}`;
	return {
		provider: lastCliOptionValue(args, "--provider"),
		profile: lastCliOptionValue(args, "--profile"),
		baseUrl: lastCliOptionValue(args, "--base-url"),
		externalReviewer: lastCliOptionValue(args, "--reviewer"),
		baseDir: canonicalPathOrResolved(absoluteBase),
	};
}

/** Advise without guessing which inherited profile Swival will select. */
export function swivalCredentialAdvisory(args: readonly string[], config: SwivalConfigMetadata): string | undefined {
	const provider = lastCliOptionValue(args, "--provider");
	const profile = lastCliOptionValue(args, "--profile");
	const baseUrl = lastCliOptionValue(args, "--base-url");
	const candidates = possibleProfileBodies(config, profile);
	const usesBridge = (value: unknown) => value === "generic" || value === "anthropic";
	if ((provider === "generic" && baseUrl === undefined) ||
		(provider === undefined && (usesBridge(config.root?.provider) || candidates.some((body) => usesBridge(body.provider))))) {
		return "Pi credential bridging does not use inherited routes. Use Swival-native credentials or set an explicit provider and, for Generic, its HTTPS base URL.";
	}
	if (usesBridge(provider) && !config.credentialSafe) {
		return "Pi credential bridging cannot verify Swival's user config. Use Swival-native credentials or check that config.toml is a readable, owned, non-symlinked file.";
	}
	if (usesBridge(provider) && mayUseDecisionModel(args, config.root, candidates)) {
		return "Pi credential bridging is disabled when a Swival decision model may be active. Use Swival-native credentials or pass --no-decisions.";
	}
	if (provider === "anthropic" && baseUrl === undefined && mayInheritAnthropicEndpoint(config, candidates)) {
		return "Pi credential bridging cannot verify the inherited Anthropic endpoint. Use Swival-native credentials or set the official Anthropic base URL explicitly.";
	}
	return undefined;
}

function mayInheritAnthropicEndpoint(config: SwivalConfigMetadata, candidates: TomlTable[]): boolean {
	return config.root === null || Object.hasOwn(config.root, "base_url") ||
		candidates.some((body) => Object.hasOwn(body, "base_url"));
}

function possibleProfileBodies(config: SwivalConfigMetadata, cliProfile?: string): TomlTable[] {
	return config.profiles.filter(([name]) => name === cliProfile || name === config.root?.active_profile).map(([, body]) => body);
}

function mayUseDecisionModel(args: readonly string[], root: TomlTable | null, candidates: TomlTable[]): boolean {
	if (hasCliFlag(args, "--no-decisions")) return false;
	// A decision endpoint or model routing alone cannot activate the decide tool.
	return cliOptionEntries(args).some(({ flag, value }) =>
		flag.startsWith("--") && "--decision-model".startsWith(flag) && value !== "") ||
		root === null || [root, ...candidates].some((body) =>
			Object.hasOwn(body, "decision_model") && body.decision_model !== "");
}

/** Bridge Pi credentials only for a pinned route; never choose a provider from TOML. */
export function resolveSwivalChildEnv(
	args: readonly string[],
	baseEnv: NodeJS.ProcessEnv = process.env,
	homeDir: string = os.homedir(),
	runCwd: string = process.cwd(),
	config = readSwivalConfigMetadata(baseEnv, homeDir, runCwd),
): NodeJS.ProcessEnv | undefined {
	const { provider, profile, baseUrl, baseDir } = routeFromArgs(args, runCwd);
	if (provider !== "generic" && provider !== "anthropic") return undefined;
	const argBlocksBridge = cliOptionEntries(args).some(({ flag, dangling }) => dangling ||
		["--reviewer", "--reviewer-mode", "--acp", "--acp-agent", "--api-key", "--repl"].some((blocked) =>
			flag.startsWith("--") && blocked.startsWith(flag)) ||
		["--provider", "--profile", "--base-url", "--base-dir"].some((routeFlag) => flag !== routeFlag &&
			flag.startsWith("--") && routeFlag.startsWith(flag)));
	if (argBlocksBridge || !config.credentialSafe || config.root === null ||
		Object.hasOwn(config.root, "reviewer") || Object.hasOwn(config.root, "api_key")) return undefined;
	const candidates = possibleProfileBodies(config, profile);
	if (mayUseDecisionModel(args, config.root, candidates) ||
		candidates.some((body) => ["acp_agent", "reviewer", "api_key"].some((key) => Object.hasOwn(body, key)))) return undefined;
	try {
		fs.lstatSync(path.join(baseDir, "swival.toml"));
		return undefined;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
	}

	if (provider === "generic") {
		if (baseEnv.OPENAI_API_KEY) return undefined;
		if (baseUrl === undefined) return undefined;
		const providerKey = resolvePiCustomProviderForBaseUrl(homeDir, baseUrl);
		if (!providerKey) return undefined;
		const key = readPiAuthToken(homeDir, providerKey);
		return key ? { ...baseEnv, OPENAI_API_KEY: key } : undefined;
	}

	if (provider === "anthropic") {
		if (baseEnv.ANTHROPIC_API_BASE !== undefined || baseEnv.ANTHROPIC_BASE_URL !== undefined) return undefined;
		if (baseUrl === undefined ? mayInheritAnthropicEndpoint(config, candidates) :
			parseCanonicalHttpsEndpoint(baseUrl)?.origin !== "https://api.anthropic.com") return undefined;
		const existingKey = typeof baseEnv.ANTHROPIC_API_KEY === "string" ? baseEnv.ANTHROPIC_API_KEY.trim() : "";
		const token = existingKey || readAnthropicAuthToken(homeDir);
		if (!token) return undefined;
		const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
		let changed = false;
		if (!existingKey) {
			nextEnv.ANTHROPIC_API_KEY = token;
			changed = true;
		}
		if (token.startsWith("sk-ant-oat")) {
			const entries = (baseEnv.PYTHONPATH ?? "").split(path.delimiter).filter(Boolean);
			if (entries[0] !== ANTHROPIC_OAUTH_SHIM_DIR) {
				nextEnv.PYTHONPATH = [ANTHROPIC_OAUTH_SHIM_DIR, ...entries.filter((entry) => entry !== ANTHROPIC_OAUTH_SHIM_DIR)].join(path.delimiter);
				changed = true;
			}
			// The OAuth route only works through the shim's route-identity hooks;
			// require their attestation instead of silently running unpatched.
			for (const [key, value] of [["PYTHONDONTWRITEBYTECODE", "1"], ["LITELLM_LOCAL_MODEL_COST_MAP", "True"], ["PI_SWIVAL_SHIM_REQUIRED", "1"]] as const) {
				if (baseEnv[key] !== value) {
					nextEnv[key] = value;
					changed = true;
				}
			}
		}
		return changed ? nextEnv : undefined;
	}

	return undefined;
}

export function admitSwivalSandbox(args: readonly string[], config: SwivalConfigMetadata): { mode?: string; network?: string } {
	const mode = lastCliOptionValue(args, "--sandbox");
	const network = lastCliOptionValue(args, "--network");
	if (config.root === null && (mode === undefined || network === undefined)) {
		throw new SwivalArgumentError("Cannot verify Swival config for inherited sandbox or network policy. Set both sandbox and network explicitly or repair config.toml.");
	}
	if (mode === undefined && ((config.root?.sandbox !== undefined && config.root.sandbox !== "builtin") ||
		config.profiles.some(([, body]) => Object.hasOwn(body, "sandbox")))) {
		throw new SwivalArgumentError("Set an explicit sandbox in the agent to use a sandbox configured in config.toml.");
	}
	if (network === undefined && configMaySet(config, "network")) {
		if (mode === "agentfs") throw new SwivalArgumentError("Set an explicit network policy for AgentFS instead of inheriting network from config.toml.");
		if (mode === undefined && (config.root?.network === "none" || config.profiles.some(([, body]) => Object.hasOwn(body, "network")))) {
			throw new SwivalArgumentError("Set an explicit sandbox for inherited offline network policy (nono for network none).");
		}
	}
	// Explicit network none selects nono when Swival has no explicit sandbox.
	return { mode: mode ?? (network === "none" ? "nono" : undefined), network };
}

/** Only legacy AgentFS needs a shim to grant writes for host-exported evidence. */
export function resolveSwivalEvidenceEnv(
	sandbox: ReturnType<typeof admitSwivalSandbox>, evidenceDir: string, baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv | undefined {
	if (sandbox.mode !== "agentfs" || sandbox.network === "none") return undefined;
	const entries = (baseEnv.PYTHONPATH ?? "").split(path.delimiter).filter((entry) => entry && entry !== ANTHROPIC_OAUTH_SHIM_DIR);
	return { ...baseEnv, PI_SWIVAL_EVIDENCE_DIR: evidenceDir, PYTHONDONTWRITEBYTECODE: "1",
		PYTHONPATH: [ANTHROPIC_OAUTH_SHIM_DIR, ...entries].join(path.delimiter) };
}

/** Swival 1.9.3 does not pass add-dir-ro to the nono re-exec read grants.
 * Require explicit safe sandbox intent rather than silently overriding config. */
export function assertSwivalReviewCompatibility(args: readonly string[], disabled: boolean): void {
	if (!disabled || hasCliFlag(args, "--self-review")) return;
	const sandbox = lastCliOptionValue(args, "--sandbox");
	if ((sandbox !== "builtin" && sandbox !== "agentfs") || lastCliOptionValue(args, "--network") === "none") {
		throw new SwivalArgumentError("Explicit selfReview false requires an explicit sandbox builtin or agentfs and is incompatible with network none. Nono and inherited/unspecified sandbox selection are unsupported; addDirRo cannot grant nono startup-shim access. No silent fallback.");
	}
}

/** Swival 1.9.3 has no negative self-review CLI flag. Suppress inherited
 * self-review only for an explicit false; preserve external reviewer gates. */
export function resolveSwivalReviewEnv(args: readonly string[], disabled: boolean, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
	assertSwivalReviewCompatibility(args, disabled);
	if (!disabled || hasCliFlag(args, "--self-review")) return undefined;
	const entries = (baseEnv.PYTHONPATH ?? "").split(path.delimiter).filter((entry) => entry && entry !== ANTHROPIC_OAUTH_SHIM_DIR);
	return { ...baseEnv, PYTHONPATH: [ANTHROPIC_OAUTH_SHIM_DIR, ...entries].join(path.delimiter),
		PYTHONDONTWRITEBYTECODE: "1", LITELLM_LOCAL_MODEL_COST_MAP: "True",
		PI_SWIVAL_SHIM_REQUIRED: "1", PI_SWIVAL_NO_SELF_REVIEW: "1" };
}

// ------------------------------------------------------ provider timeout --

export function resolveEffectiveProviderTimeout(options: {
	agent?: Pick<SwivalAgentConfig, "providerTimeout" | "extraArgs">;
	overrides?: Pick<SwivalOverrides, "providerTimeout">;
	args?: readonly string[];
	report?: Pick<ReportSummary, "providerTimeout">;
} = {}): EffectiveProviderTimeout {
	const { agent, overrides, args, report } = options;
	const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
	if (positive(report?.providerTimeout)) return { seconds: report.providerTimeout, source: "report.settings" };
	const extra = Number(lastCliOptionValue(agent?.extraArgs ?? [], "--provider-timeout"));
	if (positive(extra)) return { seconds: extra, source: "agent extraArgs" };
	if (positive(overrides?.providerTimeout)) return { seconds: overrides.providerTimeout, source: "providerTimeoutOverride" };
	if (positive(agent?.providerTimeout)) return { seconds: agent.providerTimeout, source: "agent frontmatter" };
	const cli = Number(lastCliOptionValue(args ?? [], "--provider-timeout"));
	if (positive(cli)) return { seconds: cli, source: "cli" };
	return { seconds: null, source: "unresolved configuration" };
}
