import { Component } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import { APP_SHORTCUT_COMMANDS } from "../../lib/keybindings.ts";
import { groupProjects } from "../../lib/projectGroups.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  DEV_REPLAY_PROVIDER,
  LINK_HERE,
  type ProjectItem,
  projectRefOf,
  sameProjectRef,
  sameThreadRef,
  type ThreadItem,
  threadRefOf,
} from "../../model.ts";
import type { GroupedThread } from "../../lib/projectGroups.ts";

import { Button, Confirm } from "../../ui/index.ts";
import { ConnectionBanner } from "../auth/ConnectionBanner.ts";
import { PairingScreen } from "../PairingScreen.ts";
import { KeybindingListener, Sidebar } from "../Sidebar.ts";
import { sidebarProjectOf, sidebarThreadOf } from "../sidebar/sidebarLogic.ts";
import { SidebarToggle, sidebarToggleTitle, Tip } from "../sidebar/sidebarVisuals.ts";
import { AppRoute } from "../../routes.ts";
import { ThreadView } from "../ThreadView.ts";
import { ThreadWorkspaceDialog } from "../thread/threadWorkspace.ts";
import { AppMessage, type AppModel, AppProps } from "./appSchema.ts";
import { ThreadNotifications } from "./ThreadNotifications.ts";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import {
  activeThreadOf,
  expectedPullRequestHosts,
  rightPanelKey,
  rightPanelOpen,
  terminalOpenOf,
  threadContextOf,
} from "./appState.ts";
import { environmentUnreachable } from "./appRouting.ts";
import { isElectron } from "../../lib/desktop.ts";
import { DesktopWindowChrome } from "./DesktopWindowChrome.ts";
import { SshPasswordPromptDialog } from "../desktop/SshPasswordPromptDialog.ts";

// The page's own name (index.html), as apps/web's not-found page names APP_DISPLAY_NAME.
const APP_NAME = typeof document === "undefined" ? "T3 Code" : document.title;

const APP_COMMANDS = [...APP_SHORTCUT_COMMANDS];
const APP_COMMANDS_WITHOUT_FIND = APP_COMMANDS.filter((command) => command !== "chat.find");
// The Workflows page's right panel holds its run, so the page owns the toggle there.
const WORKFLOWS_COMMANDS = APP_COMMANDS_WITHOUT_FIND.filter(
  (command) => command !== "rightPanel.toggle",
);

/** A linked-thread route's environment, `LINK_HERE` being the primary until App resolves it. */
const hereOr = (environmentId: EnvironmentId | typeof LINK_HERE, primaryId: EnvironmentId) =>
  environmentId === LINK_HERE ? primaryId : environmentId;

let lastRows: {
  readonly grouped: object;
  readonly archived: ReadonlyArray<ThreadItem>;
  readonly result: ReturnType<typeof computeRows>;
} | null = null;

const computeRows = (
  grouped: {
    readonly projects: ReadonlyArray<ProjectItem>;
    readonly threads: ReadonlyArray<GroupedThread<ThreadItem>>;
  },
  archived: ReadonlyArray<ThreadItem>,
) => ({
  projects: grouped.projects.map(sidebarProjectOf),
  threads: grouped.threads.map(sidebarThreadOf),
  archivedThreads: archived.map(sidebarThreadOf),
});

/** The sidebar's and palette's rows, kept equal across renders that change neither list. */
function sidebarRowsOf(
  grouped: Parameters<typeof computeRows>[0],
  archived: ReadonlyArray<ThreadItem>,
) {
  if (lastRows !== null && lastRows.grouped === grouped && lastRows.archived === archived) {
    return lastRows.result;
  }
  const result = computeRows(grouped, archived);
  lastRows = { grouped, archived, result };
  return result;
}

const findablePage = (model: AppModel) =>
  activeThreadOf(model) !== null ||
  model.route._tag === "PullRequests" ||
  model.route._tag === "Issues";

// Pages most visits never open load as their own chunks; the import() is Component.lazy's API.
const ConnectAgentView = Component.lazy("ConnectAgentView", () =>
  import("../auth/ConnectAgentView.ts").then((module) => module.ConnectAgentView),
);

const WelcomeView = Component.lazy("WelcomeView", () =>
  import("../onboarding/WelcomeView.ts").then((module) => module.WelcomeView),
);

const IssuesView = Component.lazy("IssuesView", () =>
  import("../IssuesView.ts").then((module) => module.IssuesView),
);

const LinkedThreadView = Component.lazy("LinkedThreadView", () =>
  import("../LinkedThreadView.ts").then((module) => module.LinkedThreadView),
);

const PullRequestsView = Component.lazy("PullRequestsView", () =>
  import("../PullRequestsView.ts").then((module) => module.PullRequestsView),
);

const SettingsView = Component.lazy("SettingsView", () =>
  import("../SettingsView.ts").then((module) => module.SettingsView),
);

const UsageView = Component.lazy("UsageView", () =>
  import("../UsageView.ts").then((module) => module.UsageView),
);

const GuestView = Component.lazy("GuestView", () =>
  import("../auth/GuestView.ts").then((module) => module.GuestView),
);

const WorkflowsView = Component.lazy("WorkflowsView", () =>
  import("../WorkflowsView.ts").then((module) => module.WorkflowsView),
);

const NewThreadView = Component.lazy("NewThreadView", () =>
  import("../NewThreadView.ts").then((module) => module.NewThreadView),
);

// The palette and its settings search load on its first open; once loaded it stays mounted, so
// it keeps its state and its close transition.
let commandPaletteLoaded = false;
const CommandPalette = Component.lazy("CommandPalette", () =>
  import("../CommandPalette.ts").then((module) => {
    commandPaletteLoaded = true;
    return module.CommandPalette;
  }),
);

// The hosted app's T3 Connect pages: CLI sign-in and agent approval.
const ConnectCliAuthView = Component.lazy("ConnectCliAuthView", () =>
  import("../cloud/ConnectCliAuthView.ts").then((module) => module.ConnectCliAuthView),
);
const ApproveAgentView = Component.lazy("ApproveAgentView", () =>
  import("../auth/ApproveAgentView.ts").then((module) => module.ApproveAgentView),
);

// T3 Connect's root dialogs and device-approval notices, each its own chunk.
const T3ConnectGlobalDialogs = Component.lazy("T3ConnectGlobalDialogs", () =>
  import("../cloud/T3ConnectGlobalDialogs.ts").then((module) => module.T3ConnectGlobalDialogs),
);
const ConnectDeviceNotices = Component.lazy("ConnectDeviceNotices", () =>
  import("./ConnectDeviceNotices.ts").then((module) => module.ConnectDeviceNotices),
);

/** Loads every lazy page now; tests run it so a navigation never waits on a chunk import. */
export const preloadPages = Effect.promise(() =>
  Promise.all(
    [
      ConnectAgentView,
      WelcomeView,
      IssuesView,
      LinkedThreadView,
      PullRequestsView,
      SettingsView,
      UsageView,
      GuestView,
      WorkflowsView,
      NewThreadView,
      CommandPalette,
    ].map((page) => page.preload()),
  ),
);

/** App's `h`, with `keepAlive` for the recent thread views. */
type AppH = Html.H<AppMessage> &
  Component.KeepAliveHelpers<AppModel, typeof AppProps.Type, AppMessage, {}, Html.H<AppMessage>>;

export function AppView(h: AppH, model: AppModel) {
  const m = messagesFor(model.locale);
  if (model.authState === "checking") {
    return h.div
      .class("flex h-full w-full items-center justify-center text-xs text-muted-foreground")
      .children(m(msg("Connecting to T3 Code server…")));
  }

  if (model.route._tag === "Guest") {
    return GuestView(h, { props: { theme: model.theme } });
  }

  if (model.route._tag === "ConnectAgent") {
    return ConnectAgentView(h, {});
  }

  if (model.route._tag === "ConnectCli") return ConnectCliAuthView(h, {});
  if (model.route._tag === "ApproveAgent") return ApproveAgentView(h, {});

  if (model.authState === "needs-pairing") {
    return PairingScreen(h, {
      props: { reason: m(model.authReason || msg("Authentication required")) },
      onEmit: (event) => (event._tag === "Paired" ? AppMessage.PairedPairingScreen() : undefined),
    });
  }

  // apps/web renders onboarding full-page, outside the app shell.
  if (model.route._tag === "Welcome") {
    return WelcomeView(h, {
      onEmit: (event) =>
        event._tag === "Finished"
          ? AppMessage.RequestedGoHome()
          : AppMessage.RequestedSettingsSection({ section: "providers" }),
    });
  }

  const activeThread = activeThreadOf(model);
  const primaryEnvironment = model.environments.find((env) => env.primary);
  const primaryId = primaryEnvironment?.environmentId ?? null;
  // A page's chosen environment falls back to the primary while it is not connected.
  const connectedOr = (environmentId: EnvironmentId | null | undefined) =>
    model.environments.some(
      (env) => env.environmentId === environmentId && env.phase === "connected",
    )
      ? (environmentId ?? null)
      : null;
  const settingsEnvironmentId = connectedOr(model.settingsEnvironmentId);
  // The environments a page can switch to.
  const connectedEnvironments = model.environments
    .filter((env) => env.primary || env.phase === "connected")
    .map((env) => ({ environmentId: env.environmentId, label: env.label }));
  // The new-thread picker tells two same-named environments apart by their address.
  const draftEnvironments = model.environments
    .filter((env) => env.primary || env.phase === "connected")
    .map((env) => ({ environmentId: env.environmentId, label: env.label, address: env.address }));
  // Sidebar and palette show one row per project group, so a repository on two machines is one.
  const rows = sidebarRowsOf(
    groupProjects(model.projects, model.threads, model.projectGrouping, primaryId),
    model.archivedThreads,
  );
  const modelOptionsFor = (environmentId: EnvironmentId) =>
    environmentId === primaryId
      ? model.modelOptions
      : (model.environmentModels[environmentId] ?? []);
  // Settings and Usage open over the last thread, as apps/web's dialogs do.
  const overlaid =
    model.route._tag === "Settings" ||
    model.route._tag === "SettingsSection" ||
    model.route._tag === "Usage";
  const firstThread = model.threads[0];
  const shownThread: ScopedThreadRef | null =
    activeThread ??
    (overlaid
      ? (model.lastActiveThread ?? (firstThread === undefined ? null : threadRefOf(firstThread)))
      : null);
  const shownContext = shownThread === null ? null : threadContextOf(model, shownThread);
  const shownItem = shownContext?.item ?? null;
  const shownProject = shownContext?.project ?? null;
  // Until a paged-out thread's own load names its project, nothing borrows another's checkout.
  const shownResolved = shownItem !== null || shownContext?.unlisted?.status === "ready";
  const shownTerminalOpen =
    shownThread !== null && model.terminalOpenByThread[scopedThreadKey(shownThread)] === true;
  const unreachable =
    activeThread !== null && environmentUnreachable(model.environments, activeThread);
  const shownEnvironment =
    shownThread === null || shownThread.environmentId === primaryId
      ? undefined
      : model.environments.find((env) => env.environmentId === shownThread.environmentId);

  const projectOf = (ref: ScopedProjectRef) =>
    model.projects.find((p) => sameProjectRef(projectRefOf(p), ref));
  const workflowsEnvironmentId =
    model.route._tag === "Workflows" ? (connectedOr(model.route.search.env) ?? primaryId) : null;
  const linked =
    model.route._tag === "LinkedThread" && primaryId !== null
      ? {
          viaEnvironmentId: hereOr(model.route.params.viaEnvironmentId, primaryId),
          linkedEnvironmentId: hereOr(model.route.params.linkedEnvironmentId, primaryId),
        }
      : null;

  return h.div
    .class("relative flex h-full w-full overflow-hidden bg-background text-foreground")
    .attr("data-sidebar-state", model.sidebarOpen ? "expanded" : "collapsed")
    .children(
      !model.sidebarOpen &&
        h.div
          // Above the page header's drag region, so the window doesn't take its clicks.
          .class(
            "fixed left-[calc(var(--workspace-controls-left)+1px)] top-3 z-30 flex items-center [-webkit-app-region:no-drag]",
          )
          .children(
            Tip(h, {
              id: "sidebar-toggle",
              open: model.tooltip,
              label: sidebarToggleTitle(m),
              side: "bottom",
              onOpen: (id) => AppMessage.RequestedTooltip({ id }),
              onClose: (id) => AppMessage.DismissedTooltip({ id }),
              element: SidebarToggle(h, {
                label: m(msg("Toggle main sidebar")),
                open: false,
                onBackdrop: false,
                onPress: AppMessage.RequestedToggleSidebar(),
              }),
            }),
          ),
      model.sidebarOpen &&
        Sidebar(h, {
          props: {
            projects: rows.projects,
            threads: rows.threads,
            archivedThreads: rows.archivedThreads,
            olderSettled: model.olderSettled,
            environmentLabel: model.serverSummary?.environmentLabel,
            selectedThread: activeThread,
            activeRouteTag: model.route._tag,
            connectionStatus: model.connectionStatus,
            theme: model.theme,
          },
          onEmit: (event) => {
            switch (event._tag) {
              case "SelectedThread":
                return AppMessage.SelectedThread({ thread: event.thread });
              case "RequestedCreateThread":
                return AppMessage.RequestedCreateThread({
                  project: event.project,
                });
              case "RequestedSettleThread":
                return AppMessage.RequestedSettleThread({
                  thread: event.thread,
                  ...(event.nextThread !== undefined ? { nextThread: event.nextThread } : {}),
                });
              case "RequestedUnsettleThread":
                return AppMessage.RequestedUnsettleThread({
                  thread: event.thread,
                });
              case "RequestedMarkThreadUnread":
                return AppMessage.RequestedMarkThreadUnread({
                  thread: event.thread,
                });
              case "RequestedForkThread":
                return AppMessage.RequestedForkThread({ thread: event.thread });
              case "RequestedCreateThreadOnBranch":
                return AppMessage.RequestedNewThreadOnBranch({
                  project: event.project,
                  branch: event.branch,
                });
              case "RequestedOpenProjectSettings":
                return AppMessage.RequestedSettingsSection({ section: "projects" });
              case "RequestedArchiveThread":
                return AppMessage.RequestedArchiveThread({
                  thread: event.thread,
                });
              case "RequestedUnarchiveThread":
                return AppMessage.RequestedUnarchiveThread({
                  thread: event.thread,
                });
              case "RequestedSnoozeThread":
                return AppMessage.RequestedSnoozeThread({ thread: event.thread });
              case "RequestedUnsnoozeThread":
                return AppMessage.RequestedUnsnoozeThread({
                  thread: event.thread,
                });
              case "RequestedDeleteThread":
                return AppMessage.RequestedDeleteThread({ thread: event.thread });
              case "RequestedTogglePinThread":
                return AppMessage.RequestedTogglePinThread({
                  thread: event.thread,
                  pinned: event.pinned,
                });
              case "RequestedToggleTheme":
                return AppMessage.RequestedToggleTheme();
              case "RequestedToggleSidebar":
                return AppMessage.RequestedToggleSidebar();
              case "RequestedOpenCommandPalette":
                return AppMessage.RequestedOpenCommandPalette();
              case "RequestedOpenSettings":
                return AppMessage.RequestedOpenSettings();
              case "RequestedGoHome":
                return AppMessage.RequestedGoHome();
              case "RequestedNavigate":
                return AppMessage.RequestedNavigateWorkspace({ target: event.target });
              case "RequestedAddProject":
                return AppMessage.RequestedAddProject();
              case "RequestedMoveThreadWorkspace":
                return AppMessage.RequestedThreadWorkspace({
                  thread: event.thread,
                  mode: "project",
                });
              case "RequestedHistory":
                return AppMessage.PressedShortcut({
                  command: event.direction === "back" ? "navigation.back" : "navigation.forward",
                });
            }
          },
        }),

      h.main
        .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden outline-none")
        .attr("data-app-main", "")
        // A page without a thread is one F6 stop; a thread's view marks its own areas.
        .attr("data-workspace-area", activeThread === null ? "content" : undefined)
        .attr("data-workspace-order", activeThread === null ? "1" : undefined)
        .attr("tabindex", activeThread === null ? "-1" : undefined)
        .children(
          primaryEnvironment === undefined &&
            ConnectionBanner(h, {
              status: model.connectionStatus,
              environmentLabel: model.serverSummary?.environmentLabel ?? m(msg("this environment")),
              error: model.error,
              resolve: m,
            }),
          model.error !== null &&
            // Once the supervisor reports, transport trouble shows in the banners above.
            (primaryEnvironment !== undefined || model.connectionStatus !== "disconnected") &&
            h.div
              .class("border-b border-error/30 bg-error-surface px-4 py-2 text-xs text-error")
              .children(model.error),
          // The shown thread's view, kept under Settings and Usage; the last few threads stay
          // mounted off-screen, so switching back neither remounts nor resubscribes.
          unreachable &&
            h.div
              .class("flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center")
              .children(
                h.h2
                  .class("text-base font-semibold text-foreground")
                  .children(m(msg("Thread unavailable"))),
                h.p
                  .class("text-sm text-muted-foreground")
                  .children(
                    m(msg("This thread is on an environment this app is not connected to.")),
                  ),
                Button(h, {
                  size: "sm",
                  onPress: AppMessage.RequestedSettingsSection({ section: "connections" }),
                }).children(m(msg("Open Environments"))),
              ),
          shownThread !== null &&
            !unreachable &&
            h.keepAlive(
              ({ key, model: current }) => current.keptThreadViews.includes(key),
              (s) =>
                ThreadView(s, {
                  key: threadKey(shownThread),
                  props: {
                    threadId: shownThread.threadId,
                    environmentId: shownThread.environmentId,
                    fallbackThread: shownItem,
                    projectTitle:
                      shownProject?.title ?? (shownResolved ? m(msg("No project")) : ""),
                    environmentLabel:
                      shownEnvironment?.label ?? model.serverSummary?.environmentLabel,
                    cwd:
                      shownProject?.workspaceRoot ??
                      (shownResolved ? (model.serverSummary?.cwd ?? "") : ""),
                    ...(shownProject?.faviconPath
                      ? { projectFaviconPath: shownProject.faviconPath }
                      : {}),
                    scripts: shownProject?.scripts,
                    modelOptions: modelOptionsFor(shownThread.environmentId),
                    diffPanelOpen: rightPanelOpen(model),
                    ...(model.panelReopenRequests[rightPanelKey(model) ?? ""] === true
                      ? { panelReopenRequest: true }
                      : {}),
                    terminalOpen: shownTerminalOpen,
                    theme: model.theme,
                    ...(model.threadFindRequest !== null &&
                    model.threadFindRequest === rightPanelKey(model)
                      ? { findRequested: true }
                      : {}),
                    ...(model.openFileRequest !== null &&
                    model.openFileRequest.threadKey === rightPanelKey(model)
                      ? {
                          openFileRequest: {
                            path: model.openFileRequest.path,
                            line: model.openFileRequest.line,
                            requestId: model.openFileRequest.requestId,
                          },
                        }
                      : {}),
                    ...(model.previewToggleRequest?.threadKey === rightPanelKey(model)
                      ? {
                          previewToggleRequest: {
                            requestId: model.previewToggleRequest.requestId,
                            show: model.previewToggleRequest.show,
                          },
                        }
                      : {}),
                    ...(model.surfaceRequest?.threadKey === scopedThreadKey(shownThread)
                      ? {
                          openSurfaceRequest: {
                            kind: model.surfaceRequest.kind,
                            requestId: model.surfaceRequest.requestId,
                          },
                        }
                      : {}),
                  },
                  onEmit: (event) => {
                    switch (event._tag) {
                      case "RequestedOpenThreadRef":
                        return AppMessage.SelectedThread({ thread: event.thread });
                      case "RequestedCheckoutThread":
                        return AppMessage.RequestedCheckoutThread({
                          project: event.project,
                          branch: event.branch,
                          worktreePath: event.worktreePath,
                          prompt: event.prompt,
                        });
                      case "RequestedLaunchThread": {
                        const proj = projectOf(event.project);
                        const fallbackOpt = model.modelOptions[0];
                        return AppMessage.RequestedLaunchThread({
                          project: event.project,
                          provider:
                            proj?.defaultProvider ?? fallbackOpt?.provider ?? DEV_REPLAY_PROVIDER,
                          model: proj?.defaultModel ?? fallbackOpt?.model ?? "showcase",
                          prompt: event.prompt,
                        });
                      }
                      case "HandledPanelReopen":
                        return AppMessage.HandledPanelReopen();
                      case "HandledFindRequest":
                        return AppMessage.HandledFindRequest();
                      case "HandledOpenFileRequest":
                        return AppMessage.HandledOpenFileRequest();
                      case "RequestedToggleDiffPanel":
                        return AppMessage.RequestedToggleDiffPanel();
                      case "RequestedToggleTerminal":
                        return AppMessage.RequestedToggleTerminal();
                      case "RequestedOpenTerminal":
                        return AppMessage.RequestedOpenTerminal();
                      case "RequestedNewThreadInProject":
                        return AppMessage.RequestedNavigateWorkspace({ target: "new" });
                      case "RequestedNewThreadOnBranch":
                        return AppMessage.RequestedNewThreadOnBranch({
                          project:
                            shownProject === null
                              ? null
                              : {
                                  environmentId: shownProject.environmentId,
                                  projectId: shownProject.id,
                                },
                          branch: event.branch,
                        });
                      case "RequestedDeleteThread":
                        return AppMessage.RequestedDeleteThread({ thread: shownThread });
                      case "RequestedMoveThreadWorkspace":
                        return AppMessage.RequestedThreadWorkspace({
                          thread: shownThread,
                          mode: event.mode,
                        });
                      case "RequestedOpenProjectSettings":
                        return AppMessage.RequestedSettingsSection({
                          section: "projects",
                        });
                      // Forks and side chats open in the thread's own environment.
                      case "RequestedOpenThread":
                        return AppMessage.SelectedThread({
                          thread: {
                            environmentId: shownThread.environmentId,
                            threadId: event.threadId,
                          },
                        });
                      case "CreatedFork":
                        return AppMessage.CreatedFork({
                          source: shownThread,
                          thread: {
                            environmentId: shownThread.environmentId,
                            threadId: event.threadId,
                          },
                        });
                    }
                  },
                }),
            ),
          model.route._tag === "Settings" || model.route._tag === "SettingsSection"
            ? [
                SettingsView(h, {
                  props: {
                    section:
                      model.route._tag === "SettingsSection"
                        ? model.route.params.section
                        : "general",
                    serverSummary: model.serverSummary,
                    projectScope:
                      model.route._tag === "SettingsSection"
                        ? (model.route.search.project ?? null)
                        : null,
                    // All environments' projects, or the chosen one's.
                    projects:
                      settingsEnvironmentId === null
                        ? model.projects
                        : model.projects.filter((p) => p.environmentId === settingsEnvironmentId),
                    theme: model.theme,
                    palette: model.palette,
                    inAppNotifications: model.inAppNotifications,
                    jump: model.settingsJump,
                    scope: settingsEnvironmentId,
                    environments: model.environments
                      .filter((env) => env.primary || env.phase === "connected")
                      .map((env) => ({
                        environmentId: env.environmentId,
                        label: env.label,
                        primary: env.primary,
                        address: env.address,
                      })),
                  },
                  onEmit: (event) => {
                    switch (event._tag) {
                      case "SelectedSection":
                        return AppMessage.RequestedSettingsSection({ section: event.section });
                      case "SelectedTheme":
                        return AppMessage.SelectedTheme({ theme: event.theme });
                      case "SelectedPalette":
                        return AppMessage.SelectedPalette({ palette: event.palette });
                      // The form saves the client setting itself; App hears it from there.
                      case "ToggledInAppNotifications":
                        return undefined;
                      case "RequestedBack":
                        return AppMessage.RequestedGoHome();
                      case "SelectedEnvironment":
                        return AppMessage.RequestedSettingsEnvironment({
                          environmentId: event.environmentId,
                        });
                    }
                  },
                }),
              ]
            : model.route._tag === "PullRequests"
              ? PullRequestsView(h, {
                  props: {
                    theme: model.theme,
                    route: model.route,
                    environments: model.environments
                      .filter((env) => env.primary || env.phase === "connected")
                      .map((env) => ({
                        environmentId: env.environmentId,
                        label: env.label,
                        primary: env.primary,
                        projectIds: model.projects
                          .filter((p) => p.environmentId === env.environmentId)
                          .map((p) => p.id),
                      })),
                    expectedHosts: expectedPullRequestHosts(model.projects),
                    findRequest: model.findRequest,
                  },
                  onEmit: (event) => {
                    if (event._tag === "RequestedOpenThread")
                      return AppMessage.SelectedThread({ thread: event.thread });
                    const ref = event.project;
                    if (event._tag === "RequestedCheckoutThread")
                      return AppMessage.RequestedCheckoutThread({
                        project: ref,
                        branch: event.branch,
                        worktreePath: event.worktreePath,
                        prompt: event.prompt,
                      });
                    const proj = projectOf(ref);
                    const fallbackOpt = model.modelOptions[0];
                    return AppMessage.RequestedLaunchThread({
                      project: ref,
                      provider:
                        proj?.defaultProvider ?? fallbackOpt?.provider ?? DEV_REPLAY_PROVIDER,
                      model: proj?.defaultModel ?? fallbackOpt?.model ?? "showcase",
                      prompt: event.prompt,
                    });
                  },
                })
              : model.route._tag === "Issues"
                ? IssuesView(h, {
                    props: {
                      theme: model.theme,
                      route: model.route,
                      projects: model.projects,
                      labelEnvironments: connectedEnvironments.length > 1,
                      findRequest: model.findRequest,
                    },
                    onEmit: (event) => {
                      if (event._tag === "RequestedOpenThread")
                        return AppMessage.SelectedThread({ thread: event.thread });
                      if (event._tag === "RequestedOpenCommandPalette")
                        return AppMessage.RequestedOpenCommandPaletteWithQuery({
                          query: event.query,
                          linkedThreads: event.linkedThreads,
                        });
                      const ref = event.project;
                      const proj = projectOf(ref);
                      const fallbackOpt = model.modelOptions[0];
                      return AppMessage.RequestedLaunchThread({
                        project: ref,
                        provider:
                          proj?.defaultProvider ?? fallbackOpt?.provider ?? DEV_REPLAY_PROVIDER,
                        model: proj?.defaultModel ?? fallbackOpt?.model ?? "showcase",
                        prompt: event.prompt,
                      });
                    },
                  })
                : model.route._tag === "Usage" && primaryId !== null
                  ? [
                      UsageView(h, {
                        props: {
                          primaryEnvironmentId: primaryId,
                          selectedEnvironmentIds: model.usageEnvironmentIds,
                          environments: connectedEnvironments,
                        },
                        onEmit: (event) =>
                          event._tag === "RequestedClose"
                            ? AppMessage.RequestedGoHome()
                            : AppMessage.RequestedUsageEnvironments({
                                environmentIds: event.environmentIds,
                              }),
                      }),
                    ]
                  : model.route._tag === "Workflows" && workflowsEnvironmentId !== null
                    ? WorkflowsView(h, {
                        props: {
                          theme: model.theme,
                          search: model.route.search,
                          environmentId: workflowsEnvironmentId,
                          environments: connectedEnvironments,
                        },
                        onEmit: (event) =>
                          event._tag === "RequestedOpenThread"
                            ? event.via === null
                              ? AppMessage.SelectedThread({ thread: event.thread })
                              : AppMessage.RequestedRoute({
                                  route: AppRoute.LinkedThread({
                                    params: {
                                      viaEnvironmentId: event.via,
                                      linkedEnvironmentId: event.thread.environmentId,
                                      linkedThreadId: event.thread.threadId,
                                    },
                                  }),
                                })
                            : event._tag === "RequestedOpenRoute"
                              ? AppMessage.RequestedRoute({ route: event.route })
                              : event._tag === "RequestedEnvironment"
                                ? AppMessage.RequestedWorkflowsEnvironment({
                                    environmentId: event.environmentId,
                                  })
                                : event._tag === "RequestedSearch"
                                  ? AppMessage.RequestedWorkflowsSearch({
                                      search: event.search,
                                      history: event.history,
                                    })
                                  : undefined,
                      })
                    : (model.route._tag === "NewThread" || model.route._tag === "Draft") &&
                        primaryId !== null
                      ? NewThreadView(h, {
                          // A project picked while /new is open starts a fresh draft for it.
                          key:
                            model.route._tag === "Draft"
                              ? `draft:${model.route.params.draftId}`
                              : `new:${model.route.search.env ?? ""}:${model.route.search.project ?? ""}:${model.route.search.noProject ?? ""}`,
                          props: {
                            projects: model.projects,
                            modelOptions: model.modelOptions,
                            primaryEnvironmentId: primaryId,
                            environments: draftEnvironments,
                            draftRouting: true,
                            ...(model.route._tag === "Draft"
                              ? { draftId: model.route.params.draftId }
                              : {
                                  startWithoutProject: model.route.search.noProject === "true",
                                  ...(model.route.search.branch === undefined
                                    ? {}
                                    : { initialBranch: model.route.search.branch }),
                                  ...(model.route.search.project === undefined
                                    ? {}
                                    : {
                                        initialProject: {
                                          environmentId: model.route.search.env ?? primaryId,
                                          projectId: model.route.search.project,
                                        },
                                      }),
                                }),
                          },
                          // No outside entry to the sidebar's add-project field yet: the palette
                          // opens on its "Add project" action instead.
                          onEmit: (event) =>
                            event._tag === "RequestedAddProject"
                              ? AppMessage.RequestedAddProject()
                              : undefined,
                        })
                      : model.route._tag === "LinkedThread" && linked !== null
                        ? LinkedThreadView(h, {
                            key: `linked:${linked?.viaEnvironmentId}:${model.route.params.linkedThreadId}`,
                            props: {
                              viaEnvironmentId: linked.viaEnvironmentId,
                              viaLabel:
                                model.environments.find(
                                  (env) => env.environmentId === linked.viaEnvironmentId,
                                )?.label ?? m(msg("this environment")),
                              linkedEnvironmentId: linked.linkedEnvironmentId,
                              threadId: model.route.params.linkedThreadId,
                              theme: model.theme,
                            },
                          })
                        : model.route._tag === "NotFound"
                          ? h.div
                              .class(
                                "flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center",
                              )
                              .children(
                                h.h1
                                  .class("text-lg font-medium text-foreground")
                                  .children(m(msg("Page not found"))),
                                h.p
                                  .class("max-w-sm text-sm text-muted-foreground")
                                  .children(
                                    m(
                                      msg`This link doesn't point to a page in ${{ appName: APP_NAME }}. Go home to choose a project or start a thread.`,
                                    ),
                                  ),
                                Button(h, {
                                  onPress: AppMessage.RequestedGoHome(),
                                }).children(m(msg("Go home"))),
                              )
                          : null,
        ),

      ThreadNotifications(h, {
        props: {
          notification: model.notification,
          activeThread,
          inAppNotifications: model.inAppNotifications,
          notificationMode: model.notificationMode,
        },
        onEmit: (event) => AppMessage.SelectedThread({ thread: event.thread }),
      }),

      // Keyed: they hold state across sign-in, which changes the siblings before them.
      hasCloudPublicConfig()
        ? T3ConnectGlobalDialogs(h, { key: "t3-connect-dialogs", props: {} })
        : null,
      ConnectDeviceNotices(h, { key: "connect-device-notices" }),

      Confirm.Host(h),
      threadWorkspaceDialog(h, model),
      isElectron && SshPasswordPromptDialog(h, { props: {} }),

      isElectron &&
        DesktopWindowChrome(h, {
          onEmit: (event) =>
            AppMessage.PressedShortcut({
              command: event.direction === "back" ? "navigation.back" : "navigation.forward",
            }),
        }),

      KeybindingListener(h, {
        props: {
          // Find belongs to a thread or the PR and issue lists; elsewhere the browser's own find runs.
          handles: findablePage(model)
            ? APP_COMMANDS
            : model.route._tag === "Workflows"
              ? WORKFLOWS_COMMANDS
              : APP_COMMANDS_WITHOUT_FIND,
          terminalOpen: terminalOpenOf(model),
          usagePageOpen: model.route._tag === "Usage",
          rightPanelOpen: rightPanelOpen(model),
        },
        onEmit: (event) => AppMessage.PressedShortcut({ command: event.command }),
      }),

      (model.commandPaletteOpen || commandPaletteLoaded) &&
        CommandPalette(h, {
          props: {
            open: model.commandPaletteOpen,
            mode: model.commandPaletteMode,
            ...(model.commandPaletteMode === "workspace-folder"
              ? { workspaceFolder: model.commandPaletteWorkspaceFolder }
              : {}),
            ...(model.commandPaletteQuery !== null
              ? {
                  initialQuery: model.commandPaletteQuery.query,
                  ...(model.commandPaletteQuery.linkedThreads
                    ? { linkedThreads: model.commandPaletteQuery.linkedThreads }
                    : {}),
                }
              : {}),
            activeThread,
            primaryEnvironmentId: primaryId,
            palette: model.palette,
            projects: rows.projects,
            threads: rows.threads,
            archivedThreads: rows.archivedThreads,
            olderSettled: model.olderSettled,
            theme: model.theme,
          },
          onEmit: (event) => {
            switch (event._tag) {
              case "RequestedClose":
                return AppMessage.RequestedCloseCommandPalette();
              case "SelectedThread":
                return AppMessage.SelectedThread({ thread: event.thread });
              case "RequestedCreateThread":
                return AppMessage.RequestedCreateThread({
                  project: event.project,
                });
              case "RequestedCreateThreadOnBranch":
                return AppMessage.RequestedNewThreadOnBranch({
                  project: event.project,
                  branch: event.branch,
                });
              case "RequestedSelectTheme":
                return AppMessage.SelectedTheme({ theme: event.theme });
              case "RequestedSelectPalette":
                return AppMessage.SelectedPalette({ palette: event.palette });
              case "RequestedUnsnoozeThread":
                return AppMessage.RequestedUnsnoozeThread({ thread: event.thread });
              case "RequestedTogglePinThread":
                return AppMessage.RequestedTogglePinThread({
                  thread: event.thread,
                  pinned: event.pinned,
                });
              case "RequestedDeleteThread":
                return AppMessage.RequestedDeleteThread({ thread: event.thread });
              case "RequestedOpenSettings":
                return AppMessage.RequestedOpenSettings();
              case "RequestedOpenSettingsSection":
                return AppMessage.RequestedSettingsSection({
                  section: event.section,
                  ...(event.targetId === undefined ? {} : { targetId: event.targetId }),
                });
              case "RequestedForkThread":
                return AppMessage.RequestedForkThread({ thread: event.thread });
              case "RequestedSnoozeThread":
                return AppMessage.RequestedSnoozeThread({ thread: event.thread });
              case "RequestedSettleThread":
                return AppMessage.RequestedSettleThread({ thread: event.thread });
              case "RequestedUnsettleThread":
                return AppMessage.RequestedUnsettleThread({ thread: event.thread });
              case "RequestedArchiveThread":
                return AppMessage.RequestedArchiveThread({ thread: event.thread });
              case "RequestedMarkThreadUnread":
                return AppMessage.RequestedMarkThreadUnread({
                  thread: event.thread,
                });
              case "RequestedFindInThread":
                return AppMessage.RequestedFindInThread();
              case "RequestedOpenFile":
                return AppMessage.RequestedOpenFile({ path: event.path, line: event.line });
              case "RequestedNavigate":
                return AppMessage.RequestedNavigateWorkspace({ target: event.target });
              case "RequestedShowLinkedItems":
                return AppMessage.RequestedShowLinkedItems({ thread: event.thread });
              case "RequestedMoveThreadWorkspace":
                return AppMessage.RequestedThreadWorkspace({
                  thread: event.thread,
                  mode: "project",
                });
            }
          },
        }),
    );
}

/** apps/web ThreadWorkspaceDialogHost: keyed by thread and mode, so each open starts fresh. */
function threadWorkspaceDialog(h: Html.H<AppMessage>, model: AppModel) {
  const request = model.threadWorkspaceDialog;
  if (request === null) return null;
  const { thread } = request;
  const shell = [...model.threads, ...model.archivedThreads].find((candidate) =>
    sameThreadRef(threadRefOf(candidate), thread),
  );
  return ThreadWorkspaceDialog(h, {
    key: `thread-workspace:${threadKey(thread)}:${request.mode}`,
    props: {
      thread,
      mode: request.mode,
      projects: model.projects.filter((project) => project.environmentId === thread.environmentId),
      projectId: shell?.projectId ?? null,
      worktreePath: shell?.worktreePath ?? null,
    },
    onEmit: () => AppMessage.ClosedThreadWorkspaceDialog(),
  });
}
