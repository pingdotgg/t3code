# Where things go in T3 Code

This map describes the tree the fork is built on (upstream tag v0.1.13) and says
where each kind of addition belongs. Every later fork decision cites it. Paths
are repo-relative; line numbers are from v0.1.13 and drift with each rebase, so
search for the named symbol when a line no longer matches.

The upstream docs this map sits on: `AGENTS.md`, `docs/internals/00_glossary.md`
to `17_scripts.md`, and `docs/user/`.

## How it is built

- `apps/server`: Node server on Effect. A WebSocket RPC layer (`apps/server/src/ws.ts`)
  in front of event-sourced orchestration in `apps/server/src/orchestration-v2`
  (`Orchestrator` turns commands into events, `EventSink` stores them, projections in
  `ProjectionStore.ts` are what clients read).
- `packages/provider-*` and `apps/server/src/orchestration-v2/Adapters`: one adapter per
  agent CLI. They implement `ProviderAdapterV2`
  (`packages/provider-core/src/server/ProviderAdapter.ts`, `openSession` then
  `startTurn`, `steerTurn`, `interruptTurn`).
- `packages/contracts`: the wire. Every RPC, event, command and setting schema.
- `packages/client-runtime`: connection and state shared by web and mobile.
- `apps/web` (React, Vite, TanStack routes), `apps/desktop` (Electron around web plus a
  bundled server), `apps/mobile` (React Native). `apps/mobile-nitro` exists only on
  upstream main, not at v0.1.13.
- State: sqlite (`statev2.sqlite`) for orchestration and projections, migrations in
  `apps/server/src/persistence/Migrations/` registered in `persistence/Migrations.ts`.
  Server settings are a JSON file, not sqlite (`apps/server/src/serverSettings.ts`).

## Thread lifecycle

| Step                                       | Where                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Thread created                             | command `thread.create` (`packages/contracts/src/orchestrationV2.ts`), handled in `Orchestrator.ts` (`case "thread.create"`, `dispatchThreadCreate`), event `thread.created`   |
| First message                              | same handler: `threadCreateInitialMessage` then `dispatchMessage`; later messages use the `message.dispatch` command                                                           |
| Settings for the turn (cwd, mode, folders) | `RuntimePolicyV2.layerFromProjectStore` in `apps/server/src/orchestration-v2/RuntimePolicy.ts`, resolved from the thread's project                                             |
| Prompt text assembled                      | `ProviderTurnStartService.ts`: `withMessageSenderNote`, then `startWithHandoffs` prepends handoff and side-chat context with `withInlineContext` (`ContextHandoffDelivery.ts`) |
| Handed to the provider                     | `RunExecutionService.ts` builds the turn input (`message`, `runtimePolicy`, `appContext`) and calls `session.startTurn`                                                        |
| Turn ends                                  | adapters emit `turn.terminal` (completed, interrupted, cancelled, failed); `ProviderEventIngestor.ts` turns it into `run.updated`. Interrupt is the `run.interrupt` command    |

## What each provider gets from T3 besides the user's message

T3's own instructions are built by two shared functions in
`packages/provider-core/src/server/`: `buildRuntimeInstructions`
(`runtimeInstructions.ts`: runtime info, PR linking, feedback, folder list) and
`T3_CODE_ORCHESTRATION_INSTRUCTIONS` (`orchestrationInstructions.ts`). The
orchestrator never calls them; each adapter does and picks its own channel.

| Provider                                                      | Channel for T3's text                                                      | Call site                                                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Claude Code                                                   | system prompt append, once per session                                     | `ClaudeAdapterV2.ts` (`buildRuntimeInstructions` call, `systemPrompt.append`)                     |
| Codex                                                         | `turn/start.additionalContext`, every turn, entries capped near 4000 bytes | `apps/server/src/provider/CodexDeveloperInstructions.ts`                                          |
| ACP family (Antigravity, Kiro, Grok, fx, ACP registry agents) | wrapped around the first prompt, resent when changed                       | `packages/provider-acp/src/server/adapter.ts`                                                     |
| Cursor                                                        | first user message prefix, resent when changed                             | `packages/provider-cursor/src/server/adapter.ts`                                                  |
| OpenCode                                                      | session instructions entry                                                 | `packages/provider-opencode/src/server/v2/adapter.ts` (and v1 `adapter.ts`)                       |
| Muse                                                          | first input part of `turn/start`                                           | `packages/provider-muse/src/server/adapter.ts`                                                    |
| Pi                                                            | a generated Pi extension hooking `before_agent_start`                      | `packages/provider-pi/src/server/mcpExtensionSource.ts`; does not call `buildRuntimeInstructions` |

Each provider also reads its own files from the thread's cwd and home (CLAUDE.md,
AGENTS.md, skills folders); T3 does not manage those. What each provider reads on
its own (rules, skills, hooks, memory) is tabled in
[codeguard notes/agent-providers.md](https://github.com/tieo/codeguard/blob/main/notes/agent-providers.md).

## Extension points that need no core change

| Point                                                                                    | What it can add                                                          | Scope                 |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------- |
| Provider-native files (CLAUDE.md, AGENTS.md, `.claude/skills`, provider MCP config)      | instructions, skills, tools, read by the CLI itself                      | repo or provider home |
| Claude launch arguments (`--append-system-prompt-file`)                                  | system prompt text, Claude only                                          | per provider instance |
| T3 MCP server (`apps/server/src/mcp`) and outside agents (`docs/user/outside-agents.md`) | an outside program reads, starts, messages and stops threads             | per environment       |
| `t3` CLI (`docs/user/cli.md`)                                                            | `t3 thread start/send/show/list` on the server host                      | host                  |
| `t3.json` (`packages/contracts/src/t3ProjectFile.ts`)                                    | scripts, worktree setup, settle hooks, preview URL; no instruction field | project repo          |
| Scheduled tasks (`apps/server/src/scheduledTasks`)                                       | a prompt on a schedule or webhook into a thread                          | project               |
| Workflows (Labs, `~/.t3/workflows/*.ts`)                                                 | durable TypeScript with agent steps and triggers                         | environment           |
| ACP custom providers (`docs/user/providers-acp.md`)                                      | any ACP agent as a provider                                              | environment           |

T3 has no plugin API for UI, no hook system for outside code, and no global or
per-project instructions setting that reaches agent turns. The `*Instructions`
settings in `packages/contracts/src/settings.ts` feed only titles, branch names,
commit and PR text, and review guides.

## Where each kind of change goes

- **New provider or provider behaviour:** its package or adapter. Rules in
  `docs/internals/03_providers.md`.
- **New server capability:** an Effect service (`docs/internals/02_effect-services.md`),
  exposed as an RPC in `packages/contracts/src/rpc.ts` with its scope in
  `packages/contracts/src/clientRpcPermissions.ts`, a thin handler in `ws.ts`, and an
  MCP tool in `apps/server/src/mcp/toolkits` so agents and scheduled tasks reach it too.
- **Thread state change:** a command and event in `orchestrationV2.ts`, handled by the
  orchestrator, stored in the thread projection.
- **New stored data:** fork-only tables are created idempotently (`CREATE TABLE IF NOT
  EXISTS`) when their service's layer is built, never as a numbered migration, because
  upstream's next migration would take the same number and the rebased server would refuse
  to start.
- **Setting:** schema in `settings.ts` in the right tier (client, server, or project
  override via `PROJECT_SCOPED_SERVER_SETTING_KEYS`). Web row in
  `apps/web/src/components/settings/SettingsPanels.tsx` plus `settingsSearch.ts`; mobile
  row in `apps/mobile/src/features/settings/`, device-local ones in
  `apps/mobile/src/persistence/mobile-preferences.ts`; cross-environment sync in
  `packages/client-runtime/src/state/sharedSettings.ts`.
- **Client command:** `createEnvironmentRpcCommand` in `packages/client-runtime/src/state/`,
  UI gated with its `permissionAtom`.
- **Web UI:** routes in `apps/web/src/routes`, sidebar `components/Sidebar.tsx`, chat
  `components/ChatView.tsx`, primitives `components/ui` (`docs/internals/10_web-ui.md`).
- **Mobile UI:** screens in `apps/mobile/src/Stack.tsx`, features in
  `apps/mobile/src/features/<area>` (`docs/internals/11_mobile-layout.md`,
  `12_mobile-navigation.md`).
- **Issue trackers:** `apps/server/src/issue/IssueTrackerRegistry.ts` takes trackers that
  implement `IssueTrackerApi` (`packages/source-control-core/src/server/IssueTracker.ts`);
  Linear and Jira are the standalone examples. The Issues screens on web and mobile and
  the issue-to-thread links work for any registered tracker.
- **Copy:** every user-facing string translated (`docs/internals/14_i18n.md`).

## Shared project memory for every thread

Question: where would T3 hand every thread the shared memory of its project,
whatever provider runs it?

No such point exists today. The narrowest one to add:

1. Add an optional `projectMemory` text to `ProviderAdapterV2RuntimePolicy`
   (`packages/provider-core/src/server/ProviderAdapter.ts`). Every adapter already
   receives this policy.
2. Fill it in `RuntimePolicyV2.layerFromProjectStore` (`RuntimePolicy.ts`), which already
   looks up the thread's project to resolve its cwd.
3. Render it in `buildRuntimeInstructions`, which already takes the runtime policy.

That reaches Claude Code (system prompt), Codex (developer context), the ACP family,
Cursor, OpenCode and Muse through code they already run. Two call sites need a small
edit: Claude passes only `cwd` and `workspace` into `buildRuntimeInstructions`, and Codex
needs the memory as its own `additionalContext` entry because of the per-entry size
cap. Pi needs one more edit in its extension source. Claude builds its system prompt
once per session, so a memory change reaches a running Claude thread only at its next
session.

The existing per-turn `appContext` channel (`RunExecutionService.ts`, filled from
`mcpApps/McpAppModelContext.ts`) is the alternative. It reaches Codex, Claude and ACP
as quoted user-level context, not as instructions, and Cursor, OpenCode, Pi and Muse
ignore it.

Claude Code, Muse and Qwen Code already keep memory as a `MEMORY.md` index plus one
file per memory, so the text handed to each thread is that index. Where the store
lives is a separate decision.
