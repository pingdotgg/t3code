import { Command, Component, Head, Router, Subscription } from "effect/ui";
import { Html, HtmlHead, HtmlSubscription } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { getThreadSortTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { findProjectByPath } from "@t3tools/client-runtime/state/projects";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";

import { I18n } from "../i18n/I18n.ts";
import * as Layers from "../services/layers.ts";
import { ListIssues } from "./issue/issueList.ts";
import {
  ListPullRequestPartitions,
  ListPullRequests,
  RestoredPullRequestList,
} from "./pullRequest/pullRequestListQueries.ts";
import {
  currentLocale,
  DEFAULT_LOCALE,
  loadLocale,
  messagesFor,
  resolveUiLocale,
} from "../i18n/messages.ts";
import { applyT3ThemeColors } from "../lib/theme.ts";
import { projectGroupMembers } from "../lib/projectGroups.ts";
import {
  DEV_REPLAY_PROVIDER,
  LINK_HERE,
  projectRefOf,
  sameProjectRef,
  sameThreadRef,
  threadRefOf,
  type ProjectItem,
  type ThreadItem,
} from "../model.ts";
import { AppRoute, threadRoute } from "../routes.ts";
import * as Environments from "../services/Environments.ts";
import * as OnboardingApi from "../services/OnboardingApi.ts";
import { streamInEnvironment } from "../services/EnvironmentServices.ts";
import * as ServerConfig from "../services/ServerConfig.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as T3Server from "../services/T3Server.ts";
import {
  BackInSession,
  CheckAuth,
  CreateThread,
  ForkThread,
  LaunchCheckoutThread,
  loadRightPanelOpen,
  loadTerminalOpen,
  PersistRightPanel,
  PersistTerminalOpen,
  RunThreadAction,
  SidebarOpenPreference,
  UpdateTheme,
} from "./app/appCommands.ts";
import { AppMessage, AppModel, AppProps, type AppRequest, PageAsk } from "./app/appSchema.ts";
import { ThreadAsk } from "./thread/messages.ts";
import { PanelAsk } from "./panel/panelRequest.ts";
import {
  activeThreadOf,
  homeRoute,
  isActive,
  KEPT_THREAD_VIEWS,
  linkedRedirect,
  primaryEnvironmentOf,
  rightPanelKey,
  threadContextOf,
} from "./app/appState.ts";
import { redirectOf, unlistedThreadStates, windowTitle } from "./app/appRouting.ts";
import { NO_FOCUS_CONTEXT, WorkspaceFocus } from "./app/workspaceFocus.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS, setActiveKeybindings } from "../lib/keybindings.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import { AsyncResult } from "effect/reactivity";
import { shortcutOf } from "./app/appShortcuts.ts";

import * as Option from "effect/Option";
import { type AppState, groupedShells, shellArgs, stateOf } from "./app/appShells.ts";
import { LiveShells } from "../queries/LiveShells.ts";
import { AppView } from "./app/AppView.ts";
import { parseThreadToastId, threadToastIcon } from "./app/ThreadNotifications.ts";

import { RunAccessAction } from "./settings/AgentsCommands.ts";
import { OpenLocalWorkspace, PasteAsText } from "./app/desktopCommands.ts";
import { desktopMenuMessage, desktopThemeOf, systemUiLanguageChanges } from "./app/desktopShell.ts";
import * as DesktopShell from "../services/desktop/DesktopShell.ts";

// The prefix of ConnectDeviceNotices' toast ids; that module stays its own chunk.
const CONNECT_DEVICE_TOAST_PREFIX = "t3-connect-device:";
import { Toast } from "../ui/index.ts";
import { Confirmations } from "../ui/Confirmations.ts";
import { applyCoreAppearance } from "../domain/settings/CoreAppearance.ts";
import { resolveCoreTheme, STANDARD_THEME_ID } from "../domain/settings/CoreThemes.ts";

export { preloadPages } from "./app/AppView.ts";
export { AppMessage, AppModel, AppProps };

/**
 * apps/web's ThreadVisitWatermark: the open thread's visit tracker runs while the thread is
 * the route, and records only while the page is visible and focused.
 */
const visitTracker = (model: AppState) => {
  const active = model.authState === "authenticated" ? activeThreadOf(model) : null;
  if (active === null) return false;
  return Subscription.make("thread-visit", [active.environmentId, active.threadId], () =>
    Stream.unwrap(Effect.map(T3Server.T3Server, (server) => server.trackThreadVisit(active))),
  );
};

// The page's own name (index.html), which every window title ends with.
const APP_NAME = typeof document === "undefined" ? "T3 Code" : document.title;

/** apps/web's document title: the open thread and its project, or the app alone. */
const documentTitle = (model: AppState) => {
  const active = activeThreadOf(model);
  const context = active === null ? null : threadContextOf(model, active);
  return windowTitle({
    appName: APP_NAME,
    projectTitle: context?.project?.title ?? null,
    threadTitle: context?.title ?? null,
  });
};

/** The open thread's own load, while the shells do not list it. */
const unlistedThread = (model: AppState) => {
  if (model.authState !== "authenticated" || model.connectionStatus !== "live") return false;
  const active = activeThreadOf(model);
  if (active === null || threadContextOf(model, active).item !== null) return false;
  return Subscription.make("unlisted-thread", [active.environmentId, active.threadId], () =>
    unlistedThreadStates(active).pipe(
      Stream.map((thread) => AppMessage.ReceivedUnlistedThread({ thread })),
    ),
  );
};

class MoveWorkspaceFocus extends Command.Service<MoveWorkspaceFocus>()("t3/MoveWorkspaceFocus", {
  args: { backward: Schema.Boolean },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const focus = yield* WorkspaceFocus;
      return ({ backward }) => focus.move(backward ? -1 : 1).pipe(Effect.as(Component.noop));
    }),
  );
}

/** apps/web FirstRunGate: an empty workspace whose onboarding never finished opens Welcome. */
class OpenWelcomeOnFirstRun extends Command.Service<OpenWelcomeOnFirstRun>()(
  "t3/OpenWelcomeOnFirstRun",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const onboarding = yield* OnboardingApi.OnboardingApi;
      const router = yield* Router.Router;
      return () =>
        Effect.gen(function* () {
          // Only when nothing else moved the window off Home meanwhile.
          if (!(yield* onboarding.onboardingCompleted) && router.location().route._tag === "Home") {
            yield* router.replace(AppRoute.Welcome());
          }
          return Component.noop;
        });
    }),
  );
}

/** The open thread's terminal drawer, opened, closed or toggled. */
const terminalToggle = (model: AppModel, open?: boolean) => {
  const key = rightPanelKey(model);
  return key === null ? null : { key, open: open ?? model.terminalOpenByThread[key] !== true };
};

function mostRecentProject(shell: {
  readonly projects: ReadonlyArray<ProjectItem>;
  readonly threads: ReadonlyArray<ThreadItem>;
}): ProjectItem | null {
  const latestByProject = new Map<string, number>();
  for (const thread of shell.threads) {
    const key = `${thread.environmentId}\0${thread.projectId}`;
    const at = getThreadSortTimestamp(
      {
        createdAt: thread.createdAt ?? thread.updatedAt,
        updatedAt: thread.updatedAt,
        latestUserMessageAt: thread.latestUserMessageAt ?? null,
        ...(thread.latestUserAuthoredMessageAt === undefined
          ? {}
          : { latestUserAuthoredMessageAt: thread.latestUserAuthoredMessageAt }),
      },
      "updated_at",
    );
    latestByProject.set(key, Math.max(latestByProject.get(key) ?? Number.NEGATIVE_INFINITY, at));
  }
  const at = (project: ProjectItem) =>
    latestByProject.get(`${project.environmentId}\0${project.id}`) ?? Number.NEGATIVE_INFINITY;
  return (
    shell.projects
      .filter((project) => project.archived !== true)
      .toSorted(
        (left, right) => at(right) - at(left) || left.title.localeCompare(right.title),
      )[0] ?? null
  );
}

/** The fields that hand the page or a thread's view `pageAsk`; the target answers `HandledRequest`. */
const ask = (model: AppModel, pageAsk: PageAsk) => {
  const seq = model.requestSeq + 1;
  return { requestSeq: seq, request: { seq, ask: pageAsk } };
};

/** The find shortcut's ask: the list page's search, or the shown thread's find bar. */
const findAsk = (model: AppModel): PageAsk | null => {
  const route = model.route;
  if (route._tag === "PullRequests" || route._tag === "Issues") {
    return PageAsk.FindInList({ page: route._tag });
  }
  const threadKey = rightPanelKey(model);
  return threadKey === null ? null : PageAsk.Thread({ threadKey, ask: ThreadAsk.Find() });
};

/** Whether `route` leaves the page an unhandled page ask was for. */
const pageAskLeft = (request: AppRequest | null, route: AppRoute) => {
  if (request === null) return false;
  switch (request.ask._tag) {
    case "Thread":
      return false;
    case "FindInList":
      return route._tag !== request.ask.page;
    case "JumpToSetting":
      return route._tag !== "Settings" && route._tag !== "SettingsSection";
  }
};

/** The app without its domain services, for whole-app tests that provide fakes. */
export const AppNoDeps = Html.component({
  name: "App",
  props: AppProps,
  model: AppModel,
  message: AppMessage,
  // An ask belongs to the moment it was made; Back must not repeat it.
  restore: (model) => ({ ...model, request: null }),
  reads: { sidebarOpenPreference: SidebarOpenPreference },
  queries: {
    // Pushed shells stay out of history: about 600 kB on real data.
    shells: {
      queryMany: LiveShells,
      args: ({ model }) => shellArgs(model),
      restore: false,
      onChange: () => AppMessage.ReceivedShells(),
    },
    // The primary server's config: its keymap, with the user's overrides.
    clientSettings: { query: LiveClientSettings, args: () => ({}), restore: false },
    config: {
      query: LiveServerConfig,
      args: ({ model }) =>
        Option.match(primaryEnvironmentOf(model), {
          onNone: () => undefined,
          onSome: (environmentId) => ({ environmentId }),
        }),
      restore: false,
    },
  },
})
  .make({
    init: ($) => {
      const stored = SettingsCoreApi.readResolvedTheme();
      const step = $.set({
        route: $.props.route,
        // main.ts loads the saved language before mounting, so the first paint is already in it.
        locale: currentLocale(),
        authState: "checking",
        authReason: "",
        environments: [],
        environmentModels: {},
        usageEnvironmentIds: null,
        settingsEnvironmentId: null,
        // A primary-alias `/threads/:id` route is remembered once the primary is known.
        lastActiveThread: $.props.route._tag === "EnvironmentThread" ? $.props.route.params : null,
        keptThreadViews: $.props.route._tag === "EnvironmentThread" ? [$.props.route.params] : [],
        modelOptions: [],
        serverSummary: null,
        theme: stored.appearance,
        palette: stored.paletteId,
        overlayOpen: false,
        narrow: null,
        rightPanelOpenByThread: loadRightPanelOpen(),
        terminalOpenByThread: loadTerminalOpen(),
        unlistedThread: null,
        commandPaletteOpen: false,
        paletteOpened: false,
        commandPaletteMode: "command",
        commandPaletteWorkspaceFolder: null,
        threadWorkspaceDialog: null,
        commandPaletteQuery: null,
        request: null,
        requestSeq: 0,
        error: null,
        focus: NO_FOCUS_CONTEXT,
      }).run(CheckAuth.make({}));
      // A route that only forwards does so on load too, not only on navigation.
      const redirect = redirectOf($.props.route);
      return redirect === null
        ? step
        : step.run(Router.replace(AppRoute, redirect).pipe(Command.asNoop));
    },
    update: {
      ChangedRoute: ($, { route }) => {
        const redirect = redirectOf(route);
        if (redirect !== null) {
          return $.run(Router.replace(AppRoute, redirect).pipe(Command.asNoop));
        }
        // A thread link names "here" for the environment of the message it was written in.
        if (
          route._tag === "LinkedThread" &&
          (route.params.viaEnvironmentId === LINK_HERE ||
            route.params.linkedEnvironmentId === LINK_HERE)
        ) {
          const here =
            activeThreadOf($.model)?.environmentId ??
            Option.getOrNull(primaryEnvironmentOf($.model));
          if (here === null) return $.evolve({ route });
          const resolved = AppRoute.LinkedThread({
            params: {
              viaEnvironmentId:
                route.params.viaEnvironmentId === LINK_HERE ? here : route.params.viaEnvironmentId,
              linkedEnvironmentId:
                route.params.linkedEnvironmentId === LINK_HERE
                  ? here
                  : route.params.linkedEnvironmentId,
              linkedThreadId: route.params.linkedThreadId,
            },
          });
          return $.run(Router.replace(AppRoute, resolved).pipe(Command.asNoop));
        }
        const direct = linkedRedirect($.model, route);
        if (direct !== null) {
          return $.evolve({ route }).run(Router.replace(AppRoute, direct).pipe(Command.asNoop));
        }
        const active = activeThreadOf($.model, route);
        const workspaceDialog = $.model.threadWorkspaceDialog;
        const step = $.evolve({
          route,
          // The move dialog belongs to its thread; leaving that thread's route drops it.
          ...(workspaceDialog !== null &&
          (active === null || !sameThreadRef(active, workspaceDialog.thread))
            ? { threadWorkspaceDialog: null }
            : {}),
          ...(active !== null
            ? {
                lastActiveThread: active,
                keptThreadViews: [
                  active,
                  ...$.model.keptThreadViews.filter((kept) => !sameThreadRef(kept, active)),
                ].slice(0, KEPT_THREAD_VIEWS),
              }
            : {}),
          // A page's ask that its page never took is dropped once that page is left.
          ...(pageAskLeft($.model.request, route) ? { request: null } : {}),
        });
        return step;
      },
      ChangedLocale: ($, { locale }) => $.evolve({ locale }),
      CheckedAuth: ($, { authenticated, reason }) => {
        const step = $.evolve({
          authState: authenticated ? "authenticated" : "needs-pairing",
          authReason: reason,
        });
        // apps/web sends an unpaired visit to /pair; a guest or agent page keeps its own URL.
        const tag = $.model.route._tag;
        return authenticated ||
          tag === "Pair" ||
          tag === "Guest" ||
          tag === "ConnectAgent" ||
          tag === "ConnectCli" ||
          tag === "ApproveAgent"
          ? step
          : step.run(Router.replace(AppRoute, AppRoute.Pair()).pipe(Command.asNoop));
      },
      PairedPairingScreen: ($) =>
        $.evolve({ authState: "authenticated", authReason: "" }).run(
          Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop),
        ),
      ChangedEnvironments: ($, { environments }) => {
        // The primary-alias route names its thread once the primary is known.
        const aliased =
          $.model.lastActiveThread === null
            ? activeThreadOf({ environments, route: $.model.route })
            : null;
        const step = $.evolve({
          environments,
          ...(aliased === null
            ? {}
            : {
                lastActiveThread: aliased,
                keptThreadViews: (kept) =>
                  kept.some((ref) => sameThreadRef(ref, aliased)) ? kept : [aliased, ...kept],
              }),
        });
        // A linked thread opens directly once this client reaches its environment itself.
        const direct = linkedRedirect({ ...$.model, environments }, $.model.route);
        return direct === null
          ? step
          : step.run(Router.replace(AppRoute, direct).pipe(Command.asNoop));
      },
      ReceivedEnvironmentModels: ($, { environmentId, models }) =>
        $.evolve({ environmentModels: (all) => ({ ...all, [environmentId]: models }) }),
      ReceivedShells: ($) => {
        const state = stateOf($.model, $.queries);
        const currentRoute = $.model.route;
        // apps/web's index starts a draft in the project with the latest thread activity.
        const landing =
          currentRoute._tag === "Home" || currentRoute._tag === "Pair"
            ? mostRecentProject(state)
            : null;
        const step = $.model.error === null ? $ : $.evolve({ error: null });
        if (
          landing === null &&
          currentRoute._tag === "Home" &&
          state.connectionStatus === "live" &&
          state.projects.length === 0 &&
          state.threads.length <= 1
        ) {
          return step.run(OpenWelcomeOnFirstRun.make({}));
        }
        return landing === null
          ? step
          : step.run(
              Router.replace(
                AppRoute,
                AppRoute.NewThread({
                  search: { env: landing.environmentId, project: landing.id },
                }),
              ).pipe(Command.asNoop),
            );
      },
      ReceivedConfig: ($, { models, summary }) =>
        $.evolve({ modelOptions: models, serverSummary: summary }),
      ReceivedUnlistedThread: ($, { thread }) => {
        const step = $.evolve({ unlistedThread: thread });
        const active = activeThreadOf($.model);
        if (
          thread.status !== "missing" ||
          active === null ||
          active.environmentId !== thread.environmentId ||
          active.threadId !== thread.threadId
        )
          return step;
        // apps/web sends a confirmed-missing thread home, where a draft opens in the project
        // with the latest activity.
        const landing = mostRecentProject(stateOf($.model, $.queries));
        return step.run(
          Router.replace(
            AppRoute,
            landing === null
              ? AppRoute.Home()
              : AppRoute.NewThread({ search: { env: landing.environmentId, project: landing.id } }),
          ).pipe(Command.asNoop),
        );
      },
      SelectedThread: ($, { thread }) =>
        $.evolve({
          error: null,
          lastActiveThread: thread,
          ...($.model.narrow === true ? { overlayOpen: false } : {}),
        }).run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop)),
      // A slow fork must not pull the user out of the chat they opened meanwhile.
      CreatedFork: ($, { source, thread }) => {
        const active = activeThreadOf($.model);
        return active === null || !sameThreadRef(active, source)
          ? $.model
          : $.evolve({
              error: null,
              lastActiveThread: thread,
              ...($.model.narrow === true ? { overlayOpen: false } : {}),
            }).run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop));
      },
      RequestedCreateThread: ($, { project: group }) => {
        // In a group spanning machines, a new thread starts on the open thread's machine when
        // the group has a member there, as apps/web's folder button does.
        const activeEnvironment = activeThreadOf($.model)?.environmentId ?? null;
        const state = stateOf($.model, $.queries);
        const row = groupedShells(
          state.shells,
          stateOf($.model, $.queries).projectGrouping,
          Option.getOrNull(primaryEnvironmentOf($.model)),
        ).groups.projects.find((candidate) => sameProjectRef(projectRefOf(candidate), group));
        const project =
          (row === undefined ? [group] : projectGroupMembers(row)).find(
            (ref) => ref.environmentId === activeEnvironment,
          ) ?? group;
        // apps/web opens a local draft; the server thread starts with the first send.
        return $.evolve({ error: null, commandPaletteOpen: false }).run(
          Router.push(
            AppRoute,
            AppRoute.NewThread({
              search: { env: project.environmentId, project: project.projectId },
            }),
          ).pipe(Command.asNoop),
        );
      },
      RequestedLaunchThread: (
        $,
        { project, provider, model, interactionMode, runtimeMode, prompt },
      ) =>
        $.evolve({ error: null }).run(
          CreateThread.make({
            environmentId: project.environmentId,
            projectId: project.projectId,
            title:
              prompt.length > 0
                ? prompt.slice(0, 48)
                : messagesFor($.model.locale)(msg("New thread")),
            provider,
            model,
            ...(interactionMode ? { interactionMode } : {}),
            ...(runtimeMode ? { runtimeMode } : {}),
            ...(prompt.length > 0 ? { initialPrompt: prompt } : {}),
          }),
        ),
      RequestedSettleThread: ($, { thread, nextThread }) => {
        const isCurrent = isActive($.model, thread);
        const next = stateOf($.model, $.queries).threads.find(
          (t) => !sameThreadRef(threadRefOf(t), thread) && t.settled !== true && !t.snoozedUntil,
        );
        const nextActive =
          nextThread === undefined ? (next === undefined ? null : threadRefOf(next)) : nextThread;
        const step = $.run(RunThreadAction.make({ thread, action: "settle" }));
        if (!isCurrent) return step;
        return nextActive
          ? step.run(Router.push(AppRoute, threadRoute(nextActive)).pipe(Command.asNoop))
          : step.run(Router.push(AppRoute, AppRoute.Home()).pipe(Command.asNoop));
      },
      RequestedUnsettleThread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "unsettle" })),
      RequestedArchiveThread: ($, { thread }) => {
        const step = $.run(RunThreadAction.make({ thread, action: "archive" }));
        return isActive($.model, thread)
          ? step.run(Router.push(AppRoute, AppRoute.Home()).pipe(Command.asNoop))
          : step;
      },
      RequestedUnarchiveThread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "unarchive" })),
      RequestedSnoozeThread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "snooze" })),
      RequestedUnsnoozeThread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "unsnooze" })),
      RequestedMarkThreadUnread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "markUnread" })),
      RequestedDeleteThread: ($, { thread }) => {
        const step = $.run(RunThreadAction.make({ thread, action: "delete" }));
        return isActive($.model, thread)
          ? step.run(Router.push(AppRoute, AppRoute.Home()).pipe(Command.asNoop))
          : step;
      },
      RequestedForkThread: ($, { thread }) => $.run(ForkThread.make({ thread })),
      RequestedTogglePinThread: ($, { thread, pinned }) =>
        $.run(RunThreadAction.make({ thread, action: pinned ? "pin" : "unpin" })),
      RequestedThreadWorkspace: ($, { thread, mode }) =>
        mode === "directory" || mode === "project-directory"
          ? $.evolve({
              commandPaletteOpen: true,
              paletteOpened: true,
              commandPaletteMode: "workspace-folder",
              commandPaletteWorkspaceFolder: { thread, mode },
              commandPaletteQuery: null,
            })
          : $.evolve({ threadWorkspaceDialog: { thread, mode } }),
      ClosedThreadWorkspaceDialog: ($) => $.evolve({ threadWorkspaceDialog: null }),
      RequestedToggleTheme: ($) =>
        $.run(UpdateTheme.make({ appearanceMode: $.model.theme === "dark" ? "light" : "dark" })),
      SelectedTheme: ($, { theme }) => $.run(UpdateTheme.make({ appearanceMode: theme })),
      ResolvedTheme: ($, { appearance, palette }) => $.evolve({ theme: appearance, palette }),
      SelectedPalette: ($, { palette }) =>
        $.run(
          UpdateTheme.make({ preference: palette === "default" ? STANDARD_THEME_ID : palette }),
        ),
      RequestedToggleSidebar: ($) => {
        // The phone overlay's open state is not the saved desktop preference.
        // The phone overlay's open state is not the saved desktop preference.
        return $.model.narrow === true
          ? $.evolve({ overlayOpen: !$.model.overlayOpen })
          : $.run(SidebarOpenPreference.set(!$.reads.sidebarOpenPreference));
      },
      RequestedToggleDiffPanel: ($) => {
        const key = rightPanelKey($.model);
        if (key === null) return $;
        const open = $.model.rightPanelOpenByThread[key] !== true;
        return $.evolve({
          rightPanelOpenByThread: (byThread) => ({ ...byThread, [key]: open }),
        }).run(PersistRightPanel.make({ threadKey: key, open }));
      },
      RequestedToggleTerminal: ($) => {
        const toggle = terminalToggle($.model);
        return toggle === null
          ? $
          : $.evolve({
              terminalOpenByThread: (byThread) => ({ ...byThread, [toggle.key]: toggle.open }),
            }).run(PersistTerminalOpen.make({ threadKey: toggle.key, open: toggle.open }));
      },
      RequestedOpenTerminal: ($) => {
        const toggle = terminalToggle($.model, true);
        return toggle === null
          ? $
          : $.evolve({
              terminalOpenByThread: (byThread) => ({ ...byThread, [toggle.key]: toggle.open }),
            }).run(PersistTerminalOpen.make({ threadKey: toggle.key, open: toggle.open }));
      },
      RequestedOpenCommandPalette: ($) =>
        $.evolve({
          commandPaletteOpen: true,
          paletteOpened: true,
          commandPaletteMode: "command",
          commandPaletteQuery: null,
        }),
      PressedWorkspaceFocusKey: ($, { backward }) => $.run(MoveWorkspaceFocus.make({ backward })),
      ChangedFocus: ($, { focus }) => $.evolve({ focus }),
      // Below md the sidebar overlays the page, so it starts closed there.
      ChangedViewport: ($, { narrow }) => $.evolve({ narrow }),
      // NewThreadView cannot take a branch yet, so the draft opens on the project's default.
      RequestedNewThreadOnBranch: ($, { project }) =>
        $.evolve({ error: null, commandPaletteOpen: false }).run(
          Router.push(
            AppRoute,
            AppRoute.NewThread({
              search:
                project === null ? {} : { env: project.environmentId, project: project.projectId },
            }),
          ).pipe(Command.asNoop),
        ),
      RequestedAddProject: ($) =>
        $.evolve({
          commandPaletteOpen: true,
          paletteOpened: true,
          commandPaletteMode: "add-project",
          commandPaletteQuery: null,
        }),
      RequestedShowLinkedItems: ($, { thread }) => {
        const key = scopedThreadKey(thread);
        return $.evolve({
          commandPaletteOpen: false,
          lastActiveThread: thread,
          rightPanelOpenByThread: (byThread) => ({ ...byThread, [key]: true }),
          ...ask(
            $.model,
            PageAsk.Thread({
              threadKey: key,
              ask: ThreadAsk.Panel({ ask: PanelAsk.OpenSurface({ kind: "pullRequests" }) }),
            }),
          ),
        }).run(
          PersistRightPanel.make({ threadKey: key, open: true }),
          Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop),
        );
      },
      RequestedCloseCommandPalette: ($) =>
        $.evolve({
          commandPaletteOpen: false,
          commandPaletteMode: "command",
          commandPaletteWorkspaceFolder: null,
          commandPaletteQuery: null,
        }),
      RequestedOpenCommandPaletteWithQuery: ($, { query, linkedThreads }) =>
        $.evolve({
          commandPaletteOpen: true,
          paletteOpened: true,
          commandPaletteMode: "command",
          commandPaletteQuery: { query, ...(linkedThreads ? { linkedThreads } : {}) },
        }),
      RequestedWorkflowsSearch: ($, { search, history }) =>
        $.model.route._tag === "Workflows"
          ? $.run(
              Router.patchSearch(
                AppRoute,
                $.model.route,
                {
                  run: search.run,
                  pane: search.pane,
                  tab: search.tab,
                  definitions: search.definitions,
                  file: search.file,
                },
                { history },
              ).pipe(Command.asNoop),
            )
          : $,
      RequestedRoute: ($, { route }) => $.run(Router.push(AppRoute, route).pipe(Command.asNoop)),
      RequestedSettingsEnvironment: ($, { environmentId }) =>
        $.evolve({ settingsEnvironmentId: environmentId }),
      RequestedUsageEnvironments: ($, { environmentIds }) =>
        $.evolve({ usageEnvironmentIds: environmentIds }),
      RequestedWorkflowsEnvironment: ($, { environmentId }) =>
        $.model.route._tag === "Workflows"
          ? $.run(
              Router.patchSearch(
                AppRoute,
                $.model.route,
                {
                  env: environmentId,
                  run: undefined,
                  pane: undefined,
                  tab: undefined,
                  definitions: undefined,
                  file: undefined,
                },
                { history: "push" },
              ).pipe(Command.asNoop),
            )
          : $,
      RequestedCheckoutThread: ($, { project: ref, branch, worktreePath, prompt }) => {
        const project = stateOf($.model, $.queries).projects.find((p) =>
          sameProjectRef(projectRefOf(p), ref),
        );
        const fallback = $.model.modelOptions[0];
        return $.run(
          LaunchCheckoutThread.make({
            project: ref,
            provider: project?.defaultProvider ?? fallback?.provider ?? DEV_REPLAY_PROVIDER,
            model: project?.defaultModel ?? fallback?.model ?? "showcase",
            branch,
            worktreePath,
            prompt,
          }),
        );
      },
      RequestedFindInThread: ($) => {
        const find = findAsk($.model);
        return find === null ? $ : $.evolve(ask($.model, find));
      },
      RequestedOpenFile: ($, { path, line }) => {
        const threadKey = rightPanelKey($.model);
        return $.evolve({
          commandPaletteOpen: false,
          ...(threadKey === null
            ? {}
            : ask(
                $.model,
                PageAsk.Thread({
                  threadKey,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.OpenFile({ path, line }) }),
                }),
              )),
        });
      },
      PressedShortcut: ($, { command }) => {
        switch (command) {
          case "sidebar.toggle": {
            // The phone overlay's open state is not the saved desktop preference.
            return $.model.narrow === true
              ? $.evolve({ overlayOpen: !$.model.overlayOpen })
              : $.run(SidebarOpenPreference.set(!$.reads.sidebarOpenPreference));
          }
          case "commandPalette.toggle":
            return $.evolve({
              commandPaletteOpen: (open) => !open,
              paletteOpened: true,
              commandPaletteMode: "command",
              commandPaletteQuery: null,
            });
          case "filePicker.toggle":
            return $.evolve({
              commandPaletteOpen: true,
              paletteOpened: true,
              commandPaletteMode: "files",
            });
          case "projectSearch.toggle":
            return $.evolve({
              commandPaletteOpen: true,
              paletteOpened: true,
              commandPaletteMode: "contents",
            });
          case "terminal.toggle": {
            const toggle = terminalToggle($.model);
            return toggle === null
              ? $
              : $.evolve({
                  terminalOpenByThread: (byThread) => ({ ...byThread, [toggle.key]: toggle.open }),
                }).run(PersistTerminalOpen.make({ threadKey: toggle.key, open: toggle.open }));
          }
          case "diff.toggle": {
            const key = rightPanelKey($.model);
            if (key === null) return $;
            const open = $.model.rightPanelOpenByThread[key] !== true;
            return $.evolve({
              rightPanelOpenByThread: (byThread) => ({ ...byThread, [key]: open }),
            }).run(PersistRightPanel.make({ threadKey: key, open }));
          }
          case "rightPanel.toggle": {
            const key = rightPanelKey($.model);
            if (key === null) return $;
            const open = $.model.rightPanelOpenByThread[key] !== true;
            return $.evolve({
              rightPanelOpenByThread: (byThread) => ({ ...byThread, [key]: open }),
            }).run(PersistRightPanel.make({ threadKey: key, open }));
          }
          case "preview.toggle": {
            const key = rightPanelKey($.model);
            if (key === null) return $;
            const show = $.model.rightPanelOpenByThread[key] !== true;
            return $.evolve({
              rightPanelOpenByThread: (byThread) => ({ ...byThread, [key]: true }),
              ...ask(
                $.model,
                PageAsk.Thread({
                  threadKey: key,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.TogglePreview({ show }) }),
                }),
              ),
            }).run(PersistRightPanel.make({ threadKey: key, open: true }));
          }
          case "view.reopenClosed": {
            const key = rightPanelKey($.model);
            if (key === null) return $;
            return $.evolve({
              rightPanelOpenByThread: (byThread) => ({ ...byThread, [key]: true }),
              ...ask(
                $.model,
                PageAsk.Thread({
                  threadKey: key,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.ReopenClosed() }),
                }),
              ),
            }).run(PersistRightPanel.make({ threadKey: key, open: true }));
          }
          case "chat.find": {
            const find = findAsk($.model);
            return find === null ? $ : $.evolve(ask($.model, find));
          }
          case "chat.new": {
            // apps/web's shouldCreateNewThreadInCurrentProject, over the sidebar's project groups:
            // one open group, or none at all, needs no picker.
            const groups = groupedShells(
              stateOf($.model, $.queries).shells,
              stateOf($.model, $.queries).projectGrouping,
              Option.getOrNull(primaryEnvironmentOf($.model)),
            ).groups.projects;
            const open = groups.filter((project) => project.archived !== true).length;
            if (open === 1 || groups.length === 0) {
              return $.run(Router.push(AppRoute, AppRoute.NewThread()).pipe(Command.asNoop));
            }
            return $.evolve({
              commandPaletteOpen: true,
              paletteOpened: true,
              commandPaletteMode: "new-thread",
              commandPaletteQuery: null,
            });
          }
          case "chat.newLocal":
            return $.run(Router.push(AppRoute, AppRoute.NewThread()).pipe(Command.asNoop));
          case "usage.open":
            return $.run(Router.push(AppRoute, AppRoute.Usage()).pipe(Command.asNoop));
          case "theme.select":
            return $.evolve({ commandPaletteOpen: true, paletteOpened: true });
          case "appearance.cycle":
            return $.run(
              UpdateTheme.make({ appearanceMode: $.model.theme === "dark" ? "light" : "dark" }),
            );
          case "themeEditor.toggle":
            return $.evolve({
              ...ask($.model, PageAsk.JumpToSetting({ targetId: "theme-editor" })),
            }).run(
              Router.push(
                AppRoute,
                AppRoute.SettingsSection({ params: { section: "appearance" } }),
              ).pipe(Command.asNoop),
            );
          case "navigation.back":
            return $.run(Router.Back.make({}).pipe(Command.asNoop));
          case "navigation.forward":
            return $.run(Router.Forward.make({}).pipe(Command.asNoop));
          default:
            return $;
        }
      },
      // The device's toast closes once the access list drops the request.
      PressedConnectDeviceDecision: ($, { decision, linkId }) =>
        $.run(
          RunAccessAction.make({
            action: decision === "approve" ? "approveConnectDevice" : "revokePairingLink",
            id: linkId,
          }).pipe(Command.asNoop),
        ),
      ReceivedMenuAction: ($, { action }) => {
        if (action === "paste-as-text") return $.run(PasteAsText.make({}));
        // The app menu's Settings leaves an open settings page on its section.
        if (action === "open-settings") {
          const tag = $.model.route._tag;
          return tag === "Settings" || tag === "SettingsSection"
            ? $
            : $.run(
                Router.push(
                  AppRoute,
                  AppRoute.SettingsSection({ params: { section: "general" } }),
                ).pipe(Command.asNoop),
              );
        }
        return $;
      },
      ReceivedWebLink: ($, { url }) => {
        // A prompt link opens its page here; other links need the in-app browser.
        const appPath = promptLinkAppPath(url);
        const route = appPath === null ? null : Option.getOrNull(AppRoute.parse(appPath));
        if (route !== null) return $.run(Router.push(AppRoute, route).pipe(Command.asNoop));
        return $.evolve({
          error: `${messagesFor($.model.locale)(msg("Could not open the link"))}: ${url}`,
        });
      },
      ReceivedAppActivation: ($, { request }) => {
        const primary = Option.getOrNull(primaryEnvironmentOf($.model));
        if (primary === null) return $;
        const existing =
          findProjectByPath(
            stateOf($.model, $.queries).projects.filter(
              (project) => project.environmentId === primary,
            ),
            request.workspaceRoot,
          ) ?? null;
        return $.run(
          OpenLocalWorkspace.make({
            request,
            environmentId: primary,
            existing:
              existing === null
                ? null
                : { projectId: existing.id, archived: existing.archived === true },
          }),
        );
      },
      RequestedOpenSettings: ($) =>
        $.run(
          Router.push(AppRoute, AppRoute.SettingsSection({ params: { section: "general" } })).pipe(
            Command.asNoop,
          ),
        ),
      RequestedSettingsSection: ($, { section, targetId }) =>
        $.evolve({
          ...(targetId === undefined ? {} : ask($.model, PageAsk.JumpToSetting({ targetId }))),
        }).run(
          Router.push(AppRoute, AppRoute.SettingsSection({ params: { section } })).pipe(
            Command.asNoop,
          ),
        ),
      RequestedNavigateWorkspace: ($, { target }) => {
        if (target === "new") {
          return $.evolve({
            commandPaletteOpen: true,
            paletteOpened: true,
            commandPaletteMode: "new-thread",
            commandPaletteQuery: null,
          });
        }
        const route =
          target === "pull-requests"
            ? AppRoute.PullRequests()
            : target === "issues"
              ? AppRoute.Issues()
              : target === "workflows"
                ? AppRoute.Workflows()
                : AppRoute.Usage();
        return $.run(Router.push(AppRoute, route).pipe(Command.asNoop));
      },
      PressedEscapeOnPullRequests: ($) => $.run(BackInSession.make({})),
      HandledRequest: ($, { seq }) =>
        $.model.request?.seq === seq ? $.evolve({ request: null }) : $,
      RequestedGoHome: ($) =>
        $.run(Router.push(AppRoute, homeRoute(stateOf($.model, $.queries))).pipe(Command.asNoop)),
      SucceededCreateThread: ($, { thread }) =>
        $.run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop)),
      FailedCommand: ($, { message }) => $.evolve({ error: message }),
    },
    subscriptions: ({ model: plain, queries }) => {
      const model = stateOf(plain, queries);
      const keybindings = AsyncResult.isSuccess(queries.config)
        ? queries.config.value.keybindings
        : DEFAULT_RESOLVED_KEYBINDINGS;
      return [
        Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
        Subscription.make(
          "environments",
          Stream.unwrap(
            Effect.map(Effect.service(Environments.Environments), (environments) =>
              environments.entries.pipe(
                Stream.map((entries) =>
                  AppMessage.ChangedEnvironments({ environments: [...entries] }),
                ),
              ),
            ),
          ),
        ),
        // One config stream per other environment, keyed by its id so adding or removing an
        // environment leaves the others' running.
        ...(model.authState === "authenticated"
          ? model.environments.flatMap((env) =>
              env.primary
                ? []
                : [
                    Subscription.make(
                      `config:${env.environmentId}`,
                      Stream.unwrap(
                        Effect.map(Effect.service(T3Server.T3Server), (server) =>
                          server.configStream.pipe(
                            Stream.map(({ models }) =>
                              AppMessage.ReceivedEnvironmentModels({
                                environmentId: env.environmentId,
                                models: [...models],
                              }),
                            ),
                            Stream.catch(() => Stream.empty),
                          ),
                        ),
                      ).pipe(streamInEnvironment(env.environmentId)),
                    ),
                  ],
            )
          : []),
        // The page's keys: one keydown listener per phase. History runs in the capture phase, before
        // a focused editor can consume its key, as in apps/web.
        HtmlSubscription.onDocument(
          "keydown",
          (press) => shortcutOf(model, keybindings, press, "capture"),
          {
            preventDefault: true,
            capture: true,
          },
        ),
        HtmlSubscription.onDocument(
          "keydown",
          (press) => shortcutOf(model, keybindings, press, "bubble"),
          {
            preventDefault: true,
          },
        ),
        HtmlSubscription.onMediaQuery("(max-width: 767px)", (narrow) =>
          AppMessage.ChangedViewport({ narrow }),
        ),
        Subscription.make(
          "focus-context",
          Stream.unwrap(
            Effect.map(WorkspaceFocus, (focus) =>
              focus.context.pipe(
                Stream.map((context) => AppMessage.ChangedFocus({ focus: context })),
              ),
            ),
          ),
        ),
        // Every shortcut resolves against the primary server's keymap, the user's overrides included.
        Subscription.make(
          "keybindings",
          Stream.unwrap(
            Effect.map(ServerConfig.ServerConfig, (server) =>
              server.config.pipe(
                Stream.map((config) => config.keybindings),
                Stream.changes,
                Stream.flatMap((keybindings) => {
                  setActiveKeybindings(keybindings);
                  return Stream.empty;
                }),
              ),
            ),
          ),
        ),
        visitTracker(model),
        unlistedThread(model),
        Subscription.make(
          "desktop-menu",
          Stream.unwrap(
            Effect.map(DesktopShell.DesktopShell, (shell) =>
              shell.menuActions.pipe(Stream.map(desktopMenuMessage)),
            ),
          ),
        ),
        Subscription.make(
          "desktop-theme",
          Stream.unwrap(
            Effect.gen(function* () {
              const shell = yield* DesktopShell.DesktopShell;
              if (!shell.available) return Stream.empty;
              const api = yield* SettingsCoreApi.SettingsCoreApi;
              return api.themeState.pipe(
                Stream.map(desktopThemeOf),
                Stream.changes,
                Stream.mapEffect(shell.setTheme),
                Stream.drain,
              );
            }),
          ),
        ),
        // The desktop holds links and `t3 <dir>` requests until this client can open them.
        model.authState === "authenticated" &&
          model.connectionStatus === "live" &&
          Subscription.make(
            "desktop-links",
            Stream.unwrap(
              Effect.map(DesktopShell.DesktopShell, (shell) =>
                Stream.merge(
                  shell.webLinks.pipe(Stream.map((url) => AppMessage.ReceivedWebLink({ url }))),
                  shell.activationRequests.pipe(
                    Stream.map((request) => AppMessage.ReceivedAppActivation({ request })),
                  ),
                ),
              ),
            ),
          ),
        // The saved `language` client setting, as apps/web reads it; catalogs load before a switch.
        Subscription.make(
          "ui-language",
          Stream.unwrap(
            Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
              Stream.zipLatest(api.clientSettings, systemUiLanguageChanges).pipe(
                Stream.map(([settings, languages]) =>
                  resolveUiLocale(settings.language, languages),
                ),
                Stream.changes,
                Stream.mapEffect((requested) =>
                  loadLocale(requested).pipe(
                    Effect.map((loaded) =>
                      AppMessage.ChangedLocale({ locale: loaded ? requested : DEFAULT_LOCALE }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        Subscription.make(
          "theme-store",
          Stream.unwrap(
            Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
              Stream.zipLatest(api.themeState, api.systemDark).pipe(
                // The whole theme paints in one step, then the components that take it re-render.
                Stream.mapEffect(([state, systemDark]) => {
                  const resolved = resolveCoreTheme(state, systemDark);
                  const painted = applyT3ThemeColors(
                    resolved.colors,
                    resolved.appearance,
                    resolved.themeId,
                    resolved.syntax,
                    { followsSystem: state.appearanceMode === "system" },
                  );
                  const message = AppMessage.ResolvedTheme({
                    appearance: resolved.appearance,
                    palette: resolved.paletteId,
                  });
                  return painted === undefined
                    ? Effect.succeed(message)
                    : Effect.promise(() => painted).pipe(Effect.as(message));
                }),
              ),
            ),
          ),
        ),
        Subscription.make(
          "core-appearance",
          Stream.unwrap(
            Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
              Stream.zipLatest(api.clientSettings, api.devicePreferences).pipe(
                Stream.mapEffect(([settings, device]) =>
                  Effect.sync(() => applyCoreAppearance(settings, device.typographyAdvanced)),
                ),
                Stream.drain,
              ),
            ),
          ),
        ),
        model.authState === "authenticated" &&
          Subscription.make(
            "config",
            Stream.unwrap(
              Effect.gen(function* () {
                const server = yield* T3Server.T3Server;
                return server.configStream.pipe(
                  Stream.map(({ models, summary }) =>
                    AppMessage.ReceivedConfig({ models: [...models], summary }),
                  ),
                  Stream.catch(() => Stream.empty),
                );
              }),
            ),
          ),
      ];
    },
    head: ({ model, queries }) => [
      Head.title(documentTitle(stateOf(model, queries))),
      HtmlHead.lang(model.locale),
    ],
    view: (h, plain) => {
      const state = stateOf(plain, h.queries);
      const model = {
        ...state,
        // The overlay on a narrow window; wider ones show the saved preference.
        sidebarOpen: plain.narrow === true ? plain.overlayOpen : h.reads.sidebarOpenPreference,
      };
      return I18n(h, {
        key: "i18n",
        props: { locale: model.locale },
        // One element root keeps the view's service requirements a single inferred union.
        view: () =>
          Toast.Provider(h, {
            resolve: messagesFor(model.locale),
            leadingIcon: (toast) => {
              const ref = parseThreadToastId(toast.id);
              return ref === null ? null : threadToastIcon(h, ref.kind);
            },
            action: (toast) => {
              // apps/web's device-approval toasts open Sharing & access to review the device.
              if (toast.id.startsWith(CONNECT_DEVICE_TOAST_PREFIX)) {
                const m = messagesFor(model.locale);
                const review = {
                  label: m(msg({ context: "verb, opens the device in settings" })`Review`),
                  onPress: AppMessage.RequestedSettingsSection({ section: "access" }),
                };
                const linkId = toast.id.slice(CONNECT_DEVICE_TOAST_PREFIX.length);
                // A waiting device offers Review, Deny and Approve; a new device only Review.
                return linkId === "new"
                  ? review
                  : [
                      review,
                      {
                        label: m(msg("Deny")),
                        onPress: AppMessage.PressedConnectDeviceDecision({
                          decision: "deny",
                          linkId,
                        }),
                      },
                      {
                        label: m(msg("Approve")),
                        onPress: AppMessage.PressedConnectDeviceDecision({
                          decision: "approve",
                          linkId,
                        }),
                      },
                    ];
              }
              const ref = parseThreadToastId(toast.id);
              return ref === null
                ? null
                : {
                    label: messagesFor(model.locale)(msg("Open thread")),
                    onPress: AppMessage.SelectedThread({ thread: ref.thread }),
                  };
            },
            children: [h.div.class("contents").children(AppView(h, model))],
          }),
      });
    },
  })
  .pipe(
    Component.provide(CheckAuth.layer),
    Component.provide(OpenWelcomeOnFirstRun.layer),
    Component.provide(MoveWorkspaceFocus.layer.pipe(Layer.provideMerge(WorkspaceFocus.layer))),
    Component.provide(CreateThread.layer),
    Component.provide(RunThreadAction.layer),
    Component.provide(ForkThread.layer),
    Component.provide(UpdateTheme.layer),
    Component.provide(LaunchCheckoutThread.layer),
    Component.provide(BackInSession.layer),
    // App-wide, so leaving the page doesn't cancel a slow list read; nothing fetches until a
    // page asks.
    Component.provide(ListPullRequests.layer),
    Component.provide(ListPullRequestPartitions.layer),
    Component.provide(RestoredPullRequestList.layer),
    Component.provide(ListIssues.layer),
    Component.provide(RunAccessAction.layer),
    Component.provide(PasteAsText.layer),
    Component.provide(OpenLocalWorkspace.layer),
    Component.provide(Router.Back.layer),
    Component.provide(Router.Forward.layer),
    Component.provide(Confirmations.layer),
    Component.provide(
      Layer.mergeAll(LiveShells.layer, LiveServerConfig.layer, LiveClientSettings.layer),
    ),
  );

/** The app with its domain: one live instance of every service, built while the app is mounted. */
export const App = AppNoDeps.pipe(Component.provide(Layers.layer));
