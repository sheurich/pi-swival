# Swival Setup

Install Swival, point it at a provider, and verify connectivity.

The ordinary install and upgrade commands below are unpinned. For native audits, follow the [native audit prerequisites](#native-audit-prerequisites).

Bedrock and Vertex are reached through Swival's native `bedrock` and `vertexai` providers. No proxy process or second routing configuration is required.

## Prerequisites

Swival is installed via `uv tool`. If `uv` is not available, substitute `pipx` or `pip install --user` (or `pip3`) in the commands below.

```bash
command -v uv >/dev/null 2>&1 || command -v pipx >/dev/null 2>&1 || command -v pip >/dev/null 2>&1 || command -v pip3 >/dev/null 2>&1 || {
  echo "No Python package manager found. Install uv: https://docs.astral.sh/uv/"
  exit 1
}
```

## Install Swival

```bash
uv tool install swival
# or: pipx install swival
```

## Upgrade Swival

Update Swival to receive upstream security and reliability fixes:

```bash
uv tool upgrade swival
# or: pipx upgrade swival
```

## Configure

On first run in an interactive terminal with no existing config, Swival offers an onboarding flow that writes `~/.config/swival/config.toml`. Run `swival --init-config` to generate a template non-interactively; this preserves existing configuration without overwriting keys. Add `--project` with `--base-dir <dir>` to write `swival.toml` under a project root instead.

Project config merges over global rather than replacing it, so a project file cannot unset a global key.

### Bedrock

```toml
provider = "bedrock"
model = "global.anthropic.claude-sonnet-5"
# aws_profile = "prod"    # optional; overrides AWS_PROFILE
```

Bedrock configuration constraints:

- Do not set `api_key`. Bedrock uses the AWS credential chain and rejects `api_key`. Global keys still apply when a profile selects Bedrock, so they break Bedrock profiles.
- `base_url` means the AWS region for this provider. Leave it unset to take the region from `~/.aws/config`. A global value also leaks into `vertexai` profiles, which do not accept it.
- An inference profile that reports `ACTIVE` is not necessarily invocable. The caller's IAM role may still get `AccessDenied`. Test by invoking.

### Vertex AI

```toml
provider = "vertexai"          # alias for "geap"
model = "gemini-3.7-flash"
project = "my-gcp-project"     # key is "project", not "gcp_project"
location = "global"
```

Needs application default credentials (`gcloud auth application-default login`). `project` and `location` are both required; Vertex rejects `api_key`. Pass the bare model name: Swival adds the `vertex_ai/` prefix itself. Gemini's graded reasoning effort tops out at `high`; Swival's enum also accepts `xhigh`, but Vertex does not honor it.

### ChatGPT subscription

```toml
provider = "chatgpt"
model = "<configured-chatgpt-model>"
```

Complete interactive login with upstream Swival outside Pi before running a native audit. Delegated runs cancel on device-login challenges without exposing auth contents. `pi-swival` does not substitute another model or provider on failure.

### Local models

A local OpenAI-compatible server is still reached with the `generic` provider, which needs both `model` and `base_url`:

```toml
[profiles.local]
provider = "generic"
model = "qwen3-30b"
base_url = "http://127.0.0.1:8000/v1"
api_key = "unused"
```

A per-profile `api_key` is fine here because the profile also sets `provider = "generic"`. `lmstudio` and `llamacpp` discover the loaded model themselves and need no key.

### Provider credentials for Pi delegation

Named and active profiles still select Swival's provider, model, and native credentials. Pi does not copy credentials from its store based on an inherited route. For a Pi custom provider, set `provider: generic` and the matching HTTPS `baseUrl` in the agent or use the corresponding tool overrides.

For Pi's Anthropic credential, set `provider: anthropic`. Omit `baseUrl` to use the official default only if the root, named profile, and active profile do not specify an endpoint. Otherwise, set the official endpoint explicitly or use Swival-native credentials.

Pi does not bridge credentials for external reviewers, ACP profiles, REPL sessions, or routes with configured API keys. If a decision model may be active, use Swival-native credentials or pass `--no-decisions` in `extraArgs`.

Provider timeout diagnostics use an explicit option or Swival's report. Without either, the timeout is unknown.

### File-access defaults

Swival's builtin file tools default to the base directory, while command execution defaults to `--commands all` unless restricted. Leave `yolo = true` unset unless unrestricted file access is intended, and scope access with `--add-dir` / `--add-dir-ro`. On macOS, AgentFS `--allow <base-dir>` leaves base-directory writes write-through (see [AgentFS platform behavior](./agentfs.md)); use distinct disposable directories or worktrees for parallel writable tasks.

For ordinary Pi delegation, select non-builtin sandboxes explicitly. Use `sandbox: nono` for an inherited `network = "none"`. For linked worktrees, Pi appends the verified shared Git directory only when it can preserve the existing read-only grants. If it cannot verify those grants, set the full list with `addDirRo` in a trusted agent.

## Native audit prerequisites

Native `/audit` requires Swival `1.9.8`, LiteLLM `1.111.1`, and Python `3.13` or later. Keep the environment outside the audited repository, its Git directories, and the audit artifact directory.

```bash
native_env="$HOME/.local/share/pi-swival/native-venv"
uv --no-config venv --python 3.13 --no-python-downloads "$native_env"
uv --no-config pip install --python "$native_env/bin/python" 'swival==1.9.8' 'litellm==1.111.1'
```

Pi selects `swival` from its startup `PATH`. Start Pi from the repository that you want to audit, with the pinned `swival` first on `PATH`. Keep `nono` on `PATH` with the Swival profile installed.

```bash
PATH="$native_env/bin:$PATH" pi
```

See [auditing-with-swival](../../auditing-with-swival/SKILL.md) for provider credentials, endpoint limits, and snapshot isolation.

## Verify

```bash
swival --list-profiles
swival --max-turns 2 --no-skills --no-memory --no-history "Reply with exactly: OK"
swival --profile <name> --max-turns 2 --no-skills "Reply with exactly: OK"
```

## AWS SSO lifecycle hook

For ordinary Swival runs on Bedrock, an expired SSO session can cause the run to fail. Use Swival's lifecycle settings to verify or refresh credentials before the agent starts.

```toml
lifecycle_command = "~/.config/swival/scripts/aws-sso-lifecycle.sh"
lifecycle_fail_closed = true
lifecycle_timeout = 90
```

The hook receives an action (`startup` or `exit`) and Swival's base directory:

```sh
#!/bin/sh
set -eu

# PROFILE or AWS_PROFILE selects the SSO profile; unset uses the default credential chain.
profile="${PROFILE:-${AWS_PROFILE:-}}"
action="${1:-}"
base_dir="${2:-}"

if [ -z "$action" ] || [ -z "$base_dir" ]; then
  echo "usage: $0 startup|exit <base-dir>" >&2
  exit 1
fi

case "$action" in
  startup)
    if [ -n "$profile" ]; then
      aws sts get-caller-identity --profile "$profile" >/dev/null 2>&1 || \
        aws sso login --profile "$profile"
    else
      aws sts get-caller-identity >/dev/null 2>&1 || aws sso login
    fi
    ;;
  exit)
    ;;
  *)
    echo "unknown lifecycle action: $action" >&2
    exit 1
    ;;
esac
```

Keep the hook fast: check existing credentials first and call `aws sso login` only when the cached session fails.

The hook does not cover delegated runs. `swival-subagent` passes `--no-lifecycle` unless an agent sets `noLifecycle: false`, so refresh the session before dispatching rather than relying on the hook.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `--api-key is not supported for bedrock` | A global `api_key` applies to a bedrock profile | Remove the global `api_key` |
| `AccessDeniedException` on a model | IAM role lacks invoke on that inference profile, even when it reports `ACTIVE` | Request the permission, or use a model that invokes |
| "on-demand throughput isn't supported" | Raw model ID instead of an inference profile | Use a profile ID such as `global.anthropic.claude-...` |
| `--gcp-project or GOOGLE_CLOUD_PROJECT is required` | Vertex profile missing `project` | Add `project`; the key is not `gcp_project` |
| `--api-key is not supported for geap` | `api_key` set globally or on a `vertexai` profile | Remove it; use application default credentials |
| Vertex 404 "model not found" | Wrong project, or API not enabled | Check `project` and enable the Vertex AI API |
| Expired AWS SSO mid-run | SSO session shorter than the run | Refresh before dispatch; the startup hook does not renew credentials during execution |
| `uv: command not found` | uv not installed | See https://docs.astral.sh/uv/ or use `pipx` |
