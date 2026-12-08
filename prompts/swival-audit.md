---
description: Run one source-only native Swival audit on Pi's committed repository
argument-hint: "[relative paths or globs]"
---

Audit the current Git repository root with requested relative scopes: $ARGUMENTS

1. Load the `auditing-with-swival` skill. Confirm `audit.paths` when `$ARGUMENTS` is non-empty, or use `audit.all: true` for the committed tree.
2. Dispatch one synchronous structured `audit` call from the session's Git root. Use the provider, model, or `profileOverride` that the operator selects. Do not set `cwd`, `task`, `async`, or a fallback route.
3. Verify `state.json` completion, coverage, and the report and patch pairs in `evidence/audit-findings/`. Summarize verified findings, the artifact directory, and the committed tree SHA. Do not apply patches.

Example requests:

```json
{"audit":{"all":true}}
```

```json
{"audit":{"all":true},"profileOverride":"security-specialist"}
```
