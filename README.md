# agy-context-guard

Local `PreInvocation` hook & Swarm handoff toolkit for **Antigravity Desktop**.

Monitors **exact active context tokens** and **real account quota** directly from Antigravity's local `LanguageServerService` RPC, warns before context bloat or quota exhaustion, trips a hard circuit breaker at **≤ 5% remaining quota**, and coordinates cold-cache-safe **Swarm** account-switch handoffs.

## Features

- **Exact Context Monitoring (`GetCascadeTrajectoryGeneratorMetadata`)**: Reads real `inputTokens + cacheReadTokens` (with transcript-size delta fallback when LS is unreachable).
  - **60% (`WARN_PCT`)**: Injects a concise warning (`> ⚠️ Context Guard`) once per level.
  - **85% (`CRITICAL_PCT`)**: Escalates to `> 🚨 Context Guard` recommending `/compact` or `准备换号`.
  - **95% (`AGY_GUARD_CTX_HARD_STOP=1`)**: Optional hard stop (`terminationBehavior: "terminate"`).
- **Real Quota Circuit Breaker (`RetrieveUserQuotaSummary`)**: Matches `gemini-*` or `3p-*` (Claude/GPT) buckets to the active model:
  - **≤ 15% (`QUOTA_WARN_PCT`)**: Emits a one-time low-quota warning.
  - **≤ 5% (`QUOTA_CIRCUIT_PCT`)**: Hard `terminate` circuit breaker stops all tasks before burning your last quota or hitting mid-task failures.
- **Zero-Config LS Discovery**: Hook subprocesses do not inherit `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`. The hook automatically probes `~/.gemini/<product>/daemon/hub_*.json` (`httpPort` + `csrfToken`) and caches the live endpoint.
- **Safe Bypass Commands**: Never blocks `/compact`, `compact`, `准备换号`, `Swarm 交接`, `按交接继续`, `强制继续`, or `force`.
- **Swarm Handoff Skill (`skills/swarm-handoff/SKILL.md`)**: Guides the coordinator to land `share`/`branch` edits, save `scratch/swarm-handoff.md`, `kill` old workers before switching accounts (avoiding cold-cache token burn), and respawn lean workers after switching.

## Quick Install

Requires **Node.js ≥ 18**.

```bash
git clone https://github.com/looooown2006/agy-context-guard.git
cd agy-context-guard
npm run install-hook
```

Or dry-run / uninstall:

```bash
node bin/install.mjs --dry-run
npm run uninstall-hook
```

The installer:
1. Copies `context-guard-hook.cjs` to `~/.gemini/config/agy-context-guard/context-guard-hook.cjs`.
2. Registers the `PreInvocation` hook in `~/.gemini/config/hooks.json` (and `~/.gemini/hooks.json` if present).
3. Installs the `swarm-handoff` skill to `~/.agents/skills/swarm-handoff/SKILL.md` (pass `--no-skill` to skip).

## Configuration (Environment Variables)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `AGY_GUARD_MAX_TOKENS` | `512000` | Context window size in tokens |
| `AGY_GUARD_WARN_PCT` | `0.60` | First warning threshold |
| `AGY_GUARD_CRITICAL_PCT` | `0.85` | Critical warning threshold |
| `AGY_GUARD_BYTES_PER_TOKEN` | `8.0` | Fallback transcript bytes/token ratio |
| `AGY_GUARD_CTX_HARD_STOP` | `0` | Set to `1` to hard-stop at 95% context |
| `AGY_GUARD_QUOTA_WARN_PCT` | `0.15` | Low-quota warning threshold (15% remaining) |
| `AGY_GUARD_QUOTA_CIRCUIT_PCT` | `0.05` | Hard quota circuit breaker (5% remaining) |
| `AGY_QUOTA_CACHE_TTL_MS` | `15000` | Quota RPC cache TTL in ms |

## Swarm Account-Switch Workflow

1. When Context Guard / Quota Guard trips (or before switching accounts), send **`准备换号`** (or `Swarm 交接`).
2. The coordinator lands all `share`/`branch` edits, saves `scratch/swarm-handoff.md`, and `kill`s old workers.
3. Switch account in Antigravity Desktop and run **`/compact`** (or open a new conversation).
4. Send **`按交接继续`** to respawn lean workers without `fork`ing bloated cold-cache history.

## Development & Tests

```bash
npm test
```

## License

[MIT](./LICENSE)
