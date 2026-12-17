# Biscuit Code fork ledger

Biscuit Code is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). This file lists every file the fork changed against upstream, grouped by area, so an upstream sync knows where to look for conflicts and what to keep.

Each `##` heading is one area: a `Why:` line, then a fenced list of globs. A file may sit in more than one area when several features touch it. `vp run fork:check` fails when a file the fork changed (merge-base diff against `upstream/main`) matches no glob. `vp run release:fork` runs the same check before it builds. Add new fork files to the area they belong to, or add an area.

## Branding and icons

Why: the fork has its own name, data folder, icons, wordmark and an unofficial-fork notice, so it installs beside T3 Code and is never mistaken for it.

```
assets/prod/**
apps/web/public/**
apps/web/index.html
apps/web/vite.config.ts
apps/web/src/branding.ts
apps/web/src/components/T3Wordmark.tsx
apps/web/src/components/ui/standalone-page.tsx
apps/web/src/components/settings/SettingsPanels.tsx
apps/web/src/lib/bootError.ts
apps/desktop/package.json
apps/desktop/src/app/DesktopEnvironment.ts
apps/desktop/src/app/DesktopAppIdentity.test.ts
apps/desktop/src/app/DesktopPreReadyPlatform.test.ts
apps/desktop/src/app/DesktopStartupRecovery.ts
```

## Telemetry off

Why: the fork must not report to T3 Code's analytics; analytics start disabled unless the user turns them on.

```
apps/server/src/telemetry/AnalyticsService.ts
apps/server/src/telemetry/AnalyticsService.test.ts
packages/shared/src/otelEnvironment.ts
```

## Split view

Why: show several threads side by side, with drag and drop from the sidebar, keyboard focus, swap and zoom, fork into a pane, and new sessions that can start in their own worktree.

```
apps/web/src/splitView/**
apps/web/src/components/AppSidebarLayout.tsx
apps/web/src/components/ReopenClosedViewShortcut.tsx
apps/web/src/components/RightPanelTabs.tsx
apps/web/src/components/ThreadRouteView.tsx
apps/web/src/components/Sidebar.tsx
apps/web/src/components/Sidebar.browser.test.tsx
apps/web/src/components/sidebar/SidebarThreadHeader.tsx
apps/web/src/components/threadActionMenu.logic.ts
apps/web/src/components/threadActionMenu.logic.test.ts
apps/web/src/components/chat/ChatHeader.tsx
apps/web/src/components/chat/ChatTerminalDrawers.tsx
apps/web/src/components/chat/useTimelineRewind.ts
apps/web/src/components/chat/useTimelineRewind.browser.test.tsx
apps/web/src/components/settings/KeybindingsSettings.logic.ts
apps/web/src/components/settings/ProjectDefaultsSettings.tsx
apps/web/src/components/settings/settingsSearch.ts
apps/web/src/composerDraftStore.ts
apps/web/src/composerDraftStore.test.ts
apps/web/src/hooks/useHandleNewThread.ts
apps/web/src/hooks/useHandleNewThread.test.ts
apps/web/src/hooks/useThreadActionMenu.ts
apps/web/src/hooks/useThreadActionMenu.test.ts
apps/web/src/routes/_chat.tsx
apps/web/test/fakeEnvironment.ts
packages/contracts/src/keybindings.ts
packages/contracts/src/settings.ts
packages/shared/src/keybindings.ts
apps/web/src/components/chat/PanelLayoutControls.tsx
```

## Ponytail band and Ricey toggle

Why: Claude threads show a compact ponytail band (level switch, session cost, agent time and reuse) in a thin header row inside the composer, and Ricey is off by default with a switch in Appearance (PR #1).

```
apps/server/src/ponytail/**
apps/server/src/usage/UsageService.ts
apps/web/src/components/chat/PonytailBand.tsx
apps/web/src/components/settings/AppearanceSettingsPanel.tsx
packages/contracts/src/index.ts
packages/contracts/src/ponytail.ts
third-party-licenses.config.json
```

## Composer project picker

Why: a new session picks its project from the composer row instead of only from the sidebar.

```
apps/web/src/components/BranchToolbar.tsx
apps/web/src/components/chat/DraftProjectControl.tsx
apps/web/src/components/chat/DraftHeroHeadline.tsx
apps/web/src/components/chat/DraftHeroHeadline.browser.test.tsx
```

## Pop-outs

Why: drag a sidebar thread or a split pane out of the window into its own window, placed at the cursor on that display. Dragging New session out opens a fresh session in a pop-out window that holds several sessions side by side; + in a pane adds another, and a thread, New session or pane grip dragged onto a pane edge splits the window there; a pane's grip moves it within the window.

```
apps/web/src/threadPopoutActions.ts
apps/web/src/threadPopoutStore.ts
apps/web/src/threadPopoutStore.test.ts
docs/user/thread-sidebar.md
apps/web/src/components/chat/ChatHeader.tsx
apps/web/src/components/ThreadPopoutHost.tsx
apps/web/src/composerDraftStore.ts
apps/web/src/hooks/useHandleNewThread.ts
apps/web/src/hooks/useThreadActionMenu.ts
apps/desktop/src/window/DesktopWindow.ts
apps/desktop/src/window/DesktopWindow.test.ts
```

## Mission control, mini window and tray

Why: one page for every running agent with quick answers to approvals and questions, an always-on-top mini window, a tray icon that shows how many agents run, and session templates.

```
apps/web/src/components/mission/**
apps/web/src/routes/_chat.mission.tsx
apps/web/src/routes/__root.tsx
apps/web/src/routeTree.gen.ts
apps/web/src/sonderTray.ts
apps/web/src/sonderTray.test.ts
apps/web/src/sonderTray.browser.test.ts
apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts
apps/web/src/lib/sessionTemplates.ts
apps/web/src/components/CommandPalette.tsx
apps/web/src/components/ThreadNotificationCoordinator.tsx
apps/web/src/components/sidebar/SidebarChrome.tsx
apps/web/src/components/sidebar/SidebarSessionTemplates.tsx
apps/web/src/components/sidebar/mainAppLocation.ts
apps/desktop/src/window/DesktopTray.ts
apps/desktop/src/window/DesktopWindow.ts
apps/desktop/src/ipc/DesktopIpcHandlers.ts
apps/desktop/src/ipc/channels.ts
apps/desktop/src/ipc/methods/trayImage.ts
apps/desktop/src/ipc/methods/trayImage.test.ts
apps/desktop/src/preload.ts
packages/contracts/src/ipc.ts
packages/contracts/src/settings.ts
oxlint-plugin-t3code/legacy-mock-soup-allowlist.json
```

## Catch-up and phone push

Why: a chip in the composer header that says what changed since you last looked at a thread, and an optional ntfy push of that summary to your phone.

```
apps/web/src/components/chat/ComposerCatchUp.tsx
apps/web/src/components/chat/catchUp.logic.ts
apps/web/src/components/chat/catchUp.logic.test.ts
apps/web/src/components/phonePush.ts
apps/web/src/components/ThreadNotificationCoordinator.tsx
apps/web/src/components/settings/NtfySettings.tsx
apps/web/src/components/settings/ntfyServerUrl.ts
apps/web/src/components/settings/ntfyServerUrl.test.ts
apps/web/src/components/settings/SettingsPanels.tsx
apps/web/src/components/settings/settingsSearch.ts
apps/server/src/notifications/**
apps/server/src/server.ts
apps/server/src/ws.ts
apps/server/src/auth/RpcAuthorization.ts
apps/server/src/observability/RpcInstrumentation.ts
packages/client-runtime/src/state/server.ts
packages/contracts/src/clientRpcPermissions.ts
packages/contracts/src/rpc.ts
packages/contracts/src/settings.ts
```

## Changes board and turn diffs

Why: list uncommitted work across threads in one place, and compare any two turns in the diff panel.

```
apps/web/src/components/changes/**
apps/web/src/routes/_chat.changes.tsx
apps/web/src/routeTree.gen.ts
apps/web/src/components/DiffPanel.tsx
apps/web/src/diffPanelStore.ts
apps/web/src/lib/checkpointRange.ts
apps/web/src/lib/checkpointRange.test.ts
apps/web/src/components/CommandPalette.tsx
apps/web/src/components/sidebar/SidebarChrome.tsx
apps/web/src/components/sidebar/mainAppLocation.ts
```

## Graphify

Why: put the project's graphify knowledge graph into every turn's context, with a composer chip and health badge that say whether it is ready, slow or missing.

```
apps/server/src/project/GraphifyContext.ts
apps/server/src/project/GraphifyContext.test.ts
apps/server/src/orchestration-v2/ProviderTurnStartService.ts
apps/server/src/orchestration-v2/ProviderTurnStartService.test.ts
apps/server/src/orchestration-v2/runtimeLayer.ts
apps/server/src/ws.ts
apps/server/src/auth/RpcAuthorization.ts
apps/server/src/observability/RpcInstrumentation.ts
apps/web/src/components/chat/ComposerGraphifyBadge.tsx
apps/web/src/components/chat/ChatComposer.tsx
apps/web/src/components/chat/ComposerControlsBar.tsx
apps/web/src/components/chat/MessagesTimeline.logic.ts
apps/web/src/components/chat/MessagesTimeline.logic.test.ts
packages/client-runtime/src/state/projectCommands.ts
packages/contracts/src/clientRpcPermissions.ts
packages/contracts/src/project.ts
packages/contracts/src/rpc.ts
packages/shared/package.json
packages/shared/src/graphifyContext.ts
packages/shared/src/graphifyContext.test.ts
```

## Done check

Why: a project script flagged to run after each turn is run when a turn completes; a failure is sent back to the agent with the script output, up to a retry limit, so "done" means the check passed.

```
apps/server/src/orchestration-v2/TurnCheckReactor.ts
apps/server/src/orchestration-v2/TurnCheckReactor.test.ts
apps/server/src/orchestration-v2/runtimeLayer.ts
apps/server/src/project/ProjectSetupScriptRunner.ts
apps/server/src/server.ts
apps/web/src/components/ProjectScriptsControl.tsx
apps/web/src/components/projectScriptEditor.tsx
apps/web/src/components/settings/ProjectActionsSettings.tsx
apps/web/src/projectScripts.ts
packages/contracts/src/t3ProjectFile.ts
packages/shared/src/projectScripts.ts
```

## Context, handoff and quota

Why: show how full the context is and what fills it (Claude only), hand the whole session to a new model on a model switch, offer a cheaper model for small prompts, offer to continue on another provider when a usage limit is hit, and warn when two agents edit one folder.

```
apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts
apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts
apps/server/src/orchestration-v2/Adapters/ClaudeAdapterSupport.ts
apps/server/src/orchestration-v2/Adapters/ClaudeQueryFake.ts
apps/server/src/orchestration-v2/ContextHandoffBudget.test.ts
apps/server/src/orchestration-v2/ContextHandoffDelivery.ts
apps/server/src/orchestration-v2/ContextHandoffService.ts
apps/server/src/orchestration-v2/ProjectionStore.ts
apps/server/src/orchestration-v2/ProjectionStore.test.ts
apps/server/src/orchestration-v2/ThreadStream.ts
apps/server/src/orchestration-v2/WireProjection.ts
apps/server/src/orchestration-v2/WireProjection.test.ts
apps/server/src/orchestration-v2/http.ts
apps/server/src/orchestration-v2/http.test.ts
apps/server/src/provider/agentContextBudget.json
apps/server/src/ws.test.ts
apps/server/benchmarks/**
apps/web/src/connection/runtime.ts
apps/web/src/components/chat/ComposerContextChip.tsx
apps/web/src/components/chat/ContextBreakdownPopup.tsx
apps/web/src/components/chat/contextBreakdown.logic.ts
apps/web/src/components/chat/contextBreakdown.logic.test.ts
apps/web/src/components/chat/ComposerCheapModelChip.tsx
apps/web/src/components/chat/cheapModelSuggestion.ts
apps/web/src/components/chat/cheapModelSuggestion.test.ts
apps/web/src/components/chat/ComposerEditClash.tsx
apps/web/src/components/chat/ComposerEditClash.test.ts
apps/web/src/components/chat/UsageLimitRecoveryBanner.tsx
apps/web/src/components/chat/useThreadLifecycle.tsx
packages/client-runtime/src/platform/capabilities.ts
packages/client-runtime/src/state/boundedThreadSnapshotHttp.ts
packages/client-runtime/src/state/boundedThreadSnapshotHttp.test.ts
packages/client-runtime/src/state/environmentThreads.ts
packages/client-runtime/src/state/models.ts
packages/client-runtime/src/state/threadShell.test.ts
packages/client-runtime/src/state/threadSnapshotHttp.ts
packages/contracts/src/environmentHttp.ts
packages/contracts/src/orchestrationV2.ts
packages/contracts/src/orchestrationV2ShellWire.ts
packages/provider-core/src/server/handoffBudget.ts
packages/provider-cursor/src/server/driver.test.ts
packages/shared/src/usageLimits.ts
packages/shared/src/usageLimits.test.ts
```

## Sonder mark and theme

Why: the Sonder mark (eight squares and a diamond) shows agent state on thread rows, sub-agents, loading screens and the tray, with a black and white Sonder theme as the default and Ricey, the session mascot.

```
apps/web/src/components/sonder/**
apps/web/src/components/sidebar/SidebarThreadRow.tsx
apps/web/src/components/T3Wordmark.tsx
apps/web/src/components/ChatView.tsx
apps/web/src/components/chat/ChatHeader.tsx
apps/web/src/components/chat/SubagentMark.tsx
apps/web/src/components/chat/SubagentMark.browser.test.tsx
apps/web/src/components/chat/ThreadSubagentsPanel.tsx
apps/web/src/components/chat/threadSubagentsPanel.logic.ts
apps/web/src/components/chat/threadSubagentsPanel.logic.test.ts
apps/web/src/components/chat/SessionMascot.tsx
apps/web/src/components/chat/sessionMascot.logic.ts
apps/web/src/components/chat/sessionMascot.logic.test.ts
apps/web/src/lib/bootSteps.ts
apps/web/src/lib/bootSteps.test.ts
apps/web/src/bootstrap.ts
apps/web/src/main.tsx
apps/web/src/vite-env.d.ts
apps/web/src/index.css
apps/web/src/themePalette.ts
apps/web/src/themePalette.test.ts
apps/web/src/themeBoot.test.ts
apps/web/src/components/settings/ThemeSettings.tsx
apps/web/src/hooks/useTheme.ts
apps/web/src/hooks/useTheme.test.ts
apps/desktop/src/window/DesktopWindow.ts
apps/server/src/httpResponseErrorGuard.ts
apps/mobile/generated-uniwind-theme-names.json
apps/mobile/generated-uniwind-themes.css
apps/mobile/uniwind-types.d.ts
packages/shared/src/themePalettes.ts
```

## Memory panel

Why: a settings panel for Claude memory files and claude-mem notes, with project-bound paths so the client cannot read or write outside the project memory folder.

```
apps/server/src/project/MemoryFiles.ts
apps/server/src/project/MemoryFiles.test.ts
apps/server/src/ws.ts
apps/server/src/auth/RpcAuthorization.ts
apps/server/src/observability/RpcInstrumentation.ts
apps/server/src/orchestration-v2/runtimeLayer.ts
apps/web/src/components/settings/MemorySettingsPanel.tsx
apps/web/src/components/settings/SettingsSidebarNav.tsx
apps/web/src/components/settings/settingsSearch.ts
apps/web/src/routes/_chat.settings.memory.tsx
apps/web/src/routeTree.gen.ts
packages/client-runtime/src/state/projectCommands.ts
packages/contracts/src/clientRpcPermissions.ts
packages/contracts/src/project.ts
packages/contracts/src/rpc.ts
docs/internals/04_environment-auth.md
```

## Bug reports and triage

Why: report a bug to the fork's GitHub repo with scrubbed diagnostics, and point the triage agent at the fork's repo instead of upstream's.

```
apps/server/src/feedback/**
apps/server/src/ws.ts
apps/server/src/auth/RpcAuthorization.ts
apps/server/src/observability/RpcInstrumentation.ts
apps/server/src/triage/TriageService.ts
apps/server/src/triage/triagePrompt.ts
apps/web/src/bugReportStore.ts
apps/web/src/AppRoot.tsx
apps/web/src/components/BugReportDialog.tsx
apps/web/src/components/CommandPalette.tsx
apps/web/src/components/settings/DiagnosticsSettings.tsx
apps/web/src/lib/bugReportUrl.ts
apps/web/src/lib/bugReportUrl.test.ts
apps/web/src/lib/bootError.ts
packages/client-runtime/src/state/server.ts
packages/contracts/src/server.ts
.github/triage/PLAYBOOK.md
```

## Skills and plugins manager

Why: one settings page lists skills and plugins for Claude and Codex and updates both agents; the composer shows project skill chips and per-thread Claude plugin switches that apply on the next turn without stopping the running one.

```
apps/web/src/components/settings/PluginsSettingsSection.tsx
apps/web/src/components/settings/ToolsSettingsPanel.tsx
apps/web/src/components/chat/ComposerToolChips.tsx
apps/web/src/components/chat/composerToolChips.logic.ts
apps/web/src/components/chat/composerToolChips.logic.test.ts
apps/server/src/provider/PluginInventory.ts
apps/server/src/provider/PluginInventory.test.ts
apps/server/src/provider/CodexProvider.ts
apps/server/src/provider/Drivers/ClaudeSkills.ts
apps/server/src/orchestration-v2/Orchestrator.ts
apps/server/src/orchestration-v2/Orchestrator.control-reads.test.ts
packages/contracts/src/agentTools.ts
packages/shared/src/agentTools.ts
packages/shared/src/agentTools.test.ts
```

## Dev performance alarm

Why: dev builds warn about long frames and a bloated JS heap, so performance regressions show up while coding.

```
apps/web/src/components/DevPerfAlarm.ts
apps/web/src/AppRoot.tsx
```

## Release and sync scripts

Why: one command releases the fork (version from commit titles, Windows installer, GitHub Release with a stable and a beta channel), one command merges upstream, and this ledger keeps both honest.

```
FORK.md
package.json
apps/server/package.json
apps/desktop/package.json
scripts/release-fork.ts
scripts/release-fork.test.ts
scripts/sync-upstream.ts
scripts/sync-upstream.test.ts
scripts/fork-ledger-check.ts
scripts/fork-ledger-check.test.ts
scripts/build-desktop-artifact.ts
scripts/build-desktop-artifact.test.ts
apps/web/src/components/settings/SettingsPanels.tsx
```

## i18n additions

Why: every string the fork added is translated into all 11 locales; the catalogs are generated, then hand-translated.

```
apps/web/src/i18n/translations/*.json
apps/desktop/src/i18n/translations/*.json
```

## Warm Claude sessions

Why: Claude's CLI stays alive for 15 minutes after its thread is hidden, and for 4 hours while the thread is on screen, instead of being released after 2 idle minutes and resumed on the next message.

```
apps/server/src/orchestration-v2/ProviderSessionManager.ts
apps/server/src/orchestration-v2/ProviderSessionManager.test.ts
apps/server/src/provider/Drivers/ClaudeDriver.ts
apps/server/src/provider/ProviderInstanceRegistry.ts
apps/server/src/provider/ProviderInstanceRegistry.test.ts
```
