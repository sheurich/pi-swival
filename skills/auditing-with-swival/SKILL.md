---
name: auditing-with-swival
description: Run a source-only native Swival audit on committed repository content. Use for native audit coverage, findings, reports, and patch proposals through swival-subagent or the native-only swival-native-audit tool.
---

# Auditing with Swival

Run one structured Swival `/audit` pass on a fresh committed snapshot from Pi at the target Git repository root.

## Preconditions

- Start Pi at the target Git repository root (`cwd` overrides are rejected; open a session in another checkout to audit it).
- Follow the [native audit setup](../swival/references/setup.md#native-audit-prerequisites) before starting Pi.
- Confirm operator scope and provider routing before sending repository code to an external model.

## Dispatch

Use configured Swival defaults (including `active_profile`):

```json
{"audit":{"all":true}}
```

Or select an existing operator-configured profile (`security-specialist` is an illustrative profile name, not bundled):

```json
{"audit":{"all":true},"profileOverride":"security-specialist"}
```

A missing or invalid selected profile stops before launch. Swival may retry transient or policy errors, but `pi-swival` does not substitute another model, provider, or profile on failure. Terminal errors or incomplete phases prevent `pi-swival` from reporting a completed audit.

Audit bounds: `paths` accepts up to 64 relative path/glob tokens without traversal or shell syntax; `workers` is `1..8`; `patchMaxTurns` is `1..100`; timeout defaults to 15 minutes (30-minute default ceiling). Native async is unsupported. Sessions using `registerNativeAuditTool` (`swival-native-audit`) accept only `audit` plus bounded model/sampling/timeout fields (`encryptSecretsOverride` accepts only `false`, admitting global `encrypt_secrets = true` while keeping the snapshot config inert).

## Provider routes

Select a concrete model in operator Swival config or with a supported override. Native audit supports the 12 non-command provider names in the pinned CLI and rejects `command`. Project config cannot select the provider, model, or endpoint. Native audit accepts no API keys in Swival config and does not forward proxy settings or credentials for other providers.

| Provider | Native route and credentials |
| --- | --- |
| `chatgpt` | Sign in with Swival outside Pi. Keep its dedicated auth store inside `HOME` and outside the model's tool roots. Use the official endpoint. |
| `anthropic`, `openrouter`, `huggingface`, `google` | Use the upstream provider endpoints and, respectively, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `HF_TOKEN`, or `GEMINI_API_KEY`. For Hugging Face, use a repository model ID, not an endpoint. |
| `bedrock` | Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, plus `AWS_SESSION_TOKEN` for temporary credentials. Use a region, not a custom URL. AWS profile and ambient credential discovery are disabled. |
| `geap`, `vertexai` | Set the project and location. Set `GOOGLE_APPLICATION_CREDENTIALS` to a private Google user or service account file outside the source, Git, and artifact roots. Credential sources that use another file, URL, or executable are unsupported. |
| `lmstudio`, `llamacpp`, `applefm`, `generic` | Use the upstream local defaults or an operator endpoint with HTTPS or loopback HTTP. `generic` requires an endpoint and uses `OPENAI_API_KEY` if set. For LM Studio, load the selected model and context first. Native audit checks the selected model's loaded context and never reloads it. The Apple `pcc` model can send data off the device. |

Preflight rejects unpropagated or unsafe controls (`POLICY_NOT_PROPAGATED` for required encryption, request filters, `extra_body`, disabled prompt caching, or strict-read isolation; `PROFILE_UNAVAILABLE`, `ROUTE_INCOMPLETE`, `CREDENTIAL_INTERFACE_UNSUPPORTED`, `CONFIG_INVALID`, `RUNTIME_UNSUPPORTED`). Stop rather than disabling required controls.

## Isolation boundary

`pi-swival` imports only committed `HEAD^{tree}` objects into a fresh temporary Git repository outside the caller's checkout, linked worktrees, and `.git` directories (staged, unstaged, and untracked files are excluded; Git hooks, filters, and ambient `GIT_*` are disabled; working-copy `swival.toml` is neutralized). Snapshot and evidence limits are `4096` entries, `8 MiB` per file, and `64 MiB` total.

Swival runs directly with `--sandbox builtin --files some --commands none --network provider-only --oneshot-commands` and no external tools. The model can use file tools on the snapshot but cannot run project commands, builds, tests, Python, or PoCs. These restrictions apply to model tools. No outer OS sandbox confines Swival. `provider-only` does not confine the provider client's network access.

Swival and its provider SDKs handle provider redirects. The initial endpoint check does not restrict those redirects or confine network access. `pi-swival` does not follow redirects in its own LM Studio catalog probe.

## Lifetime and evidence

Timeout, cancellation, and normal session shutdown terminate the live owned process group. The extension exports artifacts only after it verifies that the group no longer exists. After an abrupt Pi crash or `SIGKILL`, Swival may remain running with no artifact export or completion claim; disk-recovered PIDs are never probed or signaled, and native artifact directories are never auto-pruned.

Preserved artifacts under `~/.pi/agent/swival-artifacts/native-audit-*`:
- `manifest.json`, `run-meta.json`, `diagnostics.json`, and terminal status record
- `evidence/native-cli-report.json` and `evidence/native-state/<audit-id>/state.json`
- `evidence/audit-findings/<n>-<slug>.{md,patch}`

Completion requires exit `0`, verified shutdown, matching committed scope, `phase="done"`, full mandatory/deep file coverage, feasible Phase 4.5 finding lineage, non-empty report/patch pairs, and zero truncation or unrecovered adjudication errors. Review all findings and `.patch` proposals manually before applying changes.
