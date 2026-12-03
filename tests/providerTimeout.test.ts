import { describe, expect, it } from "vitest";
import { classifyFailure, parseEffectiveProviderTimeout, resolveEffectiveProviderTimeout, terminalFailureReason } from "../extensions/index.js";

describe("effective provider timeout hints", () => {
	it("validates persisted metadata, uses report ground truth and avoids legacy guesses", () => {
		for (const value of [null, {}, { seconds: -1, source: "default" }, { seconds: 600, source: "untrusted-value" }]) expect(parseEffectiveProviderTimeout(value)).toBeUndefined();
		const errorMessage = "litellm.Timeout: None seconds";
		expect(classifyFailure([], { errorMessage, providerTimeout: 300 }, { seconds: 600, source: "providerTimeoutOverride" })?.text).toContain("300s (report.settings)");
		expect(classifyFailure([errorMessage])?.text).toContain("timeout unresolved");
		expect(classifyFailure([errorMessage], undefined, { seconds: 800, source: "agent extraArgs" })?.text).toContain("raise the agent extraArgs --provider-timeout");
	});
	it("reports only explicit or reported timeouts", () => {
		expect(resolveEffectiveProviderTimeout()).toEqual({ seconds: null, source: "unresolved configuration" });
		expect(resolveEffectiveProviderTimeout({ args: ["--provider-timeout", "60"] })).toEqual({ seconds: 60, source: "cli" });
		expect(resolveEffectiveProviderTimeout({ overrides: { providerTimeout: 400 }, agent: { providerTimeout: 300 } })).toEqual({ seconds: 400, source: "providerTimeoutOverride" });
		expect(resolveEffectiveProviderTimeout({ overrides: { providerTimeout: 400 }, agent: { extraArgs: ["--provider-timeout=800"] } })).toEqual({ seconds: 800, source: "agent extraArgs" });
		expect(resolveEffectiveProviderTimeout({ args: ["--provider-timeout", "60"], report: { providerTimeout: 90 } })).toEqual({ seconds: 90, source: "report.settings" });
	});
	it("adds hint for terminal report and stderr timeout, not prior retried timeouts", () => {
		const hint = { seconds: 600, source: "providerTimeoutOverride" };
		const msg = "LLM call failed: litellm.Timeout: Connection timed out after None seconds.";
		expect(classifyFailure([msg], undefined, hint)?.text).toContain("effective provider timeout 600s (providerTimeoutOverride); raise `providerTimeoutOverride`");
		expect(terminalFailureReason(1, { outcome: "error", errorMessage: msg }, [], undefined, hint)?.text).toContain("600s");
		expect(classifyFailure([msg, "OSError: other failure"], undefined, hint)).toBeUndefined();
	});
});
