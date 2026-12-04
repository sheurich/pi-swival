# AgentFS sandbox

[AgentFS](https://github.com/tursodatabase/agentfs) provides a filesystem overlay. On macOS, `--allow <base-dir>` permits writes directly to the original directory. On Linux, AgentFS 0.6.4 applies the overlay to its working directory before it applies grants.

AgentFS does not provide host-read confidentiality or provider-process egress confinement (`network=provider-only` confines agent subprocesses rather than the provider client).

## Ordinary delegation

Set `sandbox: agentfs` in the agent definition. Move an inherited `sandbox = "agentfs"` setting into the agent; pi-swival refuses the run until the sandbox is explicit. For Swival 1.9.8, pi-swival starts AgentFS and grants writes to `cwd`, explicit `--add-dir` paths, and scratch for reports. Use the same path for `cwd` and `baseDir`. Set additional write grants in the agent definition or with `addDirOverride`; global `allowed_dirs` do not grant AgentFS writes.

Set session options in the agent definition or pass them from the tool. Move legacy `sandbox_session` and `sandbox_auto_session` settings out of Swival user configuration. If your Swival configuration specifies `network`, set the same policy explicitly for the AgentFS run. Offline runs require `sandbox: nono` with `network: none`, not AgentFS.

Use a disposable `cwd` for write exploration. A fresh session (`noSandboxAutoSession: true`) does not change the write grant. Parallel writable tasks need separate worktrees. Only agents with both `files: none` and `commands: none` may share a `cwd`.

## Installation

Review the [release assets](https://github.com/tursodatabase/agentfs/releases) and verify the selected binary before installing it.

Example checksum verification for a selected release:

```bash
VERSION=v0.6.4
TRIPLE=aarch64-apple-darwin
BASE=https://github.com/tursodatabase/agentfs/releases/download/$VERSION

curl -fsSLO "$BASE/agentfs-$TRIPLE.tar.xz"
curl -fsSLO "$BASE/sha256.sum"

if command -v sha256sum >/dev/null 2>&1; then
  grep " agentfs-$TRIPLE.tar.xz\$" sha256.sum | sha256sum -c -
elif command -v shasum >/dev/null 2>&1; then
  grep " agentfs-$TRIPLE.tar.xz\$" sha256.sum | shasum -a 256 -c -
else
  echo "Need sha256sum or shasum to verify checksum" >&2
  exit 1
fi

tar -xJf "agentfs-$TRIPLE.tar.xz"
mkdir -p ~/.local/bin
install -m 0755 "agentfs-$TRIPLE/agentfs" ~/.local/bin/agentfs
```

Installation changes require operator approval. Do not install prerequisites to make an audit proceed without that approval.

## Sessions and inspection

Ordinary delegation derives a reusable session ID from the working directory. Set `sandboxSession` to select a session, or `noSandboxAutoSession: true` to disable reuse. Native audit supplies a new random session and refuses reuse.

Session data lives under `~/.agentfs/run/<id>/`, including `delta.db` and the live mount. Inspect active sessions with `agentfs ps`, and inspect an owned session with `agentfs diff <id>`. Overlay changes do not automatically merge back, but writes through an explicit `--allow` path already affect the host.

Do not delete session data or signal recorded PIDs while a process may still use it. Native crash resources remain retained for manual inspection. The adapter never resurrects ownership from disk.

## Strict-read isolation

AgentFS 0.6.4 does not support strict-read isolation. pi-swival refuses `sandboxStrictRead` rather than silently ignoring it.
