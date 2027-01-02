import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Head from "effect/ui/Head";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import { RAW_AUDIO_HINT_TOAST_ID } from "./composer/voiceRawAudio.ts";
import { VOICE_DESTINATION_DISCONNECTED_TOAST_ID } from "./desktop/speech/dictation.ts";
import { parseQueuedSkillRestartToastId } from "./thread/queuedSkillRestart.ts";
import { projectScriptIdFromCommand } from "./thread/lastInvokedScripts.ts";
import { rememberLastUsedProject, routeProjectOf } from "./newThread/lastUsedProject.ts";
import { pagePanelShortcutId, watchShortcutContext } from "./threadShortcutContext.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlHead from "effect/ui/html/HtmlHead";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { THREAD_STATUS_TEXT } from "@t3tools/client-runtime/state/thread-activity-announcement";
import { findProjectByPath } from "@t3tools/client-runtime/state/projects";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import { readPairingAppLink } from "@t3tools/shared/remote";
import { parseThreadLinkPrompt } from "@t3tools/shared/promptLinksCopy";

import { I18n } from "../i18n/I18n.ts";
import { ThreadTagFilter } from "../lib/ThreadTagFilter.ts";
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
  localeOf,
  messagesFor,
  resolveUiLocale,
} from "../i18n/messages.ts";
import { applyT3ThemeColors } from "../lib/theme.ts";
import { projectGroupMembers, scratchProjectLabel } from "../lib/projectGroups.ts";
import {
  DEV_REPLAY_PROVIDER,
  LINK_HERE,
  projectRefOf,
  sameProjectRef,
  sameThreadRef,
  threadRefOf,
} from "../model.ts";
import { startWithoutProject } from "./sidebar/sidebarNavigation.ts";
import { AppRoute, threadRoute } from "../routes.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import { draftSessionProject } from "./sidebar/draftSessions.ts";
import * as Environments from "../services/Environments.ts";
import * as OnboardingApi from "../services/OnboardingApi.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as T3Server from "../services/T3Server.ts";
import {
  BackInSession,
  CheckAuth,
  CreateThread,
  OpenAskDraft,
  ConfirmUnpinThread,
  DeleteThread,
  ForkThread,
  LaunchCheckoutThread,
  panelStoresNow,
  RightPanelStore,
  RunThreadAction,
  SidebarOpenPreference,
  TerminalStore,
  SetBoringSidebar,
  UpdateTheme,
} from "./app/appCommands.ts";
import { DraftReviewComments } from "./composer/reviewComments.ts";
import { draftComposerKey, parseDraftNotSentToastId } from "./newThread/draftSession.ts";
import { scopedNewThreadProject } from "./sidebar/appsWebSidebar.ts";
import { newThreadRoute } from "./app/newThreadProject.ts";
import { readTabProjectScopeKeys, readUiState } from "../lib/appsWebUiState.ts";
import { AppMessage, AppModel, AppProps, type AppRequest, PageAsk } from "./app/appSchema.ts";
import { rightPanelStoreAtom } from "./panel/rightPanelStore.ts";
import { CloseAppModal } from "./app/appModalReturn.ts";
import { promptLinkSearch } from "./promptLinks/promptLinkSearch.ts";
import { ThreadAsk } from "./thread/messages.ts";
import { parseLinkedPromptReadyToastId } from "./composer/composerState.ts";
import { VoiceOwners } from "./composer/voiceOwners.ts";
import { rightPanelFrontSurface } from "./panel/panelCopy.ts";
import { PanelAsk } from "./panel/panelRequest.ts";
import { OpenExternal } from "./pullRequest/listShared.ts";
import { OpenToastLink, parseOpenLinkToastId } from "./panel/openChangeRequest.ts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  activeThreadOf,
  homeRoute,
  isActive,
  KEPT_THREAD_VIEWS,
  KEPT_THREAD_VIEW_IDLE_MS,
  linkedRedirect,
  type PanelStores,
  homeEnvironmentOf,
  primaryEnvironmentOf,
  openRightPanelKeys,
  paletteOpenInPopout,
  handoffDialogInPopout,
  workspaceDialogInPopout,
  palettePopoutOf,
  rightPanelKey,
  rightPanelMaximizedIn,
  rightPanelOpenIn,
  tagFilterRoute,
  terminalOpenIn,
  threadContextOf,
  withRightPanelMaximized,
  withRightPanelOpen,
  withTerminalOpen,
} from "./app/appState.ts";
import {
  desktopPullRequestRoute,
  OpenWebLinkInBrowser,
  PairFromWebLink,
} from "./app/desktopWebLinks.ts";
import { redirectOf, unlistedThreadStates, windowTitle } from "./app/appRouting.ts";
import { resolveThreadStatus } from "./sidebar/sidebarLogic.ts";
import { DesktopWindow, isElectron } from "../lib/desktop.ts";
import { CloudConfigured } from "../cloud/publicConfig.ts";
import { NO_FOCUS_CONTEXT, WorkspaceFocus } from "./app/workspaceFocus.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS, keybindingsOf } from "../lib/keybindings.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { storedListSearch } from "./pullRequest/pullRequestListPreferences.ts";
import {
  forwardPreviewShortcuts,
  ReopenClosedView,
  reopenDestination,
  restoreKey,
} from "./app/reopenClosedView.ts";
import { storedIssueSearch } from "./issue/issueListPreferences.ts";
import { shortcutOf } from "./app/appShortcuts.ts";

import * as Option from "effect/Option";
import {
  type AppState,
  appSignedIn,
  groupedShells,
  sidebarShells,
  mostRecentProject,
  otherConfigArgs,
  waitsForPrimary,
  shellArgs,
  stateOf,
} from "./app/appShells.ts";
import { LiveShells } from "../queries/LiveShells.ts";
import { expectsPrimaryEnvironment } from "../cloud/hostedApp.ts";
import { bootStageOf, dismissBootShell, labelBootShell } from "../lib/bootShell.ts";
import {
  heldPromptLink,
  heldPromptLinkOf,
  storedPromptLinkOpener,
} from "./promptLinks/hostedPromptLink.ts";
import { AppView } from "./app/AppView.ts";
import { parseThreadToastId, threadToastIcon } from "./app/ThreadNotifications.ts";

import { RunAccessAction } from "./settings/AgentsCommands.ts";
import {
  AccessSettingSaves,
  isAccessSettingRetryToastId,
  RetryAccessSetting,
} from "./settings/accessSettingSaves.ts";
import { OpenLocalWorkspace, PasteAsText } from "./app/desktopCommands.ts";
import { desktopMenuMessage, desktopThemeOf, systemUiLanguageChanges } from "./app/desktopShell.ts";
import * as DesktopShell from "../services/desktop/DesktopShell.ts";

// The prefix of ConnectDeviceNotices' toast ids; that module stays its own chunk.
const CONNECT_DEVICE_TOAST_PREFIX = "t3-connect-device:";
import { Toast } from "../ui/index.ts";
import {
  ChooseStarPromptAction,
  GITHUB_STAR_TOAST_ID,
  starToastActions,
  starToastIcon,
} from "./app/GitHubStarPrompt.ts";
import * as GitHubStarPromptService from "../services/GitHubStarPrompt.ts";
import * as PermissionUpdateNoticesService from "../services/PermissionUpdateNotices.ts";
import {
  CloseKeybindingIssuesToast,
  KEYBINDING_ISSUES_TOAST_ID,
  keybindingIssuesToastActions,
  OpenKeybindingsFile,
} from "./app/KeybindingIssuesToast.ts";
import { KEYBINDING_ISSUES_ANCHOR_ID } from "@t3tools/client-runtime/keybinding-issues";
import {
  ChoosePermissionNoticeAction,
  parsePermissionNoticeToastId,
  permissionNoticeActions,
} from "./app/PermissionUpdateNotices.ts";
import * as PromptsSent from "../services/PromptsSent.ts";
import { CopyReference, issueCopyTarget, pullRequestCopyTarget } from "../lib/copyReference.ts";
import * as ProjectCloneToastsService from "../services/ProjectCloneToasts.ts";
import { LegacyThreadMigration } from "./app/LegacyThreadMigrationToast.ts";
import {
  ChooseProjectCloneAction,
  parseProjectCloneToastId,
  projectCloneToastActions,
} from "./app/ProjectCloneToasts.ts";
import { Toaster, ToasterRelay } from "../ui/Toaster.ts";
import { MoveThreadToMachine } from "./thread/ThreadHandoff.ts";
import { Confirmations } from "../ui/Confirmations.ts";
import { HoverGroup } from "../ui/HoverGroup.ts";
import { RevealDesktopWindow } from "./app/threadPopout.ts";
import { ChooseHostRequestToast, HOST_REQUEST_TOAST_PREFIX } from "./cloud/hostRequestToast.ts";
import { ImageLightbox } from "../ui/ImageLightbox.ts";
import { applyCoreAppearance } from "../domain/settings/CoreAppearance.ts";
import {
  agentOpenedDevices,
  dismissedDevicesIn,
  QueueAgentDevice,
  savedPanelTabIds,
} from "./device/agentOpenedDevices.ts";
import { deviceTabId } from "./device/deviceTarget.ts";
import { resolveCoreTheme, STANDARD_THEME_ID } from "../domain/settings/CoreThemes.ts";
import { APP_NAME } from "../lib/appName.ts";
import { MaskBroadcastText } from "../lib/broadcastMode.ts";

export { AppMessage, AppModel, AppProps };

/**
 * apps/web's ThreadVisitWatermark: the open thread's visit tracker runs while the thread is
 * the route, and records only while the page is visible and focused.
 */
const visitTracker = (model: AppState) => {
  const active = appSignedIn(model.authState) ? activeThreadOf(model) : null;
  if (active === null) return false;
  return Subscription.make("thread-visit", [active.environmentId, active.threadId], () =>
    Stream.unwrap(Effect.map(T3Server.T3Server, (server) => server.trackThreadVisit(active))),
  );
};

/**
 * apps/web's useCloseMobileSidebarOnOpen: shortcuts, menus and agents all open the right panel
 * through its store, so the phone sidebar follows the store, not one handler.
 */
const closeSidebarForPanel = (model: AppState) => {
  const key = model.narrow === true && model.overlayOpen ? rightPanelKey(model) : null;
  if (key === null) return false;
  return Subscription.make("close-sidebar-for-panel", key, () =>
    Stream.unwrap(
      Effect.map(AtomRegistry.AtomRegistry, (registry) =>
        AtomRegistry.toStream(registry, rightPanelStoreAtom).pipe(
          Stream.map((rightPanel) => rightPanelOpenIn({ rightPanel, terminal: {} }, key)),
          Stream.changes,
          // A panel already open when the sidebar opened stays under it.
          Stream.drop(1),
          Stream.filter((open) => open),
          Stream.map(() => AppMessage.OpenedRightPanel()),
        ),
      ),
    ),
  );
};

/** apps/web's resolveWindowTitleThreadStatus: what the open thread is doing, if it needs saying. */
const windowTitleThreadStatus = (
  context: ReturnType<typeof threadContextOf>,
  m: ReturnType<typeof messagesFor>,
): string | null => {
  // A guest waiting doesn't hide that the agent is still working.
  const status =
    context.item !== null
      ? resolveThreadStatus({ ...context.item, pendingGuestMessageCount: 0 })
      : context.unlisted?.status;
  switch (status) {
    case "approval":
      return m(THREAD_STATUS_TEXT.approval);
    case "input":
    case "action":
      return m(THREAD_STATUS_TEXT.input);
    case "preparing":
    case "working":
      return m(THREAD_STATUS_TEXT.working);
    default:
      return null;
  }
};

/** apps/web's document title: the open thread and its project, or the app alone. */
const documentTitle = (model: AppState) => {
  // apps/web: a broadcast shows no thread or project names in the window title.
  if (model.broadcastMode) return APP_NAME;
  const active = activeThreadOf(model);
  const context = active === null ? null : threadContextOf(model, active);
  const project = context?.project ?? null;
  return windowTitle({
    appName: APP_NAME,
    // apps/web: a scratch project the user has not renamed reads as "No project".
    projectTitle:
      project === null
        ? null
        : (scratchProjectLabel(
            project,
            model.scratchRoots.get(project.environmentId),
            messagesFor(model.locale),
          ) ?? project.title),
    threadTitle: context?.title ?? null,
    ...(model.screenReaderWindowTitle && {
      screenReader: {
        threadStatus:
          context === null ? null : windowTitleThreadStatus(context, messagesFor(model.locale)),
      },
    }),
    desktop: isElectron,
  });
};

/**
 * apps/web's subscribeMovedComposerDrafts: a thread that moved to another machine takes its
 * unsent draft along, whether or not it is on screen, unless that machine is switched off.
 */
const movedThreadDrafts = (model: AppState) => {
  const turnedOff = new Set(
    model.environments.flatMap((env) => (env.enabled === false ? [env.environmentId] : [])),
  );
  const moves = model.threads.flatMap((thread) => {
    const handoff = thread.handoff;
    if (handoff?.state !== "departed" || turnedOff.has(handoff.environmentId)) return [];
    return [
      {
        from: threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        to: threadKey({ environmentId: handoff.environmentId, threadId: handoff.threadId }),
      },
    ];
  });
  return (
    moves.length > 0 &&
    Subscription.make("moved-thread-drafts", JSON.stringify(moves), () =>
      Stream.fromEffect(
        Effect.flatMap(ComposerApi.ComposerApi, (api) =>
          Effect.forEach(moves, ({ from, to }) => api.moveDraft(from, to), { discard: true }),
        ),
      ).pipe(Stream.drain),
    )
  );
};

/** The open thread's own load, while the shells do not list it and the tag filter shows it. */
const unlistedThread = (model: AppState) => {
  if (!appSignedIn(model.authState) || model.connectionStatus !== "live") return false;
  const active = activeThreadOf(model);
  if (active === null || threadContextOf(model, active).item !== null) return false;
  if (model.tagFilter?.hidden.has(threadKey(active)) === true) return false;
  return Subscription.make("unlisted-thread", [active.environmentId, active.threadId], () =>
    unlistedThreadStates(active).pipe(
      Stream.map((thread) => AppMessage.ReceivedUnlistedThread({ thread })),
    ),
  );
};

/**
 * apps/web sends a thread route it cannot show home, where a draft opens in the project with
 * the latest activity.
 */
const leaveThreadRoute = (state: AppState) => {
  const landing = mostRecentProject(state);
  return Router.replace(
    AppRoute,
    landing === null
      ? AppRoute.Home()
      : newThreadRoute(state, { environmentId: landing.environmentId, projectId: landing.id }),
  ).pipe(Command.asNoop);
};

/** apps/web ThreadRouteView sends a thread the tag filter hides home. */
const tagHiddenThread = (model: AppState) => {
  const active = activeThreadOf(model);
  if (active === null || tagFilterRoute(model, active) !== "leave") return false;
  return Subscription.make("tag-hidden-thread", [active.environmentId, active.threadId], () =>
    Stream.succeed(AppMessage.ObservedTagHiddenThread({ thread: active })),
  );
};

/** The project groups the sidebar lists, without the machines its environment filter hides. */
const sidebarProjectGroups = (model: AppState, primaryId: EnvironmentId | null) =>
  groupedShells(
    sidebarShells(model.shells, model.excludedEnvironmentIds),
    model.projectGrouping,
    primaryId,
  ).groups.projects;

/**
 * apps/web's New with the sidebar filtered to one project: a new thread there, in the member
 * the thread or draft on screen is in. Null when the filter names no single project.
 */
const scopedNewThreadRoute = (model: AppState) => {
  const primaryId = Option.getOrNull(primaryEnvironmentOf(model));
  const projects = sidebarProjectGroups(model, primaryId);
  const open = projects.filter((project) => project.archived !== true);
  // apps/web: with machines hidden, the one project left open is where New starts.
  const onlyShown =
    model.excludedEnvironmentIds.length > 0 && open.length === 1
      ? open[0]?.layoutKeys?.project
      : undefined;
  if (model.folderSidebar && onlyShown === undefined) return null;
  const active = activeThreadOf(model);
  const item = active === null ? null : threadContextOf(model, active).item;
  const project = scopedNewThreadProject({
    scopeKeys: onlyShown === undefined ? model.projectScopeKeys : [onlyShown],
    projects,
    viewed: routeProjectOf(
      model.route,
      item === null ? null : { environmentId: item.environmentId, projectId: item.projectId },
      primaryId,
    ),
  });
  return project === null
    ? null
    : newThreadRoute(model, { environmentId: project.environmentId, projectId: project.projectId });
};

class LeavePreviewTab extends Command.Service<LeavePreviewTab>()("t3/LeavePreviewTab", {
  args: { tabId: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const focus = yield* WorkspaceFocus;
      return ({ tabId }) => focus.leavePreviewTab(tabId).pipe(Effect.as(Component.noop));
    }),
  );
}

/** The browser tab in front of a thread's right panel, whose desktop page may hold focus. */
const frontPreviewTab = (store: Readonly<Record<string, unknown>>, key: string) => {
  const front = rightPanelFrontSurface(store, key);
  return front?.kind === "preview" && front.path !== "" ? front.path : null;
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

/**
 * apps/web FirstRunGate, once every environment has loaded or stopped trying: Home over an empty
 * workspace. Its hosted first run never opens the wizard: its home says how to add a machine.
 */
const opensWelcome = (state: AppState) =>
  state.route._tag === "Home" &&
  state.authState !== "hosted-static" &&
  state.shellsBootstrapped &&
  state.projects.length === 0 &&
  state.threads.length <= 1;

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

/** App's `reads` of apps/web's panel stores, as the helpers in appState.ts take them. */
const panelStoresOf = (reads: {
  readonly rightPanelStore: PanelStores["rightPanel"];
  readonly terminalStore: PanelStores["terminal"];
}): PanelStores => ({ rightPanel: reads.rightPanelStore, terminal: reads.terminalStore });

/**
 * apps/web's uncoverTerminalDrawer: the right panel store with the panel moved off `key`'s terminal
 * drawer, or null when it is not in the way. The drawer is in the chat column: a maximized panel
 * hides it and a sheet covers it.
 */
const uncoveredTerminalDrawer = (
  model: Pick<AppModel, "panelSheet">,
  reads: Parameters<typeof panelStoresOf>[0],
  key: string,
) => {
  const store = reads.rightPanelStore;
  if (!rightPanelOpenIn(panelStoresOf(reads), key)) return null;
  if (model.panelSheet === true) {
    return withRightPanelOpen(withRightPanelMaximized(store, key, false), key, false);
  }
  return rightPanelMaximizedIn(store, key) ? withRightPanelMaximized(store, key, false) : null;
};

/** The writes that open, close or toggle the open thread's terminal drawer. */
const terminalToggle = (
  model: AppModel,
  reads: Parameters<typeof panelStoresOf>[0],
  open?: boolean,
) => {
  const key = rightPanelKey(model);
  if (key === null) return [];
  const shown = terminalOpenIn(panelStoresOf(reads), key);
  const uncovered = uncoveredTerminalDrawer(model, reads, key);
  // An open drawer behind the panel is shown, not closed unseen.
  const next = open ?? (uncovered !== null || !shown);
  return [
    ...(uncovered === null ? [] : [RightPanelStore.set(uncovered)]),
    ...(next === shown
      ? []
      : [TerminalStore.set(withTerminalOpen(reads.terminalStore, key, next))]),
  ];
};

/** The write that toggles the open thread's right panel. */
const rightPanelToggle = (model: AppModel, reads: Parameters<typeof panelStoresOf>[0]) => {
  const key = rightPanelKey(model);
  if (key === null) return null;
  const open = !rightPanelOpenIn(panelStoresOf(reads), key);
  return RightPanelStore.set(withRightPanelOpen(reads.rightPanelStore, key, open));
};

/** The fields that hand the page or a thread's view `pageAsk`; the target answers `HandledRequest`. */
const ask = (model: Pick<AppModel, "requestSeq">, pageAsk: PageAsk) => {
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

/**
 * apps/web's ThreadLinkPrompt: a thread route's `?prompt=` link asks that thread's view to place
 * the prompt (or say why it would not), and the route without the link's fields replaces it.
 */
const threadLinkPromptOf = (
  model: Pick<AppModel, "requestSeq" | "locale">,
  route: AppRoute,
): { readonly clean: AppRoute; readonly request: Partial<AppModel> } | null => {
  if (route._tag !== "EnvironmentThread" || route.search.prompt === undefined) return null;
  const clean = AppRoute.EnvironmentThread({ params: route.params, search: {} });
  const m = messagesFor(model.locale);
  const parsed = parseThreadLinkPrompt(promptLinkSearch({ prompt: route.search.prompt }), m, {
    locale: localeOf(m),
  });
  const threadAsk = !parsed.ok
    ? ThreadAsk.LinkedPromptFailed({ message: parsed.error })
    : parsed.value === null
      ? null
      : ThreadAsk.PlacePrompt({
          text: parsed.value.text,
          hiddenCharacters: parsed.value.hiddenCharacters,
        });
  return {
    clean,
    request:
      threadAsk === null
        ? {}
        : ask(model, PageAsk.Thread({ threadKey: scopedThreadKey(route.params), ask: threadAsk })),
  };
};

/** A remembered "Continue here" skips the landing once a computer is connected. */
const continuesPromptLinkHere = (model: AppModel) =>
  model.promptLinkOpener === "browser" && model.environmentsReady && model.environments.length > 0;

/** "Continue here": the held link is used as if it had just been opened. */
const promptLinkContinuation = (model: AppModel) => {
  const linked = threadLinkPromptOf(model, model.route);
  return {
    patch: { promptLinkContinued: true, ...linked?.request },
    clean: linked?.clean ?? null,
  };
};

/** Whether `route` leaves the page an unhandled page ask was for. */
/** A route's identity for the painted-route check: its tag and params. */
const routeKeyOf = (route: AppRoute) => JSON.stringify(route);

/** The environment a Settings route scopes to: its `machine`, as apps/web's settings search. */
const settingsEnvironmentOf = (route: AppRoute) =>
  route._tag === "SettingsSection" ? route.search.machine : undefined;

// The index and a plain /pair open the latest project's draft; a hosted pairing link keeps its page.
const landsOnDraft = (route: AppRoute) =>
  route._tag === "Home" || (route._tag === "Pair" && route.search.host === undefined);

const isSettingsRoute = (route: AppRoute) =>
  route._tag === "Settings" || route._tag === "SettingsSection";

/** Opening a settings section (and a row in it, in a scope) from wherever the app is. */
const settingsSectionChange = (
  model: AppModel,
  {
    section,
    targetId,
    environmentId,
  }: {
    readonly section: string;
    readonly targetId?: string | undefined;
    readonly environmentId?: EnvironmentId | null | undefined;
  },
) => {
  const current = model.route;
  const machine = environmentId === undefined ? model.settingsEnvironmentId : environmentId;
  // Moving between sections replaces the entry, as apps/web's settings nav: Back leaves Settings.
  const inSettings = isSettingsRoute(current);
  // The scope goes along, as apps/web's retainSettingsScope.
  const route = AppRoute.SettingsSection({
    params: { section },
    search: inSettings
      ? {
          project: current._tag === "SettingsSection" ? current.search.project : undefined,
          machine: machine ?? undefined,
        }
      : {},
  });
  return {
    fields: {
      ...(environmentId === undefined ? {} : { settingsEnvironmentId: environmentId }),
      ...(targetId === undefined ? {} : ask(model, PageAsk.JumpToSetting({ targetId }))),
    },
    navigate: (inSettings ? Router.replace(AppRoute, route) : Router.push(AppRoute, route)).pipe(
      Command.asNoop,
    ),
  };
};

/** Two animation frames, as apps/web waits before re-enabling panel animations. */
const afterTwoFrames = Effect.callback<void>((resume) => {
  if (typeof window === "undefined") return resume(Effect.void);
  let second = 0;
  const first = window.requestAnimationFrame(() => {
    second = window.requestAnimationFrame(() => resume(Effect.void));
  });
  return Effect.sync(() => {
    window.cancelAnimationFrame(first);
    window.cancelAnimationFrame(second);
  });
});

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

/**
 * apps/web's Workflows page wants the width the sidebar takes: arriving there on a wide window
 * collapses an open sidebar, and leaving opens it again.
 */
const workflowsSidebar = (
  model: Pick<AppModel, "narrow" | "workflowsCollapsedSidebar">,
  sidebarOpen: boolean,
  route: AppRoute,
  arriving: boolean,
) => {
  if (route._tag !== "Workflows") {
    return model.workflowsCollapsedSidebar
      ? { patch: { workflowsCollapsedSidebar: false }, open: true }
      : null;
  }
  return arriving && model.narrow === false && sidebarOpen && !model.workflowsCollapsedSidebar
    ? { patch: { workflowsCollapsedSidebar: true }, open: false }
    : null;
};

// The keymap as a Subscription key, worked out once per keymap the server sends.
const keybindingsKeys = new WeakMap<object, string>();
const keybindingsKey = (keybindings: ResolvedKeybindingsConfig) => {
  const known = keybindingsKeys.get(keybindings);
  if (known !== undefined) return known;
  const key = JSON.stringify(keybindings);
  keybindingsKeys.set(keybindings, key);
  return key;
};

/** apps/web's view.reopenClosed: plans from what the app knows now, then shows what came back. */
const reopenClosed = (
  state: AppState,
  shells: Component.KeyedResults<typeof LiveShells>,
  rightPanelStore: Readonly<Record<string, unknown>>,
  locale: string,
) =>
  ReopenClosedView.make({
    context: {
      catalogReady: state.environmentsReady,
      environments: state.environments.map((env) => env.environmentId),
      // A computer whose thread list has loaded: an owner it lacks is gone, not loading.
      liveEnvironments: shells.flatMap((entry) =>
        AsyncResult.isSuccess(entry.result) ? [entry.args.environmentId] : [],
      ),
      threads: state.threads.map((thread) => ({
        environmentId: thread.environmentId,
        threadId: thread.id,
        projectId: thread.projectId,
      })),
      openPanels: openRightPanelKeys(rightPanelStore),
    },
    locale,
  }).pipe(Command.map(({ view }) => AppMessage.ReopenedClosedView({ view })));

const nextAdvanceRequest = (model: AppModel, from: ScopedThreadRef, wrap: boolean) => ({
  seq: (model.advanceRequest?.seq ?? 0) + 1,
  from,
  ...(wrap ? { wrap } : {}),
});

/** apps/web: past the list's last thread, a new one starts in its project. */
const nextThreadRoute = (
  state: AppState,
  from: ScopedThreadRef,
  next: ScopedThreadRef | null,
): AppRoute => {
  if (next !== null) return threadRoute(next);
  const project = threadContextOf(state, from).project;
  return project === null
    ? AppRoute.NewThread({ search: {} })
    : newThreadRoute(state, { environmentId: project.environmentId, projectId: project.id });
};

/** The app without its domain services, for whole-app tests that provide fakes. */
export const AppNoDeps = Html.component({
  name: "App",
  props: AppProps,
  model: AppModel,
  message: AppMessage,
  // An ask belongs to the moment it was made; Back must not repeat it.
  restore: (model) => ({ ...model, request: null }),
  reads: {
    sidebarOpenPreference: SidebarOpenPreference,
    desktop: DesktopWindow,
    cloudConfigured: CloudConfigured,
    rightPanelStore: RightPanelStore,
    terminalStore: TerminalStore,
  },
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
        Option.match(homeEnvironmentOf(model), {
          onNone: () => undefined,
          onSome: (environmentId) => ({ environmentId }),
        }),
      restore: false,
    },
    // Each other environment's config, for its threads' model options.
    environmentConfigs: {
      queryMany: LiveServerConfig,
      args: ({ model }) => otherConfigArgs(model),
      restore: false,
    },
  },
})
  .make({
    init: ($) => {
      const stored = SettingsCoreApi.readResolvedTheme();
      // apps/web's hosted-static gate: with no primary there is no session to check.
      const hostedStatic = !expectsPrimaryEnvironment();
      // The hosted landing asks before a prompt link is used.
      const held =
        heldPromptLink({ hostedStatic, route: $.props.route, promptLinkContinued: false }) !== null;
      const linked = held
        ? null
        : threadLinkPromptOf({ requestSeq: 0, locale: currentLocale() }, $.props.route);
      const set = $.set({
        route: $.props.route,
        // main.ts loads the saved language before mounting, so the first paint is already in it.
        locale: currentLocale(),
        authState: hostedStatic ? "hosted-static" : "checking",
        authReason: "",
        pairingError: null,
        environments: [],
        operableEnvironmentIds: [],
        environmentsReady: false,
        useInAnotherApp: null,
        promptLinkOpener: storedPromptLinkOpener.readOr(null),
        promptLinkContinued: false,
        usageEnvironmentIds: null,
        settingsEnvironmentId: settingsEnvironmentOf($.props.route) ?? null,
        // A primary-alias `/threads/:id` route is remembered once the primary is known.
        lastActiveThread: $.props.route._tag === "EnvironmentThread" ? $.props.route.params : null,
        keptThreadViews: $.props.route._tag === "EnvironmentThread" ? [$.props.route.params] : [],
        voiceOwnerThread: null,
        threadPopouts: [],
        draftThread: null,
        theme: stored.appearance,
        palette: stored.paletteId,
        overlayOpen: false,
        narrow: null,
        workflowsCollapsedSidebar: false,
        sidebarCollapsePreview: false,
        projectScopeKeys: readTabProjectScopeKeys(),
        excludedEnvironmentIds: readUiState().sidebarExcludedEnvironmentIds,
        unlistedThread: null,
        commandPaletteOpen: false,
        paletteOpened: false,
        commandPaletteMode: "command",
        commandPaletteWorkspaceFolder: null,
        commandPaletteMoveThread: null,
        commandPalettePopout: null,
        commandPaletteAddProjectGroup: null,
        pageCopy: null,
        threadWorkspaceDialog: null,
        threadWorkspaceDialogInPopout: false,
        threadHandoffDialog: null,
        commandPaletteQuery: null,
        request: null,
        requestSeq: 0,
        advanceRequest: null,
        error: null,
        focus: NO_FOCUS_CONTEXT,
        routeShortcuts: {},
        paintedRoute: "",
        ...linked?.request,
      });
      const step = hostedStatic ? set : set.run(CheckAuth.make({}));
      // A route that only forwards does so on load too, not only on navigation.
      const redirect = linked?.clean ?? redirectOf($.props.route);
      return redirect === null
        ? step
        : step.run(Router.replace(AppRoute, redirect).pipe(Command.asNoop));
    },
    update: {
      PaintedRoute: ($, { key }) =>
        key === $.model.paintedRoute ? $ : $.evolve({ paintedRoute: key }),
      // apps/web's applyDeviceSnapshot: the agent's device opens its thread's panel on its tab,
      // unless the panel has that tab or the user closed it there.
      AgentOpenedDevice: ($, { thread, target }) => {
        const key = scopedThreadKey(thread);
        const id = deviceTabId(target);
        if (
          dismissedDevicesIn($.reads.rightPanelStore, key).includes(id) ||
          savedPanelTabIds(thread).includes(id)
        ) {
          return $;
        }
        return $.run(
          RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)),
          QueueAgentDevice.make({ opened: { thread, target } }),
        );
      },
      ChangedDraftThread: ($, { draftId, thread }) =>
        $.evolve({ draftThread: thread === null ? null : { draftId, thread } }),
      ChangedRoute: ($, { route }) => {
        const redirect = redirectOf(route);
        if (redirect !== null) {
          return $.run(Router.replace(AppRoute, redirect).pipe(Command.asNoop));
        }
        if (heldPromptLinkOf({ ...$.model, route }) !== null) {
          const next = { ...$.model, route };
          if (!continuesPromptLinkHere(next)) return $.evolve({ route });
          const { patch, clean } = promptLinkContinuation(next);
          const step = $.evolve({ route, ...patch });
          return clean === null
            ? step
            : step.run(Router.replace(AppRoute, clean).pipe(Command.asNoop));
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
        const linked = threadLinkPromptOf($.model, route);
        if (linked !== null) {
          return $.evolve(linked.request).run(
            Router.replace(AppRoute, linked.clean).pipe(Command.asNoop),
          );
        }
        const direct = linkedRedirect($.model, route);
        if (direct !== null) {
          return $.evolve({ route }).run(Router.replace(AppRoute, direct).pipe(Command.asNoop));
        }
        const active = activeThreadOf($.model, route);
        const sidebar = workflowsSidebar(
          $.model,
          $.reads.sidebarOpenPreference,
          route,
          $.model.route._tag !== "Workflows",
        );
        const workspaceDialog = $.model.threadWorkspaceDialog;
        const handoffDialog = $.model.threadHandoffDialog;
        const folderPicker = !$.model.commandPaletteOpen
          ? null
          : $.model.commandPaletteMode === "move-thread"
            ? $.model.commandPaletteMoveThread
            : $.model.commandPaletteWorkspaceFolder;
        // A Settings route without a machine keeps the scope picked inside Settings, as apps/web's
        // retainSettingsScope; arriving from elsewhere it spans every environment.
        const settingsEnvironmentId = isSettingsRoute(route)
          ? (settingsEnvironmentOf(route) ??
            (isSettingsRoute($.model.route) ? $.model.settingsEnvironmentId : null))
          : $.model.settingsEnvironmentId;
        const step = $.evolve({
          route,
          settingsEnvironmentId,
          promptLinkContinued:
            $.model.promptLinkContinued &&
            heldPromptLinkOf({ ...$.model, route, promptLinkContinued: false }) !== null,
          // The move dialogs and folder picker belong to their thread; leaving its route drops them.
          ...(workspaceDialog !== null &&
          !workspaceDialogInPopout($.model) &&
          (active === null || !sameThreadRef(active, workspaceDialog))
            ? { threadWorkspaceDialog: null, threadWorkspaceDialogInPopout: false }
            : {}),
          ...(folderPicker !== null &&
          !paletteOpenInPopout($.model) &&
          (active === null || !sameThreadRef(active, folderPicker.thread))
            ? {
                commandPaletteOpen: false,
                commandPaletteMode: "command",
                commandPaletteWorkspaceFolder: null,
                commandPaletteMoveThread: null,
                commandPaletteQuery: null,
              }
            : {}),
          ...(handoffDialog !== null &&
          !handoffDialogInPopout($.model) &&
          (active === null || !sameThreadRef(active, handoffDialog))
            ? { threadHandoffDialog: null, threadHandoffDialogInPopout: false }
            : {}),
          ...(active !== null
            ? {
                lastActiveThread: active,
                keptThreadViews: keepVoiceOwnerView(
                  [
                    active,
                    ...$.model.keptThreadViews.filter((kept) => !sameThreadRef(kept, active)),
                  ],
                  $.model.voiceOwnerThread,
                ),
              }
            : {}),
          // A page's ask that its page never took is dropped once that page is left.
          ...(pageAskLeft($.model.request, route) ? { request: null } : {}),
          ...sidebar?.patch,
        });
        // apps/web's index starts a draft whenever it is reached, not only on load, so closing
        // settings with no history (or any navigation home) lands on a new draft.
        const landingState = stateOf($.model, $.queries);
        const landing = route._tag === "Home" ? mostRecentProject(landingState) : null;
        const stepped = sidebar === null ? step : step.run(SidebarOpenPreference.set(sidebar.open));
        return landing === null
          ? stepped
          : stepped.run(
              Router.replace(
                AppRoute,
                newThreadRoute(landingState, {
                  environmentId: landing.environmentId,
                  projectId: landing.id,
                }),
              ).pipe(Command.asNoop),
            );
      },
      ChangedLocale: ($, { locale }) => $.evolve({ locale }),
      CheckedAuth: ($, { authenticated, reason, pairingError }) => {
        const step = $.evolve({
          authState: authenticated ? "authenticated" : "needs-pairing",
          authReason: reason,
          pairingError: pairingError ?? null,
        });
        // apps/web sends an unpaired visit to /pair; a guest or agent page keeps its own URL.
        const tag = $.model.route._tag;
        // apps/web's /pair sends a paired browser home.
        // A hosted pairing link adds a backend whatever this browser is already paired with.
        const hostedPairing =
          $.model.route._tag === "Pair" && $.model.route.search.host !== undefined;
        if (authenticated && tag === "Pair" && !hostedPairing)
          return step.run(Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop));
        return authenticated ||
          tag === "Pair" ||
          tag === "Guest" ||
          tag === "ConnectAgent" ||
          tag === "ConnectCli" ||
          tag === "ApproveAgent"
          ? step
          : step.run(Router.replace(AppRoute, AppRoute.Pair()).pipe(Command.asNoop));
      },
      ClearedDrafts: ($, { draftIds }) =>
        $.model.route._tag === "Draft" && draftIds.includes($.model.route.params.draftId)
          ? $.run(Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop))
          : $,
      RequestedUseInAnotherApp: ($, { environmentId }) =>
        $.evolve({ useInAnotherApp: { environmentId }, commandPaletteOpen: false }),
      ClosedUseInAnotherApp: ($) => $.evolve({ useInAnotherApp: null }),
      ChangedPromptLinkOpener: ($, { opener }) =>
        $.evolve({ promptLinkOpener: opener }).run(
          opener === null ? storedPromptLinkOpener.clear() : storedPromptLinkOpener.save(opener),
        ),
      ContinuedPromptLinkHere: ($) => {
        const { patch, clean } = promptLinkContinuation($.model);
        const continued = $.evolve(patch);
        return clean === null
          ? continued
          : continued.run(Router.replace(AppRoute, clean).pipe(Command.asNoop));
      },
      PairedPairingScreen: ($) =>
        $.evolve({ authState: "authenticated", authReason: "" }).run(
          Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop),
        ),
      ChangedOperableEnvironments: ($, { environmentIds }) =>
        $.evolve({ operableEnvironmentIds: environmentIds }),
      ChangedEnvironments: ($, { environments }) => {
        // A remembered "Continue here" goes on once a computer is connected.
        const ready = { ...$.model, environments, environmentsReady: true };
        if (heldPromptLinkOf(ready) !== null && continuesPromptLinkHere(ready)) {
          const { patch, clean } = promptLinkContinuation(ready);
          const step = $.evolve({ environments, environmentsReady: true, ...patch });
          return clean === null
            ? step
            : step.run(Router.replace(AppRoute, clean).pipe(Command.asNoop));
        }
        // The primary-alias route names its thread once the primary is known.
        const aliased =
          $.model.lastActiveThread === null
            ? activeThreadOf({ environments, route: $.model.route })
            : null;
        const step = $.evolve({
          environments,
          environmentsReady: true,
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
        if (direct !== null) {
          return step.run(Router.replace(AppRoute, direct).pipe(Command.asNoop));
        }
        // The last environment to stop loading can be what leaves the workspace empty.
        return opensWelcome(stateOf(ready, $.queries))
          ? step.run(OpenWelcomeOnFirstRun.make({}))
          : step;
      },
      ReceivedShells: (current) => {
        const state = stateOf(current.model, current.queries);
        // apps/web closes a pop-out once its thread is archived or deleted.
        const popouts = current.model.threadPopouts.filter(
          (item) => !threadLeftShells(state, current.queries.shells, item.thread),
        );
        const $ =
          popouts.length === current.model.threadPopouts.length
            ? current
            : current.evolve({ threadPopouts: popouts });
        const currentRoute = $.model.route;
        // apps/web's index starts a draft in the project with the latest thread activity.
        const landing = landsOnDraft(currentRoute) ? mostRecentProject(state) : null;
        const step = $.model.error === null ? $ : $.evolve({ error: null });
        if (landing === null && opensWelcome(state)) {
          return step.run(OpenWelcomeOnFirstRun.make({}));
        }
        return landing === null
          ? step
          : step.run(
              Router.replace(
                AppRoute,
                newThreadRoute(state, {
                  environmentId: landing.environmentId,
                  projectId: landing.id,
                }),
              ).pipe(Command.asNoop),
            );
      },
      ReceivedUnlistedThread: ($, { thread }) => {
        const previous = $.model.unlistedThread;
        // apps/web useThreadLoadFailure: a retry clears the error while it runs, so the failure
        // stays until one succeeds.
        const held =
          thread.status === "loading" &&
          previous?.status === "failed" &&
          previous.environmentId === thread.environmentId &&
          previous.threadId === thread.threadId;
        const step = held ? $ : $.evolve({ unlistedThread: thread });
        const active = activeThreadOf($.model);
        if (
          thread.status !== "missing" ||
          active === null ||
          active.environmentId !== thread.environmentId ||
          active.threadId !== thread.threadId
        )
          return step;
        return step.run(leaveThreadRoute(stateOf($.model, $.queries)));
      },
      ObservedTagHiddenThread: ($, { thread }) => {
        const state = stateOf($.model, $.queries);
        const active = activeThreadOf(state);
        return active === null ||
          !sameThreadRef(active, thread) ||
          tagFilterRoute(state, active) !== "leave"
          ? $.model
          : $.run(leaveThreadRoute(state));
      },
      SelectedThread: ($, { thread, find, fromPopout, reentered }) => {
        const popout = fromPopout === true ? threadPopoutOf($.model, thread) : undefined;
        if (popout !== undefined) {
          return popout.name === null
            ? $.model
            : $.run(RevealDesktopWindow.make({ name: popout.name }));
        }
        return $.evolve({
          error: null,
          lastActiveThread: thread,
          ...($.model.narrow === true ? { overlayOpen: false } : {}),
          ...(find === undefined
            ? reentered === true
              ? ask(
                  $.model,
                  PageAsk.Thread({
                    threadKey: scopedThreadKey(thread),
                    ask: ThreadAsk.Reentered(),
                  }),
                )
              : {}
            : ask(
                $.model,
                PageAsk.Thread({
                  threadKey: scopedThreadKey(thread),
                  ask: ThreadAsk.FindText(find),
                }),
              )),
        }).run(
          Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop),
          ...(fromPopout === true ? [RevealDesktopWindow.make({ name: null })] : []),
        );
      },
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
      RequestedCreateThread: ($, { project: group, group: threadGroup }) => {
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
            newThreadRoute(
              state,
              project,
              threadGroup === undefined
                ? {}
                : { group: threadGroup.id, groupName: threadGroup.name },
            ),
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
      RequestedOpenAskDraft: ($, { project, prompt, draft }) =>
        $.evolve({ error: null }).run(OpenAskDraft.make({ project, prompt, draft })),
      OpenedAskDraft: ($, { draftId, thread, reviewComments, keepGuide }) =>
        $.run(
          DraftReviewComments.set(draftComposerKey(draftId), reviewComments),
          ...(keepGuide
            ? [
                RightPanelStore.set(
                  withRightPanelOpen($.reads.rightPanelStore, scopedThreadKey(thread), true),
                ),
              ]
            : []),
          Router.push(AppRoute, AppRoute.Draft({ params: { draftId } })).pipe(Command.asNoop),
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
      RequestedNextThread: ($, { thread, wrap }) =>
        isActive($.model, thread)
          ? $.evolve({ advanceRequest: nextAdvanceRequest($.model, thread, wrap === true) })
          : $.model,
      AdvancedFromThread: ($, { seq, from, next }) => {
        if ($.model.advanceRequest?.seq !== seq) return $.model;
        const step = $.evolve({ advanceRequest: null });
        return isActive($.model, from)
          ? step.run(
              Router.push(AppRoute, nextThreadRoute(stateOf($.model, $.queries), from, next)).pipe(
                Command.asNoop,
              ),
            )
          : step;
      },
      ParkedOpenThread: ($, { from, next }) =>
        isActive($.model, from)
          ? $.run(
              Router.push(AppRoute, nextThreadRoute(stateOf($.model, $.queries), from, next)).pipe(
                Command.asNoop,
              ),
            )
          : $.model,
      RequestedUnsettleThread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "unsettle" })),
      // Archiving the open thread opens a draft in its project, as apps/web's handleNewThread.
      RequestedArchiveThread: ($, { thread }) => {
        const step = $.run(RunThreadAction.make({ thread, action: "archive" }));
        if (!isActive($.model, thread)) return step;
        const state = stateOf($.model, $.queries);
        const project = threadContextOf(state, thread).project;
        return step.run(
          Router.push(
            AppRoute,
            project === null
              ? AppRoute.Home()
              : newThreadRoute(state, {
                  environmentId: project.environmentId,
                  projectId: project.id,
                }),
          ).pipe(Command.asNoop),
        );
      },
      RequestedUnarchiveThread: ($, { thread, reopen }) =>
        $.run(
          RunThreadAction.make({
            thread,
            action: "unarchive",
            ...(reopen === true ? { reopenFrom: routeKeyOf($.model.route) } : {}),
          }),
        ),
      // Somewhere the user went while the thread came back wins over reopening it.
      UnarchivedThread: ($, { thread, fromRoute }) =>
        routeKeyOf($.model.route) === fromRoute
          ? $.run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop))
          : $,
      // apps/web's snooze of the open thread moves on to the next one, from any surface.
      RequestedSnoozeThread: ($, { thread }) =>
        $.evolve(
          isActive($.model, thread)
            ? { advanceRequest: nextAdvanceRequest($.model, thread, true) }
            : {},
        ).run(RunThreadAction.make({ thread, action: "snooze" })),
      RequestedUnsnoozeThread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "unsnooze" })),
      RequestedMarkThreadUnread: ($, { thread }) =>
        $.run(RunThreadAction.make({ thread, action: "markUnread" })),
      RequestedDeleteThread: ($, { thread }) => {
        const step = $.run(DeleteThread.make({ threads: [thread], locale: $.model.locale }));
        return isActive($.model, thread)
          ? step.run(Router.push(AppRoute, AppRoute.Home()).pipe(Command.asNoop))
          : step;
      },
      RequestedDeleteThreads: ($, { threads }) => {
        const step = $.run(DeleteThread.make({ threads, locale: $.model.locale }));
        return threads.some((thread) => isActive($.model, thread))
          ? step.run(Router.push(AppRoute, AppRoute.Home()).pipe(Command.asNoop))
          : step;
      },
      RequestedForkThread: ($, { thread }) => $.run(ForkThread.make({ thread })),
      RequestedTogglePinThread: ($, { thread, pinned }) =>
        $.run(RunThreadAction.make({ thread, action: pinned ? "pin" : "unpin" })),
      RequestedConfirmUnpinThread: ($, { thread, title }) => {
        const confirm = Option.match(AsyncResult.value($.queries.clientSettings), {
          onNone: () => false,
          onSome: (settings) => settings.confirmThreadUnpin,
        });
        return confirm
          ? $.run(ConfirmUnpinThread.make({ thread, title, locale: $.model.locale }))
          : $.run(RunThreadAction.make({ thread, action: "unpin" }));
      },
      RequestedThreadWorkspace: ($, { thread, mode, projectId, fromPopout }) => {
        // apps/web's DialogWindow: the picker opens in the window it was asked from.
        const commandPalettePopout =
          fromPopout === true && threadPopoutOf($.model, thread) !== undefined ? thread : null;
        return mode === "directory" || mode === "project-directory"
          ? $.evolve({
              commandPaletteOpen: true,
              paletteOpened: commandPalettePopout === null || $.model.paletteOpened,
              commandPaletteMode: "workspace-folder",
              commandPaletteWorkspaceFolder: { thread, mode },
              commandPalettePopout,
              commandPaletteQuery: null,
            })
          : mode === "project"
            ? $.evolve({
                commandPaletteOpen: true,
                paletteOpened: commandPalettePopout === null || $.model.paletteOpened,
                commandPaletteMode: "move-thread",
                commandPaletteMoveThread:
                  projectId === undefined ? { thread } : { thread, droppedOn: projectId },
                commandPalettePopout,
                commandPaletteQuery: null,
              })
            : $.evolve({
                threadWorkspaceDialog: thread,
                threadWorkspaceDialogInPopout: commandPalettePopout !== null,
              });
      },
      ClosedThreadWorkspaceDialog: ($) =>
        $.evolve({ threadWorkspaceDialog: null, threadWorkspaceDialogInPopout: false }),
      RequestedThreadHandoff: ($, { thread, fromPopout }) =>
        // apps/web's DialogWindow: the dialog opens in the window it was asked from.
        $.evolve({
          threadHandoffDialog: thread,
          threadHandoffDialogInPopout:
            fromPopout === true && threadPopoutOf($.model, thread) !== undefined,
        }),
      RequestedThreadPopout: ($, { thread, open }) => {
        const entry = threadPopoutOf($.model, thread);
        if (!open) {
          return entry === undefined
            ? $.model
            : $.evolve({
                threadPopouts: (list) => list.filter((item) => item !== entry),
                ...paletteLeavingPopout($.model, thread),
                ...dialogLeavingPopout($.model, thread),
              });
        }
        if (entry === undefined) {
          return $.evolve({ threadPopouts: (list) => [...list, { thread, name: null }] });
        }
        return entry.name === null
          ? $.model
          : $.run(RevealDesktopWindow.make({ name: entry.name }));
      },
      PressedShowThreadPopout: ($, { thread }) => {
        const name = threadPopoutOf($.model, thread)?.name ?? null;
        return name === null ? $.model : $.run(RevealDesktopWindow.make({ name }));
      },
      OpenedThreadPopout: ($, { thread, name }) =>
        $.evolve({
          threadPopouts: (list) =>
            list.map((item) => (sameThreadRef(item.thread, thread) ? { ...item, name } : item)),
        }),
      ClosedThreadPopout: ($, { thread }) =>
        threadPopoutOf($.model, thread) === undefined
          ? $.model
          : $.evolve({
              threadPopouts: (list) => list.filter((item) => !sameThreadRef(item.thread, thread)),
              ...paletteLeavingPopout($.model, thread),
              ...dialogLeavingPopout($.model, thread),
            }),
      // apps/web: a pop-out draws the thread's right panel and terminal drawer itself.
      RequestedPopoutPanel: ($, { thread, panel, open }) => {
        const key = scopedThreadKey(thread);
        const stores = panelStoresOf($.reads);
        return panel === "right"
          ? $.run(
              RightPanelStore.set(
                withRightPanelOpen(
                  $.reads.rightPanelStore,
                  key,
                  open ?? !rightPanelOpenIn(stores, key),
                ),
              ),
            )
          : $.run(
              TerminalStore.set(
                withTerminalOpen($.reads.terminalStore, key, open ?? !terminalOpenIn(stores, key)),
              ),
            );
      },
      RequestedThreadMenu: ($, { thread, x, y, fromPopout }) =>
        $.evolve({
          threadMenuRequest: {
            seq: ($.model.threadMenuRequest?.seq ?? 0) + 1,
            thread,
            x,
            y,
            ...(fromPopout === undefined ? {} : { popout: fromPopout }),
          },
        }),
      RequestedAddThreadToGroup: ($, { thread }) =>
        $.evolve({
          groupRequest: { seq: ($.model.groupRequest?.seq ?? 0) + 1, threads: [thread] },
        }),
      ClosedThreadHandoffDialog: ($) =>
        $.evolve({ threadHandoffDialog: null, threadHandoffDialogInPopout: false }),
      RequestedThreadHandoffMove: ($, { thread, environmentId, label, projectId }) =>
        $.evolve({ threadHandoffDialog: null }).run(
          MoveThreadToMachine.make({
            thread,
            environmentId,
            label,
            locale: $.model.locale,
            ...(projectId === undefined ? {} : { projectId }),
          }),
        ),
      RequestedToggleTheme: ($) =>
        $.run(UpdateTheme.make({ appearanceMode: $.model.theme === "dark" ? "light" : "dark" })),
      SelectedTheme: ($, { theme }) => $.run(UpdateTheme.make({ appearanceMode: theme })),
      ResolvedTheme: ($, { appearance, palette }) => $.evolve({ theme: appearance, palette }),
      RequestedSetBoringSidebar: ($, { enabled }) => $.run(SetBoringSidebar.make({ enabled })),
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
      // The index stopped waiting for the primary: its draft opens where the shells allow.
      ElapsedPrimaryStartupWait: ($) => {
        const step = $.evolve({ primaryWaitElapsed: true });
        const route = step.model.route;
        const landingState = stateOf(step.model, $.queries);
        const landing = landsOnDraft(route) ? mostRecentProject(landingState) : null;
        return landing === null
          ? step
          : step.run(
              Router.replace(
                AppRoute,
                newThreadRoute(landingState, {
                  environmentId: landing.environmentId,
                  projectId: landing.id,
                }),
              ).pipe(Command.asNoop),
            );
      },
      ExpiredKeptThreadView: ($, { thread }) =>
        sameThreadRef($.model.voiceOwnerThread, thread)
          ? $.model
          : $.evolve({
              keptThreadViews: (kept) => kept.filter((ref) => !sameThreadRef(ref, thread)),
            }),
      ChangedVoiceOwnerThread: ($, { thread }) =>
        sameOwnerThread($.model.voiceOwnerThread, thread)
          ? $.model
          : $.evolve({ voiceOwnerThread: thread }),
      PreviewedSidebarCollapse: ($, { collapsing }) =>
        $.evolve({ sidebarCollapsePreview: collapsing }),
      ChangedSidebarProjectScope: ($, { keys }) => $.evolve({ projectScopeKeys: keys }),
      ChangedSidebarEnvironmentFilter: ($, { excluded }) =>
        $.evolve({ excludedEnvironmentIds: excluded }),
      RequestedToggleDiffPanel: ($) => {
        const write = rightPanelToggle($.model, $.reads);
        return write === null ? $ : $.run(write);
      },
      RequestedToggleTerminal: ($) => $.run(...terminalToggle($.model, $.reads)),
      RequestedOpenTerminal: ($) => $.run(...terminalToggle($.model, $.reads, true)),
      RequestedOpenCommandPalette: ($) =>
        $.evolve({
          commandPaletteOpen: true,
          paletteOpened: true,
          commandPaletteMode: "command",
          commandPaletteQuery: null,
        }),
      PressedWorkspaceFocusKey: ($, { backward }) => $.run(MoveWorkspaceFocus.make({ backward })),
      ChangedFocus: ($, { focus }) => $.evolve({ focus }),
      ChangedRouteShortcuts: ($, { values }) => $.evolve({ routeShortcuts: values }),
      // Below md the sidebar overlays the page, so it starts closed there.
      ChangedViewport: ($, { narrow }) => {
        // A page load on Workflows collapses the sidebar once the window's width is known.
        const sidebar =
          $.model.narrow === null
            ? workflowsSidebar(
                { ...$.model, narrow },
                $.reads.sidebarOpenPreference,
                $.model.route,
                true,
              )
            : null;
        // Otherwise a sheet left open reappears over the page when the window narrows again.
        const step = $.evolve({
          narrow,
          ...(narrow ? {} : { overlayOpen: false }),
          ...sidebar?.patch,
        });
        return sidebar === null ? step : step.run(SidebarOpenPreference.set(sidebar.open));
      },
      RequestedNewThreadOnBranch: ($, { project, branch }) =>
        $.evolve({ error: null, commandPaletteOpen: false }).run(
          Router.push(
            AppRoute,
            AppRoute.NewThread({
              search:
                project === null
                  ? {}
                  : {
                      env: project.environmentId,
                      project: project.projectId,
                      ...(branch === "" ? {} : { branch }),
                    },
            }),
          ).pipe(Command.asNoop),
        ),
      RequestedNewThreadInProject: ($, { project, group, anyMachine }) => {
        const extra = group === undefined ? {} : { group: group.id, groupName: group.name };
        return $.evolve({ error: null, commandPaletteOpen: false }).run(
          Router.push(
            AppRoute,
            project === null
              ? AppRoute.NewThread({ search: {} })
              : anyMachine === true
                ? newThreadRoute(stateOf($.model, $.queries), project, extra)
                : AppRoute.NewThread({
                    search: { env: project.environmentId, project: project.projectId, ...extra },
                  }),
          ).pipe(Command.asNoop),
        );
      },
      RequestedAddProject: ($, { group }) =>
        $.evolve({
          commandPaletteOpen: true,
          paletteOpened: true,
          commandPaletteMode: "add-project",
          commandPaletteQuery: null,
          commandPaletteAddProjectGroup: group ?? null,
        }),
      RequestedCopyReference: ($, { target }) => $.run(CopyReference.make({ target })),
      ChangedPageCopy: ($, { page, url }) =>
        $.evolve({ pageCopy: url === null ? null : { page, url } }),
      RequestedCopyPanelReference: ($) => {
        const pageCopy = $.model.pageCopy;
        if (pageCopy !== null && pageCopy.page === $.model.route._tag) {
          const m = messagesFor($.model.locale);
          return $.run(
            CopyReference.make({
              target:
                pageCopy.page === "Issues"
                  ? issueCopyTarget(pageCopy.url, m)
                  : pullRequestCopyTarget(pageCopy.url, m),
            }),
          );
        }
        const key = rightPanelKey($.model);
        return key === null
          ? $
          : $.evolve(
              ask(
                $.model,
                PageAsk.Thread({
                  threadKey: key,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.CopyReference() }),
                }),
              ),
            );
      },
      RequestedShowLinkedItems: ($, { thread }) => {
        const key = scopedThreadKey(thread);
        return $.evolve({
          commandPaletteOpen: false,
          lastActiveThread: thread,
          ...ask(
            $.model,
            PageAsk.Thread({
              threadKey: key,
              ask: ThreadAsk.Panel({ ask: PanelAsk.OpenSurface({ kind: "pullRequests" }) }),
            }),
          ),
        }).run(
          RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)),
          Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop),
        );
      },
      // apps/web resolveThreadOpenRoute: a side chat opens as its parent's panel tab, unless the
      // parent is in its own window.
      RequestedOpenSideChat: ($, { thread, parentThreadId }) => {
        const parent = { environmentId: thread.environmentId, threadId: parentThreadId };
        if (threadPopoutOf($.model, parent) !== undefined) {
          return $.evolve({ lastActiveThread: thread }).run(
            Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop),
          );
        }
        const key = scopedThreadKey(parent);
        return $.evolve({
          lastActiveThread: parent,
          ...ask(
            $.model,
            PageAsk.Thread({
              threadKey: key,
              ask: ThreadAsk.Panel({ ask: PanelAsk.OpenSideChat({ threadId: thread.threadId }) }),
            }),
          ),
        }).run(
          RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)),
          Router.push(AppRoute, threadRoute(parent)).pipe(Command.asNoop),
        );
      },
      RequestedShowSubagents: ($, { thread }) => {
        const key = scopedThreadKey(thread);
        return $.evolve({
          commandPaletteOpen: false,
          lastActiveThread: thread,
          ...ask(
            $.model,
            PageAsk.Thread({
              threadKey: key,
              ask: ThreadAsk.Panel({ ask: PanelAsk.OpenSurface({ kind: "subagents" }) }),
            }),
          ),
        }).run(
          RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)),
          Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop),
        );
      },
      ChangedPanelSheet: ($, { sheet }) => $.evolve({ panelSheet: sheet }),
      // apps/web's useCloseMobileSidebarOnOpen: the sidebar must not hide the panel that opened.
      OpenedRightPanel: ($) => $.evolve({ overlayOpen: false }),
      // apps/web's ThreadTerminalStatusButton: the thread opens with that terminal showing. The
      // drawer is in the chat column: a maximized panel hides it and a sheet covers it.
      RequestedRevealThreadTerminal: ($, { thread, terminalId }) => {
        const roomed = uncoveredTerminalDrawer($.model, $.reads, scopedThreadKey(thread));
        const step = $.evolve({
          commandPaletteOpen: false,
          lastActiveThread: thread,
          ...ask(
            $.model,
            PageAsk.Thread({
              threadKey: scopedThreadKey(thread),
              ask: ThreadAsk.RevealTerminal({ terminalId }),
            }),
          ),
        }).run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop));
        return roomed === null ? step : step.run(RightPanelStore.set(roomed));
      },
      // apps/web SidebarThreadRow's badge: the thread opens with its pull request beside it.
      RequestedOpenPullRequestInThread: ($, { thread, url }) => {
        const inApp = Option.match(AsyncResult.value($.queries.clientSettings), {
          onNone: () => true,
          onSome: (settings) => settings.pullRequestLinksOpenInApp,
        });
        const link = sourceControlClients.parseChangeRequestUrl(url)?.link;
        if (!inApp || link === undefined) return $.run(OpenExternal.make({ url }));
        const key = scopedThreadKey(thread);
        return $.evolve({
          lastActiveThread: thread,
          ...ask(
            $.model,
            PageAsk.Thread({
              threadKey: key,
              ask: ThreadAsk.Panel({
                ask: PanelAsk.OpenPullRequest({
                  host: link.authority ?? link.host,
                  repository: link.repository,
                  number: link.number,
                }),
              }),
            }),
          ),
        }).run(
          RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)),
          Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop),
        );
      },
      RequestedCloseCommandPalette: ($) =>
        $.evolve({
          commandPaletteOpen: false,
          commandPaletteMode: "command",
          commandPaletteWorkspaceFolder: null,
          commandPaletteMoveThread: null,
          commandPaletteQuery: null,
        }),
      RequestedOpenCommandPaletteWithQuery: ($, { query, linkedThreads }) =>
        $.evolve({
          commandPaletteOpen: true,
          paletteOpened: true,
          commandPaletteMode: "command",
          commandPaletteQuery: { query, ...(linkedThreads ? { linkedThreads } : {}) },
        }),
      RequestedWorkflowsSearch: ($, { search, history }) => {
        const route = $.model.route;
        if (route._tag !== "Workflows") return $;
        const patch = {
          // Opening a run or file pins the environment it is on, as apps/web.
          env: search.env,
          run: search.run,
          pane: search.pane,
          tab: search.tab,
          definitions: search.definitions,
          file: search.file,
          view: search.view,
          detail: search.detail,
        };
        // Leaving the open file is a navigation an unsaved draft can stop (Router.blocked does not
        // stop a search patch), as apps/web's blocker stops it.
        const leavesFile =
          route.search.file !== undefined &&
          (search.file !== route.search.file || search.definitions !== route.search.definitions);
        if (leavesFile) {
          const next = AppRoute.Workflows({ search: { ...route.search, ...patch } });
          return $.run(
            (history === "push"
              ? Router.push(AppRoute, next)
              : Router.replace(AppRoute, next)
            ).pipe(Command.asNoop),
          );
        }
        return $.run(Router.patchSearch(AppRoute, route, patch, { history }).pipe(Command.asNoop));
      },
      RequestedRoute: ($, { route }) => $.run(Router.push(AppRoute, route).pipe(Command.asNoop)),
      // apps/web's scope picker navigates to the page with only the scope in its search.
      RequestedSettingsEnvironment: ($, { environmentId }) => {
        const route = $.model.route;
        const step = $.evolve({ settingsEnvironmentId: environmentId });
        return route._tag !== "SettingsSection"
          ? step
          : step.run(
              // A patch, so a scope notice's own project change in the same round lands too.
              Router.patchSearch(
                AppRoute,
                route,
                {
                  machine: environmentId ?? undefined,
                  connect: undefined,
                  label: undefined,
                  host: undefined,
                  environmentId: undefined,
                  instanceId: undefined,
                },
                { history: "push" },
              ).pipe(Command.asNoop),
            );
      },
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
        const fallback = stateOf($.model, $.queries).modelOptions[0];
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
        // apps/web's chat route commands: not on Settings or Usage, nor under the palette.
        if (
          (command === "chat.new" || command === "chat.newLocal") &&
          ($.model.commandPaletteOpen ||
            ["Settings", "SettingsSection", "Usage"].includes($.model.route._tag))
        )
          return $;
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
          case "terminal.toggle":
            return $.run(...terminalToggle($.model, $.reads));
          // apps/web's onToggleDiff: the Diff tab, or close the panel when it is in front.
          case "diff.toggle": {
            const key = rightPanelKey($.model);
            if (key === null) return $;
            const show = !rightPanelOpenIn(panelStoresOf($.reads), key);
            return $.evolve(
              ask(
                $.model,
                PageAsk.Thread({
                  threadKey: key,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.ToggleDiff({ show }) }),
                }),
              ),
            ).run(RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)));
          }
          // apps/web's chat-route preview.find: Find on page in the desktop's preview in front.
          case "preview.find": {
            const key = rightPanelKey($.model);
            if (key === null || !isElectron) return $;
            return $.evolve({
              commandPaletteOpen: false,
              ...ask(
                $.model,
                PageAsk.Thread({
                  threadKey: key,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.FindInPreview() }),
                }),
              ),
            }).run(RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)));
          }
          case "rightPanel.toggle": {
            const key = rightPanelKey($.model);
            if (key === null) return $;
            if (rightPanelOpenIn(panelStoresOf($.reads), key)) {
              const tabId = frontPreviewTab($.reads.rightPanelStore, key);
              return $.run(
                RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, false)),
                ...(tabId === null ? [] : [LeavePreviewTab.make({ tabId })]),
              );
            }
            return $.evolve({
              ...ask(
                $.model,
                PageAsk.Thread({
                  threadKey: key,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.Focus() }),
                }),
              ),
            }).run(RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)));
          }
          case "preview.toggle": {
            const key = rightPanelKey($.model);
            if (key === null) return $;
            const show = !rightPanelOpenIn(panelStoresOf($.reads), key);
            const tabId = show ? null : frontPreviewTab($.reads.rightPanelStore, key);
            return $.evolve({
              ...ask(
                $.model,
                PageAsk.Thread({
                  threadKey: key,
                  ask: ThreadAsk.Panel({ ask: PanelAsk.TogglePreview({ show }) }),
                }),
              ),
            }).run(
              RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)),
              ...(tabId === null ? [] : [LeavePreviewTab.make({ tabId })]),
            );
          }
          // The palette keeps its own keys, as apps/web's handler and menu entry skip it.
          case "view.reopenClosed":
            return $.model.commandPaletteOpen
              ? $
              : $.run(
                  reopenClosed(
                    stateOf($.model, $.queries),
                    $.queries.shells,
                    $.reads.rightPanelStore,
                    $.model.locale,
                  ),
                );
          case "chat.find": {
            const find = findAsk($.model);
            return find === null ? $ : $.evolve(ask($.model, find));
          }
          case "chat.new": {
            const state = stateOf($.model, $.queries);
            const scoped = scopedNewThreadRoute(state);
            if (scoped !== null) {
              return $.run(Router.push(AppRoute, scoped).pipe(Command.asNoop));
            }
            const groups = sidebarProjectGroups(
              state,
              Option.getOrNull(primaryEnvironmentOf($.model)),
            );
            // apps/web's shouldCreateNewThreadInCurrentProject, over the sidebar's project groups:
            // one open group, or none at all, needs no picker unless machines are hidden.
            const open = groups.filter((project) => project.archived !== true).length;
            if (state.excludedEnvironmentIds.length === 0 && (open === 1 || groups.length === 0)) {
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
          // apps/web opens the palette on Change theme.
          case "theme.select":
            return $.evolve({
              commandPaletteOpen: true,
              paletteOpened: true,
              commandPaletteMode: "change-theme",
              commandPaletteQuery: null,
            });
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
          default: {
            const scriptId = projectScriptIdFromCommand(command);
            const thread = activeThreadOf($.model);
            return scriptId === null || thread === null
              ? $
              : $.evolve(
                  ask(
                    $.model,
                    PageAsk.Thread({
                      threadKey: scopedThreadKey(thread),
                      ask: ThreadAsk.RunProjectScript({ scriptId }),
                    }),
                  ),
                );
          }
        }
      },
      PressedToastLink: ($, { toastId }) => $.run(OpenToastLink.make({ toastId })),
      PressedOpenDraftToast: ($, { draftId }) =>
        $.run(Router.push(AppRoute, AppRoute.Draft({ params: { draftId } })).pipe(Command.asNoop)),
      // The device's toast closes once the access list drops the request.
      PressedReplaceLinkedDraft: ($, { threadKey }) =>
        $.evolve(
          ask(
            $.model,
            PageAsk.Thread({ threadKey, ask: ThreadAsk.ReplaceDraftWithLinkedPrompt() }),
          ),
        ),
      PressedQueuedSkillRestart: ($, { toastId, send }) => {
        // The toast shows only in its thread, which closes it and acts.
        const restart = parseQueuedSkillRestartToastId(toastId);
        return restart === null
          ? $
          : $.evolve(
              ask(
                $.model,
                PageAsk.Thread({
                  threadKey: restart.threadKey,
                  ask: ThreadAsk.RestartForQueuedSkill({
                    runId: restart.runId,
                    targetRunId: restart.targetRunId,
                    attemptId: restart.attemptId,
                    send,
                  }),
                }),
              ),
            );
      },
      PressedGitHubStarPrompt: ($, { choice }) => $.run(ChooseStarPromptAction.make({ choice })),
      PressedPermissionNotice: ($, { environmentId, choice }) =>
        $.run(ChoosePermissionNoticeAction.make({ environmentId, choice })),
      PressedHostRequestToast: ($, { choice }) => $.run(ChooseHostRequestToast.make({ choice })),
      PressedProjectCloneToast: ($, { project, choice }) =>
        $.run(ChooseProjectCloneAction.make({ project, choice })),
      PressedAccessSettingRetry: ($, { toastId }) => $.run(RetryAccessSetting.make({ toastId })),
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
      // apps/web DesktopWebLinkCoordinator's openLink.
      ReceivedWebLink: ($, { url }) => {
        const pairingUrl = readPairingAppLink(url);
        if (pairingUrl !== null) {
          return $.run(PairFromWebLink.make({ pairingUrl, locale: $.model.locale }));
        }
        const appPath = promptLinkAppPath(url);
        const route = appPath === null ? null : Option.getOrNull(AppRoute.parse(appPath));
        if (route !== null) return $.run(Router.push(AppRoute, route).pipe(Command.asNoop));
        const state = stateOf($.model, $.queries);
        const primary = Option.getOrNull(primaryEnvironmentOf($.model));
        const pullRequestsInApp = Option.match(AsyncResult.value($.queries.clientSettings), {
          onNone: () => true,
          onSome: (settings) => settings.pullRequestLinksOpenInApp,
        });
        const pullRequest = pullRequestsInApp
          ? desktopPullRequestRoute({
              url,
              projects: state.projects,
              primaryEnvironmentId: primary,
            })
          : null;
        if (pullRequest !== null) {
          return $.run(Router.push(AppRoute, pullRequest).pipe(Command.asNoop));
        }
        const active = activeThreadOf($.model);
        return $.run(
          OpenWebLinkInBrowser.make({
            url,
            locale: $.model.locale,
            primaryEnvironmentId: primary,
            active:
              active === null
                ? null
                : {
                    ...active,
                    panelOpen: rightPanelOpenIn(panelStoresOf($.reads), scopedThreadKey(active)),
                    scratch: state.scratchRoots.has(active.environmentId),
                  },
            scratchEnvironmentId: state.scratchEnvironmentId,
          }),
        );
      },
      OpenedWebLinkInThread: ($, { thread, tabId }) =>
        $.evolve(
          ask(
            $.model,
            PageAsk.Thread({
              threadKey: scopedThreadKey(thread),
              ask: ThreadAsk.Panel({ ask: PanelAsk.ShowPreviewTab({ tabId }) }),
            }),
          ),
        ),
      OpenedWebLinkDraft: ($, { draftId, thread }) => {
        const key = scopedThreadKey(thread);
        return $.run(
          RightPanelStore.set(
            withRightPanelMaximized(
              withRightPanelOpen($.reads.rightPanelStore, key, true),
              key,
              true,
            ),
          ),
          Router.push(AppRoute, AppRoute.Draft({ params: { draftId } })).pipe(Command.asNoop),
        );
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
      RequestedSettingsSection: ($, target) => {
        const { fields, navigate } = settingsSectionChange($.model, target);
        return $.evolve(fields).run(navigate);
      },
      PressedKeybindingIssuesToast: ($, { choice }) => {
        const config = Option.getOrNull(AsyncResult.value($.queries.config));
        if (choice === "open") {
          if (config === null || config.availableEditors.length === 0) return $;
          return $.run(
            OpenKeybindingsFile.make({
              path: config.keybindingsConfigPath,
              editors: config.availableEditors,
            }),
          );
        }
        // apps/web opens Settings › Keybindings on the primary server, at Needs attention.
        const { fields, navigate } = settingsSectionChange($.model, {
          section: "keybindings",
          targetId: KEYBINDING_ISSUES_ANCHOR_ID,
          environmentId: config?.environment.environmentId ?? null,
        });
        return $.evolve(fields).run(CloseKeybindingIssuesToast.make({}), navigate);
      },
      RequestedNavigateWorkspace: ($, { target }) => {
        if (target === "new") {
          const scoped = scopedNewThreadRoute(stateOf($.model, $.queries));
          if (scoped !== null) return $.run(Router.push(AppRoute, scoped).pipe(Command.asNoop));
          return $.evolve({
            commandPaletteOpen: true,
            paletteOpened: true,
            commandPaletteMode: "new-thread",
            commandPaletteQuery: null,
          });
        }
        const route =
          target === "pull-requests"
            ? AppRoute.PullRequests({ search: storedListSearch() })
            : target === "issues"
              ? AppRoute.Issues({ search: storedIssueSearch() })
              : target === "workflows"
                ? AppRoute.Workflows()
                : target === "wrapped"
                  ? AppRoute.Wrapped()
                  : AppRoute.Usage();
        return $.run(Router.push(AppRoute, route).pipe(Command.asNoop));
      },
      PressedEscapeOnPullRequests: ($) => $.run(BackInSession.make({})),
      HandledRequest: ($, { seq }) =>
        $.model.request?.seq === seq ? $.evolve({ request: null }) : $,
      PressedStartWithoutProject: ($) =>
        $.run(startWithoutProject(stateOf($.model, $.queries).scratchEnvironmentId)),
      // apps/web's brand links to `/`, which then replaces itself with the draft, so Back
      // returns to the page left. On the draft home would open, it does nothing.
      PressedBrandHome: ($) => {
        const route = $.model.route;
        const landing = mostRecentProject(stateOf($.model, $.queries));
        const draftProject =
          route._tag === "Draft"
            ? draftSessionProject(route.params.draftId)
            : route._tag === "NewThread"
              ? { environmentId: route.search.env, projectId: route.search.project }
              : null;
        if (
          route._tag === "Home" ||
          (landing !== null &&
            draftProject?.environmentId === landing.environmentId &&
            draftProject.projectId === landing.id)
        ) {
          return $;
        }
        return $.run(Router.push(AppRoute, AppRoute.Home()).pipe(Command.asNoop));
      },
      // apps/web's "Go home" replaces, so Back does not return to the page that failed.
      RequestedGoHome: ($) =>
        $.run(
          Router.replace(AppRoute, homeRoute(stateOf($.model, $.queries))).pipe(Command.asNoop),
        ),
      // apps/web's reopen: the panel shows the tab it took back, on its own page; a global page's
      // pull request or issue opens there. A navigation an unsaved draft stops is just not made:
      // the tab is already back in its panel, as apps/web's store holds it.
      ReopenedClosedView: ($, { view }) => {
        if (view === null) return $;
        const key = restoreKey(view);
        const step =
          key === null
            ? $
            : $.run(RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)));
        const destination = reopenDestination(view);
        return AppRoute.print(destination) === AppRoute.print($.model.route)
          ? step
          : step.run(Router.push(AppRoute, destination).pipe(Command.asNoop));
      },
      // apps/web's welcome onDone: a new thread in the project it imported, in place of the page.
      FinishedWelcome: ($, { project }) =>
        $.run(
          Router.replace(
            AppRoute,
            project === null
              ? homeRoute(stateOf($.model, $.queries))
              : AppRoute.NewThread({
                  search: { env: project.environmentId, project: project.projectId },
                }),
          ).pipe(Command.asNoop),
        ),
      RequestedCloseAppModal: ($) => $.run(CloseAppModal.make({})),
      SucceededCreateThread: ($, { thread }) =>
        $.run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop)),
      FailedCommand: ($, { message }) => $.evolve({ error: message }),
    },
    subscriptions: ({ model: plain, queries }) => {
      const model = stateOf(plain, queries);
      const keybindings = AsyncResult.isSuccess(queries.config)
        ? queries.config.value.keybindings
        : DEFAULT_RESOLVED_KEYBINDINGS;
      const panelKey = rightPanelKey(model);
      const terminalOpen = panelKey !== null && terminalOpenIn(panelStoresNow(), panelKey);
      const shownThread = activeThreadOf(model);
      // apps/web ChatView's scriptKeybindings: the open thread's scripts are its machine's.
      const threadConfig =
        shownThread === null
          ? undefined
          : queries.environmentConfigs.find(
              (entry) => entry.args.environmentId === shownThread.environmentId,
            )?.result;
      // Only the primary's config is not among `environmentConfigs`; it is `keybindings`.
      const scriptKeybindings =
        threadConfig === undefined ? keybindings : keybindingsOf(threadConfig);
      const shownProjectId =
        shownThread === null
          ? undefined
          : model.threads.find(
              (thread) =>
                thread.environmentId === shownThread.environmentId &&
                thread.id === shownThread.threadId,
            )?.projectId;
      const bootStage = bootStageOf(model);
      return [
        Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
        Subscription.make("boot-shell", bootStage, dismissBootShell),
        bootStage !== "done" &&
          Subscription.make("boot-shell-label", model.locale, (locale) =>
            labelBootShell(messagesFor(locale)(msg("Connecting to environment"))),
          ),
        // Each hidden kept view counts down from when it was hidden; showing it again restarts.
        ...model.keptThreadViews
          .filter(
            (ref) =>
              (shownThread === null || !sameThreadRef(ref, shownThread)) &&
              (model.lastActiveThread === null || !sameThreadRef(ref, model.lastActiveThread)) &&
              !sameThreadRef(ref, model.voiceOwnerThread),
          )
          .map((ref) =>
            Subscription.make("kept-thread-view-expiry", scopedThreadKey(ref), () =>
              Stream.fromEffect(
                Effect.as(
                  Effect.sleep(Duration.millis(KEPT_THREAD_VIEW_IDLE_MS)),
                  AppMessage.ExpiredKeptThreadView({ thread: ref }),
                ),
              ),
            ),
          ),
        // apps/web's PRIMARY_STARTUP_TIMEOUT_MS: the index waits for the primary at most 5 s.
        landsOnDraft(model.route) &&
          waitsForPrimary(model) &&
          Subscription.make("primary-startup-wait", "", () =>
            Stream.fromEffect(
              Effect.as(Effect.sleep("5 seconds"), AppMessage.ElapsedPrimaryStartupWait()),
            ),
          ),
        Subscription.make(
          "voice-owner-thread",
          Stream.unwrap(
            Effect.map(VoiceOwners, (owners) =>
              owners.owner.pipe(
                Stream.map((owner) =>
                  owner === null || owner.voice === "idle" ? null : owner.thread,
                ),
                Stream.changesWith(sameOwnerThread),
                Stream.map((thread) => AppMessage.ChangedVoiceOwnerThread({ thread })),
              ),
            ),
          ),
        ),
        Subscription.make(
          "agent-opened-devices",
          agentOpenedDevices.pipe(Stream.map((opened) => AppMessage.AgentOpenedDevice(opened))),
        ),
        rememberLastUsedProject(
          routeProjectOf(
            model.route,
            shownThread === null || shownProjectId === undefined
              ? null
              : { environmentId: shownThread.environmentId, projectId: shownProjectId },
            Option.getOrNull(primaryEnvironmentOf(model)),
          ),
        ),
        Subscription.make(
          "preview-forwarded-shortcuts",
          `${keybindingsKey(keybindings)}:${terminalOpen}`,
          () => forwardPreviewShortcuts(keybindings, terminalOpen),
        ),
        model.paintedRoute !== routeKeyOf(model.route) &&
          Subscription.make(
            `painted-route:${routeKeyOf(model.route)}`,
            Stream.fromEffect(afterTwoFrames).pipe(
              Stream.map(() => AppMessage.PaintedRoute({ key: routeKeyOf(model.route) })),
            ),
          ),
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
        appSignedIn(model.authState) &&
          Subscription.make(
            "operable-environments",
            Environments.operateGrants.pipe(
              Stream.map((granted) =>
                AppMessage.ChangedOperableEnvironments({
                  environmentIds: [...granted].flatMap(([id, operate]) => (operate ? [id] : [])),
                }),
              ),
            ),
          ),
        // apps/web's readRoutePanelsOpen: the shown thread's preview, which its right panel
        // publishes, or whether the Pull requests or Issues page's own panel is open.
        (() => {
          const thread = activeThreadOf(model);
          const route = model.route._tag;
          const id =
            thread !== null
              ? thread.threadId
              : route === "PullRequests" || route === "Issues"
                ? pagePanelShortcutId(route)
                : null;
          return (
            id !== null &&
            Subscription.make("route-shortcuts", id, (threadId) =>
              watchShortcutContext(threadId, (values) =>
                AppMessage.ChangedRouteShortcuts({ values }),
              ),
            )
          );
        })(),
        // The page's keys: one keydown listener per phase. History runs in the capture phase, before
        // a focused editor can consume its key, as in apps/web.
        HtmlSubscription.onDocument(
          "keydown",
          // The panel stores are read at the press: subscriptions have no `reads`.
          (press) =>
            shortcutOf(model, keybindings, press, "capture", panelStoresNow(), scriptKeybindings),
          {
            preventDefault: true,
            capture: true,
          },
        ),
        HtmlSubscription.onDocument(
          "keydown",
          (press) =>
            shortcutOf(model, keybindings, press, "bubble", panelStoresNow(), scriptKeybindings),
          {
            preventDefault: true,
          },
        ),
        HtmlSubscription.onMediaQuery("(max-width: 980px)", (sheet) =>
          AppMessage.ChangedPanelSheet({ sheet }),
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
        visitTracker(model),
        closeSidebarForPanel(model),
        unlistedThread(model),
        tagHiddenThread(model),
        movedThreadDrafts(model),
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
        appSignedIn(model.authState) &&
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
        panels: panelStoresOf(h.reads),
        keybindings: keybindingsOf(h.queries.config),
        // apps/web's DesktopHostRequestNotice: join requests show on the desktop only.
        hostRequestNotices: h.reads.desktop && h.reads.cloudConfigured,
        cloudConfigured: h.reads.cloudConfigured,
      };
      // Thread-scoped toasts show while their thread is the open one; a draft's is the thread it
      // starts as, as apps/web's useActiveThreadRefFromRoute.
      const activeThread =
        model.route._tag === "Draft"
          ? model.draftThread?.draftId === model.route.params.draftId
            ? model.draftThread.thread
            : null
          : activeThreadOf(model);
      const activeThreadScope = activeThread === null ? null : scopedThreadKey(activeThread);
      const animationMs = Option.match(AsyncResult.value(h.queries.clientSettings), {
        onNone: () => 0,
        onSome: (settings) => settings.panelAnimationDurationMs,
      });
      // apps/web's usePanelNavigationSuppression: off until the route's first frames painted.
      const panelAnimations = model.paintedRoute === routeKeyOf(model.route) ? animationMs : 0;
      return I18n(h, {
        key: "i18n",
        props: { locale: model.locale },
        // One element root keeps the view's service requirements a single inferred union.
        view: () =>
          ThreadTagFilter(h, {
            key: "thread-tag-filter",
            props: { filter: model.tagFilter },
            view: () =>
              Toast.Provider(h, {
                resolve: messagesFor(model.locale),
                leadingIcon: (toast) => {
                  if (toast.id === GITHUB_STAR_TOAST_ID) return starToastIcon(h, toast.type);
                  const ref = parseThreadToastId(toast.id);
                  return ref === null ? null : threadToastIcon(h, ref.kind);
                },
                onDismissed: (id) => {
                  if (id === GITHUB_STAR_TOAST_ID) {
                    return AppMessage.PressedGitHubStarPrompt({ choice: "dismiss" });
                  }
                  if (id.startsWith(HOST_REQUEST_TOAST_PREFIX)) {
                    return AppMessage.PressedHostRequestToast({ choice: "dismiss" });
                  }
                  const cloneProject = parseProjectCloneToastId(id);
                  if (cloneProject !== null) {
                    return AppMessage.PressedProjectCloneToast({
                      project: cloneProject,
                      choice: "closed",
                    });
                  }
                  const permissionEnvironment = parsePermissionNoticeToastId(id);
                  return permissionEnvironment === null
                    ? undefined
                    : AppMessage.PressedPermissionNotice({
                        environmentId: permissionEnvironment,
                        choice: "dismiss",
                      });
                },
                action: (toast) => {
                  if (toast.id === GITHUB_STAR_TOAST_ID) {
                    return starToastActions(messagesFor(model.locale), toast.type, (choice) =>
                      AppMessage.PressedGitHubStarPrompt({ choice }),
                    );
                  }
                  const cloneProject = parseProjectCloneToastId(toast.id);
                  if (cloneProject !== null) {
                    return projectCloneToastActions(
                      messagesFor(model.locale),
                      toast.type,
                      (choice) =>
                        AppMessage.PressedProjectCloneToast({ project: cloneProject, choice }),
                    );
                  }
                  const permissionEnvironment = parsePermissionNoticeToastId(toast.id);
                  if (permissionEnvironment !== null) {
                    return permissionNoticeActions(messagesFor(model.locale), (choice) =>
                      AppMessage.PressedPermissionNotice({
                        environmentId: permissionEnvironment,
                        choice,
                      }),
                    );
                  }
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
                  // apps/web's join-request toast opens its review dialog.
                  if (toast.id.startsWith(HOST_REQUEST_TOAST_PREFIX)) {
                    return {
                      label: messagesFor(model.locale)(
                        msg({
                          context: "verb, review a machine's request to join T3 Connect",
                        })`Review`,
                      ),
                      onPress: AppMessage.PressedHostRequestToast({ choice: "review" }),
                    };
                  }
                  if (toast.id === KEYBINDING_ISSUES_TOAST_ID) {
                    const config = Option.getOrNull(AsyncResult.value(h.queries.config));
                    return keybindingIssuesToastActions(
                      messagesFor(model.locale),
                      config !== null && config.availableEditors.length > 0,
                      (choice) => AppMessage.PressedKeybindingIssuesToast({ choice }),
                    );
                  }
                  // apps/web's raw audio hint opens Voice settings at its Raw audio row.
                  if (toast.id === RAW_AUDIO_HINT_TOAST_ID) {
                    return {
                      label: messagesFor(model.locale)(msg("Voice settings")),
                      onPress: AppMessage.RequestedSettingsSection({
                        section: "voice",
                        targetId: "voice-raw-audio",
                      }),
                    };
                  }
                  // apps/web's disconnected-destination toast opens Voice settings at "Transcribe with".
                  if (toast.id === VOICE_DESTINATION_DISCONNECTED_TOAST_ID) {
                    return {
                      label: messagesFor(model.locale)(msg("Voice settings")),
                      onPress: AppMessage.RequestedSettingsSection({
                        section: "voice",
                        targetId: "voice-transcription-destination",
                      }),
                    };
                  }
                  // apps/web's queued-skill toast: keep it queued, or stop the turn to send it.
                  if (parseQueuedSkillRestartToastId(toast.id) !== null) {
                    const m = messagesFor(model.locale);
                    return [
                      {
                        label: m(msg("Keep queued")),
                        onPress: AppMessage.PressedQueuedSkillRestart({
                          toastId: toast.id,
                          send: false,
                        }),
                      },
                      {
                        label: m(msg("Stop turn and send")),
                        onPress: AppMessage.PressedQueuedSkillRestart({
                          toastId: toast.id,
                          send: true,
                        }),
                      },
                    ];
                  }
                  // apps/web's linkedPrompt toast offers to replace the thread's draft.
                  const linkedThreadKey = parseLinkedPromptReadyToastId(toast.id);
                  if (linkedThreadKey !== null) {
                    return {
                      label: messagesFor(model.locale)(msg("Replace draft")),
                      onPress: AppMessage.PressedReplaceLinkedDraft({ threadKey: linkedThreadKey }),
                    };
                  }
                  // apps/web's failed Sharing & access save offers to save it again.
                  if (isAccessSettingRetryToastId(toast.id)) {
                    return {
                      label: messagesFor(model.locale)(msg("Try again")),
                      onPress: AppMessage.PressedAccessSettingRetry({ toastId: toast.id }),
                    };
                  }
                  const notSentDraft = parseDraftNotSentToastId(toast.id);
                  if (notSentDraft !== null) {
                    return {
                      label: messagesFor(model.locale)(msg("Open draft")),
                      onPress: AppMessage.PressedOpenDraftToast({ draftId: notSentDraft }),
                    };
                  }
                  if (parseOpenLinkToastId(toast.id) !== null) {
                    return {
                      label: messagesFor(model.locale)(msg("Open link")),
                      onPress: AppMessage.PressedToastLink({ toastId: toast.id }),
                    };
                  }
                  const ref = parseThreadToastId(toast.id);
                  return ref === null
                    ? null
                    : {
                        label: messagesFor(model.locale)(msg("Open thread")),
                        // apps/web: a thread in its own window is raised there.
                        onPress:
                          threadPopoutOf(model, ref.thread) !== undefined
                            ? AppMessage.PressedShowThreadPopout({ thread: ref.thread })
                            : ref.sideChatOf !== undefined
                              ? AppMessage.RequestedOpenSideChat({
                                  thread: ref.thread,
                                  parentThreadId: ref.sideChatOf,
                                })
                              : AppMessage.SelectedThread({ thread: ref.thread }),
                      };
                },
                children: (toasts, expanded) => [
                  Toast.ScopedOwner(h, {
                    props: { scope: activeThreadScope, toasts, expanded },
                    view: () =>
                      h.div
                        .class("contents")
                        // apps/web AppSidebarLayout's panel animation switch and duration; the
                        // classes that animate also check reduced motion.
                        .attr("data-panel-animations", panelAnimations > 0 ? "true" : "false")
                        .style({ "--panel-animation-duration": `${panelAnimations}ms` })
                        .children(
                          AppView(h, model),
                          Toast.ForwardedRelay(h, {}),
                          // apps/web masks every route, the guest and pairing pages included.
                          model.broadcastMode &&
                            h.div
                              .key("broadcast-mode")
                              .attr("hidden", "")
                              .onMount(MaskBroadcastText({})),
                        ),
                  }),
                  ToasterRelay(h, {}),
                ],
              }),
          }),
      });
    },
  })
  .pipe(
    Component.provide(CheckAuth.layer),
    Component.provide([OpenWelcomeOnFirstRun.layer, CloseAppModal.layer]),
    Component.provide(
      Layer.mergeAll(MoveWorkspaceFocus.layer, LeavePreviewTab.layer).pipe(
        Layer.provideMerge(WorkspaceFocus.layer),
      ),
    ),
    Component.provide([
      CreateThread.layer,
      ReopenClosedView.layer,
      QueueAgentDevice.layer,
      OpenAskDraft.layer,
      PairFromWebLink.layer,
      OpenWebLinkInBrowser.layer,
    ]),
    Component.provide([
      RunThreadAction.layer,
      DeleteThread.layer,
      ConfirmUnpinThread.layer,
      RevealDesktopWindow.layer,
    ]),
    Component.provide([ForkThread.layer, MoveThreadToMachine.layer]),
    Component.provide([UpdateTheme.layer, SetBoringSidebar.layer]),
    Component.provide(LaunchCheckoutThread.layer),
    Component.provide(BackInSession.layer),
    // App-wide, so leaving the page doesn't cancel a slow list read; nothing fetches until a
    // page asks.
    Component.provide(ListPullRequests.layer),
    Component.provide(ListPullRequestPartitions.layer),
    Component.provide(RestoredPullRequestList.layer),
    Component.provide(ListIssues.layer),
    Component.provide(RunAccessAction.layer),
    Component.provide([PasteAsText.layer, CopyReference.layer]),
    Component.provide(OpenLocalWorkspace.layer),
    Component.provide(Router.Forward.layer),
    Component.provide([OpenToastLink.layer, Router.Back.layer]),
    Component.provide([
      Confirmations.layer,
      ImageLightbox.layer,
      Toaster.layer,
      // The keybindings warning's buttons post their toasts through the forwarding.
      Layer.mergeAll(OpenKeybindingsFile.layer, CloseKeybindingIssuesToast.layer).pipe(
        Layer.provideMerge(Toast.forwardingLayer),
      ),
      // App-wide, so the composer's sends, the prompt and App's toast buttons share one instance.
      ChooseStarPromptAction.layer.pipe(
        Layer.provideMerge(GitHubStarPromptService.layer),
        Layer.provideMerge(PromptsSent.layer),
      ),
      ChoosePermissionNoticeAction.layer.pipe(
        Layer.provideMerge(PermissionUpdateNoticesService.layer),
      ),
      ChooseProjectCloneAction.layer.pipe(Layer.provideMerge(ProjectCloneToastsService.layer)),
      RetryAccessSetting.layer.pipe(Layer.provideMerge(AccessSettingSaves.layer)),
      LegacyThreadMigration.layer,
    ]),
    Component.provide(
      Layer.mergeAll(LiveShells.layer, LiveServerConfig.layer, LiveClientSettings.layer),
    ),
  );

const threadPopoutOf = (model: Pick<AppModel, "threadPopouts">, thread: ScopedThreadRef) =>
  model.threadPopouts.find((item) => sameThreadRef(item.thread, thread));

/** A picker open in a closing pop-out's window closes with it, as apps/web's DialogWindow. */
const paletteLeavingPopout = (model: AppModel, thread: ScopedThreadRef) => {
  const popout = palettePopoutOf(model);
  if (popout === null || !sameThreadRef(popout, thread)) return {};
  return paletteOpenInPopout(model)
    ? {
        commandPalettePopout: null,
        commandPaletteOpen: false,
        commandPaletteMode: "command" as const,
        commandPaletteWorkspaceFolder: null,
        commandPaletteMoveThread: null,
        commandPaletteQuery: null,
      }
    : { commandPalettePopout: null };
};

/** "Continue without project" in a closing pop-out's window is cancelled with it, as DialogWindow. */
const dialogLeavingPopout = (model: AppModel, thread: ScopedThreadRef) => ({
  ...(workspaceDialogInPopout(model) &&
  model.threadWorkspaceDialog !== null &&
  sameThreadRef(model.threadWorkspaceDialog, thread)
    ? { threadWorkspaceDialog: null, threadWorkspaceDialogInPopout: false }
    : {}),
  ...(handoffDialogInPopout(model) &&
  model.threadHandoffDialog !== null &&
  sameThreadRef(model.threadHandoffDialog, thread)
    ? { threadHandoffDialog: null, threadHandoffDialogInPopout: false }
    : {}),
});

/** Archived, or deleted: no longer listed by its environment's loaded thread list. */
const threadLeftShells = (
  state: AppState,
  shells: Component.KeyedResults<typeof LiveShells>,
  thread: ScopedThreadRef,
) =>
  state.archivedThreads.some((item) => sameThreadRef(threadRefOf(item), thread)) ||
  (shells.some(
    (entry) =>
      entry.args.environmentId === thread.environmentId && AsyncResult.isSuccess(entry.result),
  ) &&
    !state.threads.some((item) => sameThreadRef(threadRefOf(item), thread)));

const sameOwnerThread = (a: ScopedThreadRef | null, b: ScopedThreadRef | null) =>
  a === b || sameThreadRef(a, b);

/** The newest kept views, and the one a dictation records into even when it is older. */
const keepVoiceOwnerView = (
  views: ReadonlyArray<ScopedThreadRef>,
  owner: ScopedThreadRef | null,
) => {
  const kept = views.slice(0, KEPT_THREAD_VIEWS);
  const ownerView = views.find((view) => sameThreadRef(view, owner));
  return ownerView === undefined || kept.includes(ownerView)
    ? kept
    : [...kept.slice(0, KEPT_THREAD_VIEWS - 1), ownerView];
};

/** The app with its domain: one live instance of every service, built while the app is mounted. */
export const App = AppNoDeps.pipe(Component.provide(Layers.layer));

/**
 * What the host provides above the mount. App reads shared Atoms on its first render, before its
 * own Layers are ready, so the registry the services share can't live in the domain Layer. The
 * HoverGroup makes every tooltip and hover card in the app one shared popup.
 */
export const appHostLayer = Layer.mergeAll(AtomRegistry.layer, HoverGroup.layer);
