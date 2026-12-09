# grill-and-goal-kit

[中文说明](README.md) | [Technical Specification (SPEC.md)](SPEC.md)

A clean-room, cross-platform, zero-dependency implementation of Antigravity-style **`/grill-me`** (structured decision-tree requirements interview) and **`/goal`** (long-running autonomous loop with a `Stop` hook verification gate), plus an **outer fresh-context loop runner (`scripts/goal-runner.cjs`)**, built for **WorkBuddy**, **CodeBuddy**, and **Claude Code**.

## Highlights

- **Pure Node.js (`>= 18`), Zero npm Dependencies**: Works identically on Windows, macOS, and Linux—no `bash`, `jq`, or `perl`.
- **Externalized State (Anti-Poisoning)**: Runtime state lives in `~/.goal-loop/<sha256(realpath(projectRoot))>.json` (normalized to the Git repository root), leaving zero artifacts in your workspace and preventing malicious repositories from injecting a `.goal-loop.local.json` with an arbitrary `verifyCmd`.
- **Exact Session Binding & Strict Marker Parsing**: `setup-goal.cjs` emits a unique `GOAL_LOOP_TOKEN=<uuid>` to bind only the originating session. Completion (`<GOAL_COMPLETE>`) and blocker (`<GOAL_BLOCKED>`) markers are stripped of fenced code blocks and inline backticks and matched **only when standalone on the final non-empty line**.
- **Large Output & Process-Tree Kill**: Verification commands stream to a temporary log file (no 1MB `maxBuffer` `ENOBUFS` failures) and terminate the entire process tree on timeout (`taskkill /T /F /PID` on Windows, `detached: true` + `process.kill(-pid)` on POSIX).
- **Stuck-Loop Recovery & Handover**: Tracks workspace fingerprints and verification failure hashes across the last 3 rounds—injects a forced pivot diagnostic after 2 stagnant rounds and automatically circuit-breaks with a Markdown handover report after 3 stagnant rounds.
- **Outer Fresh-Context Runner (`scripts/goal-runner.cjs`)**: Spawns a fresh CLI session per iteration (`--harness codebuddy|claude|agy`) reading `SPEC.md`, a progress log, and the last failure summary to prevent Context Rot on overnight runs.

## Compatibility Matrix

| Harness | Standalone Installer (`node scripts/install.cjs`) | Native Plugin (`plugin.json`) | Hook Manifest & Path Resolution |
| :--- | :--- | :--- | :--- |
| **WorkBuddy** | ✅ `~/.workbuddy` | ✅ `.codebuddy-plugin/plugin.json` | Plugin uses `hooks/hooks.codebuddy.json` (`${CODEBUDDY_PLUGIN_ROOT}`); installer writes absolute `process.execPath` |
| **CodeBuddy** | ✅ `~/.codebuddy` | ✅ `.codebuddy-plugin/plugin.json` | Plugin uses `hooks/hooks.codebuddy.json` (`${CODEBUDDY_PLUGIN_ROOT}`); installer writes absolute `process.execPath` |
| **Claude Code** | ✅ `~/.claude` | ✅ `.claude-plugin/plugin.json` | Plugin uses `hooks/hooks.claude.json` (`${CLAUDE_PLUGIN_ROOT}`); installer writes absolute `process.execPath` |

## Quick Install

```bash
# Auto-detect existing ~/.workbuddy, ~/.codebuddy, ~/.claude
node scripts/install.cjs

# Or choose explicit targets
node scripts/install.cjs --target workbuddy,codebuddy
node scripts/install.cjs --target all
```

### Installer Flags

- `--target <workbuddy|codebuddy|claude|all>` (comma-separated allowed)
- `--mode <dual|commands|skills>` (default: `dual`)
- `--skip-hook` (install commands/skills/scripts without patching `settings.json`)
- `--dry-run` (preview changes without writing)
- `--uninstall` (remove kit-owned files and only our `Stop` hook entry, preserving pre-existing settings and custom hooks)

## Usage

### 1. Align specs before coding: `/grill-me`

```text
/grill-me Design a local job queue with idempotent retries
```

### 2. In-session autonomous loop: `/goal`

```text
/goal --max 20 --verify "npm test" Implement JWT refresh and make all tests pass
```

Options: `--max <N>`, `--verify "<cmd>"`, `--verify-timeout <sec>`, `--promise "<TAG>"`, `--handover "<path>"`, `--no-blocked`, `--force`.

### 3. Overnight fresh-context loop: `goal-runner.cjs`

```bash
# Preview round-1 command and prompt
node scripts/goal-runner.cjs --harness claude --spec SPEC.md --verify "npm test" --dry-run

# Run multi-round fresh-context loop (supports codebuddy | claude | agy)
npm run goal:run -- --harness claude --spec SPEC.md --max 15 --verify "npm test" --progress .goal-progress.md
```

### 4. Cancel anytime: `/cancel-goal`

```text
/cancel-goal
```

## Security Model & Unattended Best Practices

- **No workspace state files**: `stop-hook.cjs` only reads `~/.goal-loop/<sha256(projectRoot)>.json`, never `.goal-loop.local.json` from the repository.
- **`verifyCmd` boundary**: `--verify` commands run via the shell in `projectRoot` with your current user permissions. Only run unattended loops on trusted repositories, ideally inside a dedicated `git worktree` and/or a container/sandbox with least-privilege credentials.

## Run Tests

```bash
npm test
```

## Inspiration & Disclaimer

Inspired by Antigravity's `/grill-me` + `/goal` workflows and the community Ralph Loop pattern. Implemented from scratch via clean-room design with zero proprietary code or prompts. Antigravity, WorkBuddy, CodeBuddy, and Claude Code are trademarks of their respective owners; this project is an independent open-source kit with no official affiliation.

## License

MIT
