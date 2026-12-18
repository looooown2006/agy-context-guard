---
name: swarm-handoff
description: Automate Swarm pre-switch cleanup (land edits, save handoff manifest, kill bloated workers) and post-switch lean respawn when switching accounts or hitting context/quota circuit breakers. Trigger on "准备换号", "Swarm 交接", "按交接继续", or after Context Guard circuit breaker trips.
---

# Swarm Handoff & Account-Switch Protocol

Use this workflow whenever the user wants to switch accounts, reset cold-cache Swarm quota burn, or resume after a Context Guard circuit-breaker stop.

## Phase 1: Pre-Switch / Freeze (`准备换号` / `Swarm 交接`)

1. **Inspect Swarm**: Call `swarm(action: "status")` to list all active workers (`working`, `waiting`, `stopped`) and their workspaces.
2. **Land Worker Edits First**: For any worker using `workspace: "share"` or `"branch"`, verify/merge or land its changes into the coordinator working copy **before** killing it (`kill` deletes `share`/`branch` workspaces).
3. **Collect Concise State**: If a `working` worker has unpersisted progress, ask it for a 3-5 bullet handoff (done, files changed, next step) or read its latest board message.
4. **Write Handoff Manifest**: Save `<Artifact Directory Path>/scratch/swarm-handoff.md` containing:
   - Overall goal and current milestone
   - Completed work and modified file paths
   - Per-worker respawn table: `role`, `workspace` (`inherit`/`share`/`branch`), `model` (use lighter models like `flash` for read/verify workers), and a lean `brief`
5. **Kill Old Workers**: Call `swarm(action: "kill", name: "...")` for all finished/bloated workers so the new account never pays uncached input tokens for their old history.
6. **Instruct User**: Tell the user clearly:
   - 1) Switch account in Antigravity Desktop
   - 2) Run `/compact` (or start a new conversation)
   - 3) Send `按交接继续` (or point the new session to `scratch/swarm-handoff.md`)

## Phase 2: Post-Switch Resume (`按交接继续`)

1. **Read Manifest**: Read `scratch/swarm-handoff.md` (or ask the user for its path if in a fresh conversation).
2. **Respawn Lean Workers**: Call `swarm(action: "add", ...)` with the concise handoff `brief` for each pending slice.
   - **Never** use `fork` after an account switch (it copies bloated cold-cache history).
   - Assign lighter models to read-only/verification workers to minimize cold-cache cost.
