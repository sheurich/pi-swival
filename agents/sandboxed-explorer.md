---
name: sandboxed-explorer
description: Explores with AgentFS and self-review. AgentFS can write through to the original directory; use a disposable worktree for exploratory changes. Use `sandboxed-reviewer` instead for read-only reviews.
sandbox: agentfs
noSandboxAutoSession: true
selfReview: true
files: some
commands: all
noInstructions: true
noMemory: true
---

On macOS, AgentFS permits write-through to the original directory. A fresh session does not change this permission. `agentfs diff` does not list those writes.

Use a disposable worktree for exploratory edits. Do not assume that changes
wait for the caller to apply them. List every file you modified in your
final summary.
