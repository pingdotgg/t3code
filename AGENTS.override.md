# rocc agent essentials

rocc is a public fork of pingdotgg/t3code: a Node WebSocket server wraps coding-agent CLIs and serves
web, desktop and mobile clients. Hand patches and the generated rebrand are described in
`docs/rocc-fork.md`. Nothing private belongs in this repo.

This short file replaces the long `AGENTS.md` for Codex (`AGENTS.override.md` wins in the same
folder) and Claude Code (`CLAUDE.md` imports it). `AGENTS.md` is upstream's full guide: read the
section you need on demand, not the whole file.

## Hard rules

- Never kill by pattern (`pkill -f`, `pgrep | kill`). Kill only a PID you captured at spawn. This
  machine runs other servers, and your own argv holds this worktree's path.
- Never open the live data folder (`~/.t3/userdata`, or the rocc home) read-write, start a server on
  it, or clean it up. Copy test data in (never symlink); use `statev2.sqlite`.
- Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev. Dev is single-origin and Vite proxies the API.
- Start dev servers and builds from your own shell. No `nohup`, `setsid`, `tmux` or `systemd-run`.
- Do not edit or import from `.repos/` (vendored references).
- Do not commit plans, research notes or scratch files. Never open a PR unless asked.
- Do not add telemetry, analytics SDKs or new outbound hosts. Run `bash scripts/rocc-telemetry-guard.sh`
  after touching network, desktop, web or mobile code.
- Do not edit generated rebrand output by hand. See `docs/rocc-fork.md` ("Changing the brand").

## Commands

- Setup: `vp i` (wait while `.t3/setup-running` names a live PID).
- Before you push: `vp run check:changed`. Do not run repo-wide checks (`vp check`,
  `vp run -r test`, `vp run -r typecheck`) unless asked; CI owns them.
- Iterate: `vp test run <files>` (`-t "<name>"` for big files), `vp run typecheck`.
- Run `node -e` snippets from the owning package (`effect` does not resolve from the root).
- Commits: conventional titles, plain language (`fix(web): new threads no longer spike CPU`).

## Layout

- `apps/server`: WebSocket server, event-sourced orchestration, providers, checkpointing.
- `apps/web` (React/Vite), `apps/desktop` (Electron), `apps/mobile`, `apps/mobile-nitro`, `apps/marketing`.
- `packages/contracts`: wire schemas only. `packages/shared`: runtime utils, no barrel.
  `packages/client-runtime`: client state shared by web and mobile.
- Internal docs live in `docs/internals/` (numbered; `00_glossary.md` first), runbooks in
  `docs/operations/`, user docs in `docs/user/`.

## Working defaults

- Smallest change that makes the behavior unsurprising. No scope creep, no speculative machinery.
- A feature touches every surface: chat, settings, palette, web, desktop, both mobile clients, each
  provider adapter, and contracts for any wire change. Say which applied.
- Inferred types over annotations; no `any`. Default to no comments; add one only for a constraint
  the code cannot show.
- React effects only to sync with external systems; derive in render. No continuously repainting animations.
- Translate user-facing copy (`vp run i18n:generate`, `vp run i18n:check`).
- Keep changes cheap on websockets and renders.

## Read on demand

Before changing an area, read its doc in `docs/internals/` (architecture `01`, Effect services `02`,
providers `03`, auth `04`, remote `05`, web UI `10`, i18n `14`, testing `15`, performance `16`,
scripts `17`). `AGENTS.md` has the full area table, the PR and documentation rules, the dev-server
rules and the code taste list. Check `SECURITY.md` before security work.

<!-- rct-agent-pack:codex-instructions -->
## RCT Agent Pack

Use the RCT MCP tools for code-grounded context and verification when they apply. Follow the installed RCT skills when their descriptions match the task.
