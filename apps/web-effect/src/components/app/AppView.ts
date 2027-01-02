import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import type * as Html from "effect/ui/html/Html";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentMachineKind,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import type { PaletteLinkedThreads } from "../sidebar/sidebarSchema.ts";
import {
  DEV_REPLAY_PROVIDER,
  LINK_HERE,
  type ProjectItem,
  projectRefOf,
  sameProjectRef,
  sameThreadRef,
  type TagFilter,
  tagFilterShowsLinked,
  threadRefOf,
} from "../../model.ts";

import { MessageSquareDashed, Plus } from "lucide";
import { Button, Empty, Spinner, Tooltip } from "../../ui/index.ts";
import { LucideIcon } from "../../ui/Lucide.ts";
import { workspaceAreaAttrs } from "./workspaceFocus.ts";
import { heldPromptLinkOf } from "../promptLinks/hostedPromptLink.ts";
import { ConfirmationsRelay } from "../../ui/Confirmations.ts";
import { ImageLightboxRelay } from "../../ui/ImageLightbox.ts";
import { ConnectionBanner } from "../auth/ConnectionBanner.ts";
import { PairingScreen } from "../PairingScreen.ts";
import { Sidebar } from "../Sidebar.ts";
import { SidebarToggle, sidebarToggleTitle } from "../sidebar/sidebarVisuals.ts";
import { scopedProjectMembers } from "../sidebar/appsWebSidebar.ts";
import { AppRoute, SettingsSectionId } from "../../routes.ts";
import * as Schema from "effect/Schema";
import type { ThreadViewEvents, ThreadViewProps } from "../ThreadView.ts";
import { ThreadWorkspaceDialog } from "../thread/threadWorkspace.ts";
import {
  ThreadHandoffDialog,
  type ThreadHandoffDialogEvents,
  type ThreadHandoffDialogProps,
} from "../thread/ThreadHandoff.ts";
import { AppMessage } from "./appSchema.ts";
import { newThreadFallbacks, threadedProjects } from "./newThreadProject.ts";
import {
  type AppState,
  groupedShells,
  shellArgs,
  sidebarShells,
  wrappedYearOf,
} from "./appShells.ts";
import { ThreadNotifications } from "./ThreadNotifications.ts";
import { GitHubStarPrompt } from "./GitHubStarPrompt.ts";
import { PermissionUpdateNotices } from "./PermissionUpdateNotices.ts";
import { KeybindingIssuesToast } from "./KeybindingIssuesToast.ts";
import { AccessSettingSaves } from "./AccessSettingSaves.ts";
import { ProjectCloneToasts } from "./ProjectCloneToasts.ts";
import { LegacyThreadMigrationToast } from "./LegacyThreadMigrationToast.ts";
import { draftSessionProject } from "../sidebar/draftSessions.ts";
import { issueCopyTarget, pullRequestCopyTarget } from "../../lib/copyReference.ts";
import { keptDiffSelection, panelSurfaceCopy, rightPanelFrontSurface } from "../panel/panelCopy.ts";
import { AppearanceShortcut } from "./AppearanceShortcut.ts";
import { ThreadViews } from "./ThreadViews.ts";
import { ThreadPopoutWindow, type ThreadPopoutResult } from "./threadPopout.ts";
import type { CommandPaletteEvents, CommandPaletteProps } from "../palette/commandPaletteSchema.ts";
import {
  type PoppedOutThreadAction,
  PoppedOutThreadState,
} from "../thread/PoppedOutThreadState.ts";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import {
  activeThreadOf,
  expectedPullRequestHosts,
  homeEnvironmentOf,
  type PanelStores,
  paletteOpenInPopout,
  handoffDialogInPopout,
  workspaceDialogInPopout,
  palettePopoutOf,
  rightPanelOpenIn,
  rightPanelOpenedIn,
  tagFilterRoute,
  terminalOpenIn,
  terminalOpenedIn,
  threadContextOf,
} from "./appState.ts";
import { environmentUnreachable } from "./appRouting.ts";
import {
  historyProjectKeyOf,
  projectDisplayTitle,
  scratchProjectLabel,
  projectMachineIds,
  showsProjectMachine,
} from "../../lib/projectGroups.ts";
import { type EnvironmentEntry, environmentDisplayLabel } from "../../services/Environments.ts";
import { isElectron } from "../../lib/desktop.ts";
import { promptLinkSearch } from "../promptLinks/promptLinkSearch.ts";
import type { AskDraft } from "../pullRequest/pullRequestHandoff.ts";
import { APP_NAME } from "../../lib/appName.ts";

/** A linked-thread route's environment, `LINK_HERE` being the primary until App resolves it. */
/**
 * apps/web's palette copy row for the open thread's right-panel tab in front, from the panel
 * DiffView saved, or on the Pull Requests and Issues pages their panel's link. A browser tab's
 * row is the palette's own (`panelPreviewOf`), which reads its live page.
 */
const panelCopyOf = (
  model: AppState & { readonly panels: PanelStores },
  thread: ScopedThreadRef | null,
  m: ReturnType<typeof messagesFor>,
) => {
  const pageCopy = model.pageCopy;
  if (pageCopy !== null && pageCopy.page === model.route._tag) {
    const target =
      pageCopy.page === "Issues"
        ? issueCopyTarget(pageCopy.url, m)
        : pullRequestCopyTarget(pageCopy.url, m);
    return {
      title: target.paletteTitle,
      description: target.description,
      keywords: target.keywords,
    };
  }
  if (thread === null || !rightPanelOpenIn(model.panels, scopedThreadKey(thread))) return null;
  const surface = rightPanelFrontSurface(model.panels.rightPanel, scopedThreadKey(thread));
  if (surface === null || surface.kind === "preview") return null;
  const context = threadContextOf(model, thread);
  const cwd = context.item?.worktreePath ?? context.project?.workspaceRoot ?? "";
  const copy = panelSurfaceCopy(
    surface,
    {
      previewUrl: null,
      sideChatTitle:
        surface.kind === "thread"
          ? (model.threads.find((candidate) => candidate.id === surface.path)?.title ?? "")
          : "",
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      cwd,
      diffSelection:
        surface.kind === "diff" ? keptDiffSelection(thread.environmentId, thread.threadId) : null,
    },
    m,
  );
  if (copy === null) return null;
  const target =
    copy !== "wait"
      ? copy
      : surface.kind === "issue"
        ? issueCopyTarget("", m)
        : pullRequestCopyTarget("", m);
  return { title: target.paletteTitle, description: target.description, keywords: target.keywords };
};

/** The side chat in front of the open thread's right panel, shown in the main window. */
const shownSideChatOf = (
  model: AppState & { readonly panels: PanelStores },
  thread: ScopedThreadRef | null,
): ScopedThreadRef | null => {
  if (thread === null || model.threadPopouts.some((item) => sameThreadRef(item.thread, thread)))
    return null;
  const key = scopedThreadKey(thread);
  if (!rightPanelOpenIn(model.panels, key)) return null;
  const surface = rightPanelFrontSurface(model.panels.rightPanel, key);
  return surface?.kind === "thread"
    ? { environmentId: thread.environmentId, threadId: surface.path }
    : null;
};

/** The open thread's browser tab in front of its right panel, whose page the palette reads. */
const panelPreviewOf = (
  model: AppState & { readonly panels: PanelStores },
  thread: ScopedThreadRef | null,
) => {
  if (thread === null || !rightPanelOpenIn(model.panels, scopedThreadKey(thread))) return null;
  const surface = rightPanelFrontSurface(model.panels.rightPanel, scopedThreadKey(thread));
  return surface?.kind === "preview"
    ? { environmentId: thread.environmentId, threadId: thread.threadId, tabId: surface.path }
    : null;
};

/** The project whose new-thread draft is open, as apps/web's isViewingProjectDraft. */
const draftProjectOf = (route: AppRoute) =>
  route._tag === "Draft" ? draftSessionProject(route.params.draftId) : null;

const hereOr = (environmentId: EnvironmentId | typeof LINK_HERE, primaryId: EnvironmentId) =>
  environmentId === LINK_HERE ? primaryId : environmentId;

// Pages most visits never open load as their own chunks; the import() is Component.lazy's API.
const SshPasswordPromptDialog = Component.lazy("SshPasswordPromptDialog", () =>
  import("../desktop/SshPasswordPromptDialog.ts").then((module) => module.SshPasswordPromptDialog),
);
const DesktopWindowChrome = Component.lazy("DesktopWindowChrome", () =>
  import("./DesktopWindowChrome.ts").then((module) => module.DesktopWindowChrome),
);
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

const WrappedView = Component.lazy("WrappedView", () =>
  import("../WrappedView.ts").then((module) => module.WrappedView),
);

const HostedPairingView = Component.lazy("HostedPairingView", () =>
  import("../auth/HostedPairingView.ts").then((module) => module.HostedPairingView),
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

const NewThreadLinkView = Component.lazy("NewThreadLinkView", () =>
  import("../promptLinks/NewThreadLinkView.ts").then((module) => module.NewThreadLinkView),
);

// The palette and its settings search load on its first open; App keeps it mounted after that,
// so it keeps its state and its close transition.
const CommandPalette = Component.lazy("CommandPalette", () =>
  import("../CommandPalette.ts").then((module) => module.CommandPalette),
);

// "Use T3 Code in another app (MCP)" from the palette, as its own chunk.
const UseInAnotherAppDialog = Component.lazy("UseInAnotherAppDialog", () =>
  import("../settings/IntegrationsSettings.ts").then((module) => module.UseInAnotherAppDialog),
);

// The hosted app's question before it opens a prompt link.
const HostedPromptLinkLanding = Component.lazy("HostedPromptLinkLanding", () =>
  import("../promptLinks/HostedPromptLinkLanding.ts").then(
    (module) => module.HostedPromptLinkLanding,
  ),
);

// The hosted app's home before any computer is added.
const HostedEmptyState = Component.lazy("HostedEmptyState", () =>
  import("./HostedEmptyState.ts").then((module) => module.HostedEmptyState),
);

// The hosted app's T3 Connect pages: CLI sign-in and agent approval.
const ConnectCliAuthView = Component.lazy("ConnectCliAuthView", () =>
  import("../cloud/ConnectCliAuthView.ts").then((module) => module.ConnectCliAuthView),
);
const ApproveAgentView = Component.lazy("ApproveAgentView", () =>
  import("../auth/ApproveAgentView.ts").then((module) => module.ApproveAgentView),
);

// T3 Connect's root dialogs and device-approval notices, each its own chunk.
const VoiceOwnerIndicator = Component.lazy("VoiceOwnerIndicator", () =>
  import("../composer/VoiceOwnerIndicator.ts").then((module) => module.VoiceOwnerIndicator),
);
const T3ConnectGlobalDialogs = Component.lazy("T3ConnectGlobalDialogs", () =>
  import("../cloud/T3ConnectGlobalDialogs.ts").then((module) => module.T3ConnectGlobalDialogs),
);
const ConnectDeviceNotices = Component.lazy("ConnectDeviceNotices", () =>
  import("./ConnectDeviceNotices.ts").then((module) => module.ConnectDeviceNotices),
);
const HostRequestNotice = Component.lazy("HostRequestNotice", () =>
  import("../cloud/HostRequestNotice.ts").then((module) => module.HostRequestNotice),
);

type LinkedRows = typeof PaletteLinkedThreads.Type;
/** The threads open in their own windows on `environmentId`, only while one is out. */
const poppedOutIn = (model: Pick<AppState, "threadPopouts">, environmentId: EnvironmentId) => {
  const threads = model.threadPopouts.flatMap((item) =>
    item.thread.environmentId === environmentId ? [item.thread.threadId] : [],
  );
  return threads.length === 0 ? {} : { poppedOutThreads: threads };
};

const poppedOutMessageOf = (thread: ScopedThreadRef, action: PoppedOutThreadAction) =>
  action === "bringBack"
    ? AppMessage.RequestedThreadPopout({ thread, open: false })
    : AppMessage.PressedShowThreadPopout({ thread });

const visibleLinked = new WeakMap<TagFilter, WeakMap<LinkedRows, LinkedRows>>();

/**
 * apps/web's palette drops linked threads hidden since it opened (visibleLinkedThreads); the
 * same list while the filter and rows are unchanged, so the palette's groups hold.
 */
function visibleLinkedRows(rows: LinkedRows, filter: TagFilter | null): LinkedRows {
  if (filter === null) return rows;
  let byRows = visibleLinked.get(filter);
  if (byRows === undefined) visibleLinked.set(filter, (byRows = new WeakMap()));
  let shown = byRows.get(rows);
  if (shown === undefined) {
    shown = rows.filter((row) => tagFilterShowsLinked(filter, row.thread));
    byRows.set(rows, shown);
  }
  return shown;
}

export function AppView(
  h: Html.H<AppMessage>,
  model: AppState & {
    readonly sidebarOpen: boolean;
    readonly panels: PanelStores;
    readonly keybindings: ResolvedKeybindingsConfig;
    readonly hostRequestNotices: boolean;
    readonly cloudConfigured: boolean;
  },
) {
  const m = messagesFor(model.locale);
  // apps/web's hosted-pairing gate: it needs no session on this origin, so it comes first.
  if (model.route._tag === "Pair" && model.route.search.host !== undefined) {
    return HostedPairingView(h, { fallback: pageFallback(h, m) });
  }
  if (model.authState === "checking") {
    return h.div
      .class("flex h-full w-full items-center justify-center text-xs text-muted-foreground")
      .children(m(msg("Connecting to T3 Code server…")));
  }

  if (model.route._tag === "Guest") {
    return h.div.class("contents").children(
      GuestView(h, {
        fallback: pageFallback(h, m),
        props: { theme: model.theme, broadcasting: model.broadcastMode },
      }),
      ImageLightboxRelay(h, {}),
    );
  }

  if (model.route._tag === "ConnectAgent") {
    return ConnectAgentView(h, { fallback: pageFallback(h, m) });
  }

  if (model.route._tag === "ConnectCli")
    return ConnectCliAuthView(h, { fallback: pageFallback(h, m) });
  if (model.route._tag === "ApproveAgent") {
    const { environment, ...request } = model.route.search;
    return ApproveAgentView(h, {
      fallback: pageFallback(h, m),
      props: { environmentId: environment ?? null, request },
    });
  }

  // apps/web handles a hosted prompt link before onboarding could lose it.
  const heldLink = heldPromptLinkOf(model);
  if (heldLink !== null) {
    const canContinue = model.environmentsReady && model.environments.length > 0;
    // A remembered "Continue here" waits for the saved computers instead of asking again.
    if (model.promptLinkOpener === "browser" && (canContinue || !model.environmentsReady)) {
      return h.div.class("hidden");
    }
    return HostedPromptLinkLanding(h, {
      key: `hosted-prompt-link:${heldLink.href}`,
      fallback: pageFallback(h, m),
      props: {
        appPath: heldLink.appPath,
        canContinue,
        opener: model.promptLinkOpener,
      },
      onEmit: (event) =>
        event._tag === "ChangedOpener"
          ? AppMessage.ChangedPromptLinkOpener({ opener: event.opener })
          : AppMessage.ContinuedPromptLinkHere(),
    });
  }

  if (model.authState === "needs-pairing") {
    return PairingScreen(h, {
      props: {
        reason: m(model.authReason || msg("Authentication required")),
        ...(model.pairingError === null ? {} : { initialError: m(model.pairingError) }),
      },
      onEmit: (event) => (event._tag === "Paired" ? AppMessage.PairedPairingScreen() : undefined),
    });
  }

  // apps/web renders onboarding full-page, outside the app shell.
  if (model.route._tag === "Welcome") {
    // apps/web mounts its app hosts on Welcome too, so signing in there opens the Connect wizard.
    return h.div.class("contents").children(
      WelcomeView(h, {
        fallback: pageFallback(h, m),
        props: {
          keybindings: model.keybindings,
          primaryEnvironmentId:
            model.environments.find((env) => env.primary)?.environmentId ?? null,
          environmentIds: model.environments.map((env) => env.environmentId),
          setupInstanceId: model.route.search.setup ?? null,
        },
        onEmit: (event) =>
          event._tag === "Finished"
            ? AppMessage.FinishedWelcome({ project: event.project })
            : AppMessage.RequestedRoute({
                route: AppRoute.SettingsSection({
                  params: { section: "providers" },
                  search:
                    event.instanceId === undefined
                      ? {}
                      : {
                          instanceId: event.instanceId,
                          ...(event.environmentId === null
                            ? {}
                            : { environmentId: event.environmentId }),
                        },
                }),
              }),
      }),
      hasCloudPublicConfig()
        ? T3ConnectGlobalDialogs(h, { key: "t3-connect-dialogs", props: {} })
        : null,
    );
  }

  const activeThread = activeThreadOf(model);
  const phoneOverlay = model.narrow === true && model.overlayOpen;
  const primaryEnvironment = model.environments.find((env) => env.primary);
  const primaryId = primaryEnvironment?.environmentId ?? null;
  // A page's chosen environment falls back to the primary while it is not connected.
  const connectedOr = (environmentId: EnvironmentId | null | undefined) =>
    model.environments.some(
      (env) => env.environmentId === environmentId && env.phase === "connected",
    )
      ? (environmentId ?? null)
      : null;
  // apps/web's settings scope keeps a saved environment while it is offline.
  const settingsEnvironmentId = model.environments.some(
    (env) => env.environmentId === model.settingsEnvironmentId,
  )
    ? model.settingsEnvironmentId
    : null;
  const workflowsEnvironmentOf = (environmentId: EnvironmentId | undefined) =>
    connectedOr(environmentId) ?? primaryId ?? connectedEnvironments[0]?.environmentId ?? null;
  // The environments a page can switch to.
  const connectedEnvironments = model.environments
    .filter((env) => env.primary || env.phase === "connected")
    .map((env) => ({
      environmentId: env.environmentId,
      label: env.label,
      ...(env.pinned === true ? { pinned: true } : {}),
    }));
  // apps/web's useEnvironments order, which Usage and the settings scope list: the registry's
  // catalog order, pinned ones first.
  const catalogOrdered = (environments: ReadonlyArray<EnvironmentEntry>) =>
    orderPinnedEnvironmentsFirst(
      environments.toSorted(
        (a, b) =>
          (a.catalogOrder ?? Number.MAX_SAFE_INTEGER) - (b.catalogOrder ?? Number.MAX_SAFE_INTEGER),
      ),
      (env) => env.pinned === true,
    );
  // apps/web's Usage lists every saved environment; offline ones say they are not connected.
  const usageEnvironments = catalogOrdered(model.environments).map((env) => ({
    environmentId: env.environmentId,
    label: env.label,
    ...(env.pinned === true ? { pinned: true } : {}),
    ...(env.primary || env.phase === "connected" ? {} : { offline: true }),
  }));
  // The new-thread picker tells two same-named environments apart by their address.
  const draftEnvironments = model.environments
    .filter((env) => env.primary || env.phase === "connected")
    .map((env) => {
      const machine = model.environmentMachines.get(env.environmentId);
      return {
        environmentId: env.environmentId,
        label: env.label,
        address: env.address,
        ...(machine === undefined ? {} : { machine }),
        ...(env.pinned === true ? { pinned: true } : {}),
      };
    });
  // Sidebar and palette show one row per project group, so a repository on two machines is one.
  const { rows } = groupedShells(model.shells, model.projectGrouping, primaryId);
  // apps/web's environment filter hides its machines' projects and threads from the sidebar only.
  const sidebarShown = sidebarShells(model.shells, model.excludedEnvironmentIds);
  const sidebarRows = groupedShells(sidebarShown, model.projectGrouping, primaryId).rows;
  const modelOptionsFor = (environmentId: EnvironmentId) =>
    environmentId === primaryId
      ? model.modelOptions
      : (model.environmentModels.get(environmentId) ?? []);
  // Settings and Usage open over the last thread, as apps/web's dialogs do.
  const overlaid =
    model.route._tag === "Settings" ||
    model.route._tag === "SettingsSection" ||
    model.route._tag === "Usage";
  const firstThread = model.threads[0];
  const lastThread =
    model.lastActiveThread !== null && tagFilterRoute(model, model.lastActiveThread) === "open"
      ? model.lastActiveThread
      : null;
  const shownThread: ScopedThreadRef | null =
    activeThread ??
    (overlaid
      ? (lastThread ?? (firstThread === undefined ? null : threadRefOf(firstThread)))
      : null);
  const unreachable =
    activeThread !== null &&
    environmentUnreachable(model.environments, activeThread, model.unlistedThread);
  // apps/web ThreadLoadFailedState: a thread the shells don't list whose own load failed.
  const loadFailure =
    activeThread !== null &&
    model.unlistedThread?.status === "failed" &&
    model.unlistedThread.environmentId === activeThread.environmentId &&
    model.unlistedThread.threadId === activeThread.threadId
      ? model.unlistedThread.error
      : null;

  const projectOf = (ref: ScopedProjectRef) =>
    model.projects.find((p) => sameProjectRef(projectRefOf(p), ref));
  const launchMessage = (project: ScopedProjectRef, prompt: string, draft?: AskDraft) => {
    if (draft !== undefined) return AppMessage.RequestedOpenAskDraft({ project, prompt, draft });
    const proj = projectOf(project);
    const fallbackOpt = model.modelOptions[0];
    return AppMessage.RequestedLaunchThread({
      project,
      provider: proj?.defaultProvider ?? fallbackOpt?.provider ?? DEV_REPLAY_PROVIDER,
      model: proj?.defaultModel ?? fallbackOpt?.model ?? "showcase",
      prompt,
    });
  };

  // One view per thread: a thread in its own window has its chat there.
  const poppedOut = (ref: ScopedThreadRef) =>
    model.threadPopouts.some((item) => sameThreadRef(item.thread, ref));
  const shownPoppedOut = shownThread !== null && poppedOut(shownThread);
  // The shown thread first, then the recent ones App keeps bound.
  // A thread the tag filter hides is never mounted, shown or kept.
  // Until the environments load, a primary thread would bind as a remote one, then remount.
  const threadViewRefs: ReadonlyArray<ScopedThreadRef> = !model.environmentsReady
    ? []
    : [
        ...(shownThread === null ||
        unreachable ||
        loadFailure !== null ||
        shownPoppedOut ||
        tagFilterRoute(model, shownThread) !== "open"
          ? []
          : [shownThread]),
        ...model.keptThreadViews.filter(
          (ref) =>
            (shownThread === null || !sameThreadRef(ref, shownThread)) &&
            !poppedOut(ref) &&
            (model.tagFilter === null || tagFilterRoute(model, ref) === "open"),
        ),
      ];
  const request = model.request;
  const listFind = (page: "PullRequests" | "Issues") =>
    request?.ask._tag === "FindInList" && request.ask.page === page ? request.seq : null;
  // apps/web's useAddProjectTargets before the session's clone permission, which the strip reads:
  // connected machines without the project, for a project with a git remote.
  const addToMachineOf = (project: ProjectItem) => {
    if (!project.repositoryIdentity?.locator.remoteUrl) return null;
    const holding = projectMachineIds(project, model.projects, model.projectGrouping);
    const candidates = draftEnvironments
      .flatMap((env) =>
        holding.has(env.environmentId) || env.machine === undefined
          ? []
          : [
              {
                environmentId: env.environmentId,
                label: environmentDisplayLabel(env, draftEnvironments),
                machine: env.machine,
                pinned: env.pinned === true,
              },
            ],
      )
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          a.label.localeCompare(b.label) ||
          a.environmentId.localeCompare(b.environmentId),
      )
      .map(({ pinned: _pinned, ...target }) => target);
    if (candidates.length === 0) return null;
    const source = model.environments.find((env) => env.environmentId === project.environmentId);
    return {
      project,
      source: {
        label: source?.label ?? project.environmentId,
        kind: model.environmentMachines.get(project.environmentId) ?? "server",
      },
      candidates,
    };
  };
  const stripMachineOf = (project: ProjectItem) => {
    if (!showsProjectMachine(project, model.projects, model.projectGrouping, primaryId)) {
      return null;
    }
    const kind = model.environmentMachines.get(project.environmentId);
    return {
      label:
        model.environments.find((env) => env.environmentId === project.environmentId)?.label ??
        project.environmentId,
      ...(kind === undefined ? {} : { kind }),
    };
  };
  // apps/web's primaryServerKeybindingsAtom: every thread's app shortcuts follow this machine.
  const keymapEnvironmentId = Option.getOrUndefined(homeEnvironmentOf(model));
  const threadViewPropsOf = (ref: ScopedThreadRef): ThreadViewProps => {
    const key = scopedThreadKey(ref);
    const context = threadContextOf(model, ref);
    const project = context.project;
    // Until a paged-out thread's own load names its project, nothing borrows another's checkout.
    const resolved = context.item !== null || context.unlisted?.status === "ready";
    const environment =
      ref.environmentId === primaryId
        ? undefined
        : model.environments.find((env) => env.environmentId === ref.environmentId);
    const item = context.item;
    // apps/web: the From badge names the delegating environment as it is called now.
    const delegatedFromLabel =
      item?.linkOrigin == null || item.delegatedFromEnvironmentId === undefined
        ? undefined
        : model.environments.find((env) => env.environmentId === item.delegatedFromEnvironmentId)
            ?.label;
    return {
      threadId: ref.threadId,
      environmentId: ref.environmentId,
      ...(keymapEnvironmentId === undefined ? {} : { homeEnvironmentId: keymapEnvironmentId }),
      fallbackThread:
        item === null || delegatedFromLabel === undefined
          ? item
          : { ...item, linkOrigin: delegatedFromLabel },
      projectTitle:
        project === null
          ? resolved
            ? m(msg("No project"))
            : ""
          : // apps/web ChatHeader: a scratch project the user has not renamed reads as "No project".
            (scratchProjectLabel(project, model.scratchRoots.get(project.environmentId), m) ??
            projectDisplayTitle(project, model.projects, model.projectGrouping)),
      ...(project === null
        ? {}
        : { historyProjectKey: historyProjectKeyOf(project, model.projectGrouping) }),
      environmentLabel: environment?.label ?? model.serverSummary?.environmentLabel,
      ...(project === null
        ? {}
        : {
            contextStrip: {
              machine: stripMachineOf(project),
              addToMachine: addToMachineOf(project),
            },
          }),
      cwd: project?.workspaceRoot ?? (resolved ? (model.serverSummary?.cwd ?? "") : ""),
      ...(project?.faviconPath ? { projectFaviconPath: project.faviconPath } : {}),
      scripts: project?.scripts,
      modelOptions: modelOptionsFor(ref.environmentId),
      // apps/web's Settings and Usage are dialogs over the thread, which keeps its right panel.
      diffPanelOpen: (activeThread !== null || overlaid) && rightPanelOpenIn(model.panels, key),
      diffPanelMounted:
        (activeThread !== null || overlaid) && rightPanelOpenedIn(model.panels, key),
      terminalOpen: terminalOpenIn(model.panels, key),
      terminalMounted: terminalOpenedIn(model.panels, key),
      theme: model.theme,
      ...poppedOutIn(model, ref.environmentId),
      request:
        request?.ask._tag === "Thread" && request.ask.threadKey === key
          ? { seq: request.seq, ask: request.ask.ask }
          : null,
    };
  };
  // apps/web: the pop-out draws its thread's right panel and terminal drawer, whatever the
  // main window shows.
  const popoutViewPropsOf = (ref: ScopedThreadRef): ThreadViewProps => {
    const key = scopedThreadKey(ref);
    return {
      ...threadViewPropsOf(ref),
      diffPanelOpen: rightPanelOpenIn(model.panels, key),
      diffPanelMounted: rightPanelOpenedIn(model.panels, key),
      terminalOpen: terminalOpenIn(model.panels, key),
      terminalMounted: terminalOpenedIn(model.panels, key),
      inPopout: true,
    };
  };
  const threadViewMessageOf = (ref: ScopedThreadRef, event: ThreadViewEvents) => {
    const refProject = threadContextOf(model, ref).project;
    switch (event._tag) {
      case "RequestedOpenThreadRef":
        return AppMessage.SelectedThread({ thread: event.thread });
      case "RequestedPoppedOutThread":
        return poppedOutMessageOf(
          { environmentId: ref.environmentId, threadId: event.threadId },
          event.action,
        );
      case "RequestedNextThread":
        return AppMessage.RequestedNextThread({ thread: ref });
      case "SnoozedThread":
        return AppMessage.RequestedNextThread({ thread: ref, wrap: true });
      case "RequestedCheckoutThread":
        return AppMessage.RequestedCheckoutThread({
          project: event.project,
          branch: event.branch,
          worktreePath: event.worktreePath,
          prompt: event.prompt,
        });
      case "RequestedLaunchThread":
        return launchMessage(event.project, event.prompt, event.draft);
      case "HandledRequest":
        return AppMessage.HandledRequest({ seq: event.seq });
      case "RequestedToggleDiffPanel":
        return AppMessage.RequestedToggleDiffPanel();
      case "RequestedToggleTerminal":
        return AppMessage.RequestedToggleTerminal();
      case "RequestedOpenTerminal":
        return AppMessage.RequestedOpenTerminal();
      case "RequestedNewThreadInClone":
        return AppMessage.RequestedNewThreadInProject({ project: event.project });
      case "RequestedNewThreadInProject":
        return AppMessage.RequestedNewThreadInProject({
          project:
            refProject === null
              ? null
              : { environmentId: refProject.environmentId, projectId: refProject.id },
          anyMachine: true,
        });
      case "RequestedNewThreadOnBranch":
        return AppMessage.RequestedNewThreadOnBranch({
          project:
            refProject === null
              ? null
              : {
                  environmentId: refProject.environmentId,
                  projectId: refProject.id,
                },
          branch: event.branch,
        });
      case "RequestedDeleteThread":
        return AppMessage.RequestedDeleteThread({ thread: ref });
      case "RequestedSettleThread":
        return AppMessage.RequestedSettleThread({ thread: ref });
      case "RequestedMoveThreadWorkspace":
        return AppMessage.RequestedThreadWorkspace({
          thread: ref,
          mode: event.mode,
        });
      case "RequestedThreadHandoff":
        return AppMessage.RequestedThreadHandoff({ thread: ref });
      // The parent is on the thread's own machine.
      case "RequestedThreadMenu":
        return AppMessage.RequestedThreadMenu({
          thread: { environmentId: ref.environmentId, threadId: event.threadId },
          x: event.x,
          y: event.y,
        });
      case "RequestedOpenProjectSettings":
        return AppMessage.RequestedSettingsSection({
          section: "projects",
        });
      case "RequestedOpenSettingsSection":
        return AppMessage.RequestedSettingsSection({
          section: event.section,
          ...(event.targetId === undefined ? {} : { targetId: event.targetId }),
        });
      // Forks and side chats open in the thread's own environment.
      case "RequestedOpenThread":
        return AppMessage.SelectedThread({
          thread: {
            environmentId: ref.environmentId,
            threadId: event.threadId,
          },
        });
      case "CreatedFork":
        return AppMessage.CreatedFork({
          source: ref,
          thread: {
            environmentId: ref.environmentId,
            threadId: event.threadId,
          },
        });
    }
  };

  // The palette's props, for the window that draws it open or kept mounted closed.
  const palettePopout = palettePopoutOf(model);
  const paletteProps = (open: boolean): CommandPaletteProps => ({
    open,
    panelCopy: open ? panelCopyOf(model, activeThread, m) : null,
    panelPreview: open ? panelPreviewOf(model, activeThread) : null,
    mode: model.commandPaletteMode,
    ...(model.commandPaletteMode === "workspace-folder"
      ? { workspaceFolder: model.commandPaletteWorkspaceFolder }
      : {}),
    ...(model.commandPaletteMode === "move-thread" ? { moveThread: moveThreadOf(model) } : {}),
    ...(model.commandPaletteMode === "add-project" && model.commandPaletteAddProjectGroup !== null
      ? { addProjectGroup: model.commandPaletteAddProjectGroup }
      : {}),
    ...(model.commandPaletteQuery !== null
      ? {
          initialQuery: model.commandPaletteQuery.query,
          ...(model.commandPaletteQuery.linkedThreads
            ? {
                linkedThreads: visibleLinkedRows(
                  model.commandPaletteQuery.linkedThreads,
                  model.tagFilter,
                ),
              }
            : {}),
        }
      : {}),
    activeThread,
    draftThreadRoute: model.route._tag === "Draft" || model.route._tag === "NewThread",
    primaryEnvironmentId: primaryId,
    providerFallbacks: newThreadFallbacks(model),
    palette: model.palette,
    projects: rows.projects,
    threads: rows.threads,
    archivedThreads: rows.archivedThreads,
    projectSortOrder: model.projectSortOrder,
    boringSidebar: model.folderSidebar,
    hiddenSettings: model.hiddenSettings,
    olderSettled: model.olderSettled,
    olderSettledCuts: model.olderSettledCuts,
    theme: model.theme,
  });
  const paletteMessageOf = (event: CommandPaletteEvents) => {
    switch (event._tag) {
      case "RequestedClose":
        return AppMessage.RequestedCloseCommandPalette();
      case "RequestedFocusWorkspaceArea":
        return AppMessage.PressedWorkspaceFocusKey({ backward: event.backward });
      case "SelectedThread":
        return AppMessage.SelectedThread({
          thread: event.thread,
          ...(event.find === undefined ? {} : { find: event.find }),
        });
      case "RequestedCreateThread":
        return AppMessage.RequestedCreateThread({
          project: event.project,
          ...(event.group === undefined ? {} : { group: event.group }),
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
      case "RequestedSetBoringSidebar":
        return AppMessage.RequestedSetBoringSidebar({ enabled: event.enabled });
      case "RequestedUnsnoozeThread":
        return AppMessage.RequestedUnsnoozeThread({ thread: event.thread });
      case "RequestedTogglePinThread":
        return AppMessage.RequestedTogglePinThread({
          thread: event.thread,
          pinned: event.pinned,
        });
      case "RequestedUnpinThread":
        return AppMessage.RequestedConfirmUnpinThread({
          thread: event.thread,
          title: event.title,
        });
      case "RequestedDeleteThread":
        return AppMessage.RequestedDeleteThread({ thread: event.thread });
      case "RequestedOpenSettings":
        return AppMessage.RequestedOpenSettings();
      case "RequestedUseInAnotherApp":
        return AppMessage.RequestedUseInAnotherApp({
          environmentId: event.environmentId,
        });
      case "RequestedOpenSettingsSection":
        return AppMessage.RequestedSettingsSection({
          section: event.section,
          ...(event.targetId === undefined ? {} : { targetId: event.targetId }),
        });
      case "RequestedForkThread":
        return AppMessage.RequestedForkThread({ thread: event.thread });
      case "RequestedSnoozeThread":
        return AppMessage.RequestedSnoozeThread({ thread: event.thread });
      case "SnoozedThread":
        return AppMessage.RequestedNextThread({ thread: event.thread, wrap: true });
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
      case "RequestedFindInPreview":
        return AppMessage.PressedShortcut({ command: "preview.find" });
      case "RequestedOpenFile":
        return AppMessage.RequestedOpenFile({ path: event.path, line: event.line });
      case "RequestedNavigate":
        return AppMessage.RequestedNavigateWorkspace({ target: event.target });
      case "RequestedShowLinkedItems":
        return AppMessage.RequestedShowLinkedItems({ thread: event.thread });
      case "RequestedCopyReference":
        return AppMessage.RequestedCopyReference({ target: event.target });
      case "RequestedCopyPanelReference":
        return AppMessage.RequestedCopyPanelReference();
      case "RequestedShowSubagents":
        return AppMessage.RequestedShowSubagents({ thread: event.thread });
      case "RequestedMoveThreadWorkspace":
        return AppMessage.RequestedThreadWorkspace({
          thread: event.thread,
          mode: "project",
        });
      case "RequestedThreadHandoff":
        return AppMessage.RequestedThreadHandoff({ thread: event.thread });
      case "RequestedAddThreadToGroup":
        return AppMessage.RequestedAddThreadToGroup({ thread: event.thread });
    }
  };

  const threadPopoutMessageOf = (ref: ScopedThreadRef, result: ThreadPopoutResult) => {
    switch (result._tag) {
      case "Opened":
        return AppMessage.OpenedThreadPopout({ thread: ref, name: result.name });
      case "Closed":
        return AppMessage.ClosedThreadPopout({ thread: ref });
      case "EmittedFromPalette":
        return paletteMessageOf(result.event);
      case "PressedMainWindowShortcut":
        return AppMessage.PressedShortcut({ command: result.command });
      case "ClosedWorkspaceDialog":
        return AppMessage.ClosedThreadWorkspaceDialog();
      case "EmittedFromHandoffDialog":
        return threadHandoffMessageOf(ref, result.event);
      case "Emitted": {
        const event = result.event;
        switch (event._tag) {
          case "RequestedToggleDiffPanel":
            return AppMessage.RequestedPopoutPanel({ thread: ref, panel: "right" });
          case "RequestedToggleTerminal":
            return AppMessage.RequestedPopoutPanel({ thread: ref, panel: "terminal" });
          case "RequestedOpenTerminal":
            return AppMessage.RequestedPopoutPanel({ thread: ref, panel: "terminal", open: true });
          case "RequestedMoveThreadWorkspace":
            return AppMessage.RequestedThreadWorkspace({
              thread: ref,
              mode: event.mode,
              fromPopout: true,
            });
          case "RequestedThreadHandoff":
            return AppMessage.RequestedThreadHandoff({ thread: ref, fromPopout: true });
          // The parent's menu opens at the pointer in this window.
          case "RequestedThreadMenu":
            return AppMessage.RequestedThreadMenu({
              thread: { environmentId: ref.environmentId, threadId: event.threadId },
              x: event.x,
              y: event.y,
              fromPopout: ref,
            });
          // apps/web's pop-out router: a thread opens in its own window, or else the main one.
          case "CreatedFork":
            return AppMessage.SelectedThread({
              thread: { environmentId: ref.environmentId, threadId: event.threadId },
              fromPopout: true,
            });
          default: {
            const message = threadViewMessageOf(ref, event);
            return message?._tag === "SelectedThread"
              ? AppMessage.SelectedThread({ ...message, fromPopout: true })
              : (message ?? Component.noop);
          }
        }
      }
    }
  };

  const page: PageContext = {
    m,
    primaryId,
    cloudConfigured: model.cloudConfigured,
    homeId: primaryId ?? connectedEnvironments[0]?.environmentId ?? null,
    settingsEnvironmentId,
    // Once the environments are read, a scope none of them has was removed.
    settingsScopeGone:
      model.settingsEnvironmentId !== null &&
      model.environments.length > 0 &&
      settingsEnvironmentId === null,
    connectedEnvironments,
    usageEnvironments,
    // The settings scope lists saved environments while they are offline, as apps/web's does.
    settingsEnvironments: catalogOrdered(model.environments),
    draftEnvironments,
    listFind,
    keybindings: model.keybindings,
    workflowsEnvironmentOf,
    launchMessage,
  };

  return (
    h.div
      .class("relative flex h-full w-full overflow-hidden bg-background text-foreground")
      .attr("data-sidebar-state", model.sidebarOpen ? "expanded" : "collapsed")
      // On the root, as apps/web's wrapper: a `:has()` reaching down for it restyled the whole app
      // on every insertion anywhere below.
      .attr("data-sidebar-drag-state", model.sidebarCollapsePreview ? "collapsed" : undefined)
      .children(
        // apps/web keeps the sidebar mounted while collapsed, so its shortcuts (next/previous thread,
        // jump, settle, pin) still work; hidden, it also drops out of F6.
        h.div
          .key("sidebar")
          .attr("hidden", model.sidebarOpen ? undefined : "")
          .class("contents")
          .children(
            Sidebar(h, {
              props: {
                projects: sidebarRows.projects,
                threads: sidebarRows.threads,
                archivedThreads: sidebarRows.archivedThreads,
                environmentFilter: {
                  environments: catalogOrdered(model.environments).map((env) => ({
                    environmentId: env.environmentId,
                    label: env.label,
                  })),
                  excluded: model.excludedEnvironmentIds,
                },
                olderSettled: model.olderSettled,
                olderSettledCuts: sidebarShown.olderSettledCuts,
                hasWrappedYear: wrappedYearOf(model.shells),
                primaryEnvironmentId: primaryId,
                homeEnvironmentId: page.homeId,
                activeDraftKey:
                  model.route._tag === "Draft" ? `draft:${model.route.params.draftId}` : null,
                environmentLabel: model.serverSummary?.environmentLabel,
                environmentMachines: Object.fromEntries(model.environmentMachines),
                selectedThread: activeThread,
                activeRouteTag: model.route._tag,
                connectionStatus: model.connectionStatus,
                theme: model.theme,
                collapsed: !model.sidebarOpen,
                advanceRequest: model.advanceRequest,
                groupRequest: model.groupRequest,
                threadMenuRequest: model.threadMenuRequest,
                ...(model.threadPopoutsEnabled
                  ? {
                      threadPopouts: {
                        poppedOut: model.threadPopouts.map((item) => threadKey(item.thread)),
                      },
                    }
                  : {}),
              },
              onEmit: (event) => {
                switch (event._tag) {
                  case "SelectedThread":
                    return AppMessage.SelectedThread({
                      thread: event.thread,
                      ...(event.find === undefined ? {} : { find: event.find }),
                      ...(event.reentered === true ? { reentered: true } : {}),
                    });
                  case "RequestedCreateThread":
                    return AppMessage.RequestedCreateThread({
                      project: event.project,
                      ...(event.group === undefined ? {} : { group: event.group }),
                    });
                  case "AdvancedFromThread":
                    return AppMessage.AdvancedFromThread({
                      seq: event.seq,
                      from: event.from,
                      next: event.next,
                    });
                  case "ParkedOpenThread":
                    return AppMessage.ParkedOpenThread({ from: event.from, next: event.next });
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
                      ...(event.reopen === undefined ? {} : { reopen: event.reopen }),
                    });
                  case "RequestedSnoozeThread":
                    return AppMessage.RequestedSnoozeThread({ thread: event.thread });
                  case "RequestedUnsnoozeThread":
                    return AppMessage.RequestedUnsnoozeThread({
                      thread: event.thread,
                    });
                  case "RequestedOpenPullRequest":
                    return AppMessage.RequestedOpenPullRequestInThread({
                      thread: event.thread,
                      url: event.url,
                    });
                  case "RequestedDeleteThread":
                    return AppMessage.RequestedDeleteThread({ thread: event.thread });
                  case "RequestedDeleteThreads":
                    return AppMessage.RequestedDeleteThreads({ threads: event.threads });
                  case "RequestedTogglePinThread":
                    return AppMessage.RequestedTogglePinThread({
                      thread: event.thread,
                      pinned: event.pinned,
                    });
                  case "RequestedToggleTheme":
                    return AppMessage.RequestedToggleTheme();
                  case "RequestedToggleSidebar":
                  // A drag below the minimum collapses it; the sidebar is open while being dragged.
                  case "RequestedCollapseSidebar":
                    return AppMessage.RequestedToggleSidebar();
                  case "PreviewedCollapse":
                    return AppMessage.PreviewedSidebarCollapse({ collapsing: event.collapsing });
                  case "ChangedProjectScope":
                    return AppMessage.ChangedSidebarProjectScope({ keys: event.keys });
                  case "ChangedEnvironmentFilter":
                    return AppMessage.ChangedSidebarEnvironmentFilter({ excluded: event.excluded });
                  case "RequestedOpenCommandPalette":
                    return AppMessage.RequestedOpenCommandPalette();
                  case "RequestedOpenSettings":
                    return AppMessage.RequestedOpenSettings();
                  case "RequestedSnoozeSettings":
                    return AppMessage.RequestedSettingsSection({
                      section: "threads",
                      targetId: "snooze-options",
                    });
                  case "RequestedGoHome":
                    return AppMessage.PressedBrandHome();
                  case "RequestedNavigate":
                    return AppMessage.RequestedNavigateWorkspace({ target: event.target });
                  case "RequestedAddProject":
                    return AppMessage.RequestedAddProject({});
                  case "RequestedMoveThreadWorkspace":
                    return AppMessage.RequestedThreadWorkspace({
                      thread: event.thread,
                      mode: "project",
                      ...(event.projectId === undefined ? {} : { projectId: event.projectId }),
                    });
                  case "RequestedThreadHandoff":
                    return AppMessage.RequestedThreadHandoff({ thread: event.thread });
                  case "RequestedThreadPopout":
                    return AppMessage.RequestedThreadPopout({
                      thread: event.thread,
                      open: event.open,
                    });
                  case "RequestedHistory":
                    return AppMessage.PressedShortcut({
                      command:
                        event.direction === "back" ? "navigation.back" : "navigation.forward",
                    });
                  case "RequestedShowLinkedItems":
                    return AppMessage.RequestedShowLinkedItems({ thread: event.thread });
                  case "RequestedRevealTerminal":
                    return AppMessage.RequestedRevealThreadTerminal({
                      thread: event.thread,
                      terminalId: event.terminalId,
                    });
                }
              },
            }),
          ),

        // apps/web's phone sidebar is a modal sheet: a backdrop that closes it, and the page behind
        // it inert, so focus stays in the sidebar.
        phoneOverlay &&
          h.div
            .key("sidebar-backdrop")
            .attr("aria-hidden", "true")
            .attr("data-slot", "sheet-backdrop")
            .attr("data-phone-sidebar-backdrop", "")
            .class("fixed inset-0 z-40 bg-background/60 backdrop-blur-xs md:hidden")
            .on("click", () => AppMessage.RequestedToggleSidebar()),
        h.main
          .attr("inert", phoneOverlay ? "" : undefined)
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
                environmentLabel:
                  model.serverSummary?.environmentLabel ?? m(msg("this environment")),
                error: model.error,
                resolve: m,
              }),
            model.error !== null &&
              // Once the supervisor reports, transport trouble shows in the banners above.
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
            loadFailure !== null &&
              h.div
                .class("flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center")
                .children(
                  h.h2
                    .class("text-base font-semibold text-foreground")
                    .children(m(msg("Could not load this thread"))),
                  h.p
                    .class("text-sm text-muted-foreground")
                    .children(threadErrorText(loadFailure, m)),
                ),
            ...(activeThread !== null &&
            !unreachable &&
            loadFailure === null &&
            poppedOut(activeThread)
              ? [
                  // The page has no header of its own, so the desktop window keeps one to drag by.
                  isElectron && h.header.class("workspace-titlebar h-[52px] min-h-[52px] shrink-0"),
                  PoppedOutThreadState(h, m, {
                    bringBack: poppedOutMessageOf(activeThread, "bringBack"),
                    show: poppedOutMessageOf(activeThread, "show"),
                  }),
                ]
              : []),
            ThreadViews(h, {
              props: {
                views: Object.fromEntries(
                  threadViewRefs.map((ref) => [threadKey(ref), threadViewPropsOf(ref)]),
                ),
                shown:
                  shownThread !== null && !unreachable && loadFailure === null && !shownPoppedOut
                    ? threadKey(shownThread)
                    : null,
                ...(overlaid ? { overlaid: true } : {}),
                ...(primaryId !== null ? { primaryEnvironmentId: primaryId } : {}),
              },
              onEmit: ({ key, event }) => {
                const ref = threadViewRefs.find((candidate) => threadKey(candidate) === key);
                return ref === undefined ? undefined : threadViewMessageOf(ref, event);
              },
            }),
            pageOf(h, model, page),
          ),
        // The pop-outs' own windows: each lives as long as its element.
        ...model.threadPopouts.map((item) =>
          h.div
            .key(`thread-popout:${threadKey(item.thread)}`)
            .attr("hidden", "")
            .onMount(
              ThreadPopoutWindow({
                view: popoutViewPropsOf(item.thread),
                primary: item.thread.environmentId === primaryId,
                locale: model.locale,
                broadcasting: model.broadcastMode,
                ...(palettePopout !== null && sameThreadRef(palettePopout, item.thread)
                  ? { palette: paletteProps(paletteOpenInPopout(model)) }
                  : {}),
                ...(workspaceDialogInPopout(model) &&
                model.threadWorkspaceDialog !== null &&
                sameThreadRef(model.threadWorkspaceDialog, item.thread)
                  ? { workspaceDialog: true }
                  : {}),
                ...((handoff) =>
                  handoff !== null &&
                  handoffDialogInPopout(model) &&
                  sameThreadRef(handoff.thread, item.thread)
                    ? { handoffDialog: handoff }
                    : {})(threadHandoffDialogProps(model)),
                keybindings: model.keybindings,
              }).pipe(Mount.map((result) => threadPopoutMessageOf(item.thread, result))),
            ),
        ),
        // Electron builds drag regions in document order, ignoring z-index: this no-drag box must
        // come after the page header's drag region or the window takes its clicks.
        // Wrapped fills the window, where this control would sit on top of it.
        !model.sidebarOpen &&
          model.route._tag !== "Wrapped" &&
          h.div
            .attr("data-sidebar-control", "")
            .class(
              "fixed left-[var(--workspace-controls-left)] top-3 z-30 flex items-center [-webkit-app-region:no-drag]",
            )
            .children(
              Tooltip.Trigger(h, {
                key: "sidebar-toggle",
                label: sidebarToggleTitle(m, model.keybindings),
                side: "bottom",
                sideOffset: 4,
                render: (trigger) =>
                  trigger(
                    SidebarToggle(h, {
                      label: m(msg("Toggle main sidebar")),
                      open: false,
                      onBackdrop: false,
                      onPress: AppMessage.RequestedToggleSidebar(),
                    }),
                  ),
              }),
            ),

        ThreadNotifications(h, {
          props: {
            environments: shellArgs(model),
            activeThread,
            shownSideChat: shownSideChatOf(model, activeThread),
            poppedOut: model.threadPopouts.map((item) => item.thread),
            scopedProjects: scopedProjectMembers(model.projectScopeKeys, rows.projects),
            excludedEnvironmentIds: model.excludedEnvironmentIds,
            inAppNotifications: model.inAppNotifications,
            notificationMode: model.notificationMode,
            settingsLoaded: model.settingsLoaded,
            notificationsOnlyWhenNeeded: model.notificationsOnlyWhenNeeded,
          },
          // apps/web: a notification for a thread in its own window raises that window.
          onEmit: (event) =>
            poppedOut(event.thread)
              ? AppMessage.PressedShowThreadPopout({ thread: event.thread })
              : event.sideChatOf !== undefined
                ? AppMessage.RequestedOpenSideChat({
                    thread: event.thread,
                    parentThreadId: event.sideChatOf,
                  })
                : AppMessage.SelectedThread({ thread: event.thread }),
        }),

        // Keyed: they hold state across sign-in, which changes the siblings before them.
        hasCloudPublicConfig()
          ? T3ConnectGlobalDialogs(h, { key: "t3-connect-dialogs", props: {} })
          : null,
        ConnectDeviceNotices(h, { key: "connect-device-notices" }),
        model.hostRequestNotices ? HostRequestNotice(h, { key: "host-request-notice" }) : null,
        VoiceOwnerIndicator(h, {
          key: "voice-owner-indicator",
          props: {},
          onEmit: (event) => AppMessage.SelectedThread({ thread: event.thread }),
        }),
        GitHubStarPrompt(h, { key: "github-star-prompt" }),
        PermissionUpdateNotices(h, { key: "permission-update-notices" }),
        KeybindingIssuesToast(h, { key: "keybinding-issues-toast" }),
        LegacyThreadMigrationToast(h, { key: "legacy-thread-migration" }),
        ProjectCloneToasts(h, {
          key: "project-clone-toasts",
          props: { viewingProject: draftProjectOf(model.route) },
          onEmit: (event) =>
            event._tag === "ClearedDrafts"
              ? AppMessage.ClearedDrafts({ draftIds: event.draftIds })
              : AppMessage.RequestedNewThreadInProject({ project: event.project }),
        }),
        AccessSettingSaves(h, { key: "access-setting-saves" }),
        AppearanceShortcut(h, { props: { keybindings: model.keybindings } }),

        ConfirmationsRelay(h, {}),
        ImageLightboxRelay(h, {}),
        threadWorkspaceDialog(h, model),
        threadHandoffDialog(h, model),
        useInAnotherAppDialog(h, model),
        isElectron && SshPasswordPromptDialog(h, { props: {} }),

        isElectron &&
          DesktopWindowChrome(h, {
            onEmit: (event) =>
              AppMessage.PressedShortcut({
                command: event.direction === "back" ? "navigation.back" : "navigation.forward",
              }),
          }),

        model.paletteOpened &&
          CommandPalette(h, {
            props: paletteProps(model.commandPaletteOpen && !paletteOpenInPopout(model)),
            onEmit: paletteMessageOf,
            // apps/web's isCommandPaletteOpen: keys pressed while its first open loads the palette
            // are the palette's, so nothing behind it, such as a question's digit, takes them.
            fallback: () =>
              h.dialog
                .modal(model.commandPaletteOpen && !paletteOpenInPopout(model))
                .attr("aria-label", m(msg("Command palette")))
                .class("opacity-0 backdrop:bg-transparent"),
          }),
      )
  );
}

/** What the routed page needs beyond the Model, derived once per render in `AppView`. */
interface PageContext {
  readonly m: ReturnType<typeof messagesFor>;
  readonly primaryId: EnvironmentId | null;
  /** A build with T3 Connect. */
  readonly cloudConfigured: boolean;
  /**
   * The machine a page falls back to: the primary, or with none (the hosted app) the first
   * connected one.
   */
  readonly homeId: EnvironmentId | null;
  readonly settingsEnvironmentId: EnvironmentId | null;
  readonly settingsScopeGone: boolean;
  readonly connectedEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** The Usage page's environments, in apps/web's order. */
  readonly usageEnvironments: ReadonlyArray<
    PageContext["connectedEnvironments"][number] & { readonly offline?: boolean }
  >;
  /** The settings scope's environments, in the same order. */
  readonly settingsEnvironments: ReadonlyArray<EnvironmentEntry>;
  readonly draftEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly address: EnvironmentEntry["address"];
    readonly machine?: EnvironmentMachineKind;
  }>;
  readonly listFind: (page: "PullRequests" | "Issues") => number | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly workflowsEnvironmentOf: (
    environmentId: EnvironmentId | undefined,
  ) => EnvironmentId | null;
  readonly launchMessage: (
    project: ScopedProjectRef,
    prompt: string,
    draft?: AskDraft,
  ) => AppMessage;
}

/** While a page's chunk loads, and if it fails to. */
const pageFallback =
  (h: Html.H<AppMessage>, m: PageContext["m"]) => (result: Component.Lazy.Result) =>
    AsyncResult.isFailure(result)
      ? h.div
          .class("flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center")
          .attr("role", "alert")
          .children(
            h.p.class("text-sm text-muted-foreground").children(m(msg("This page couldn't load."))),
            Button(h, { size: "sm", onPress: AppMessage.RequestedGoHome() }).children(
              m(msg("Go home")),
            ),
          )
      : h.div
          .class("flex flex-1 items-center justify-center")
          .attr("aria-busy", "true")
          .children(Spinner(h, { size: 16 }));

/**
 * The routed page in the shell's main area. Each page is keyed by its path, so a new path mounts
 * a fresh page and a search change updates it in place. Thread routes draw nothing here: their
 * views are `ThreadViews`, kept mounted across routes.
 */
function pageOf(h: Html.H<AppMessage>, model: AppState, page: PageContext) {
  const { m, primaryId, homeId } = page;
  const fallback = pageFallback(h, m);
  const request = model.request;
  const settings = (
    section: string,
    projectScope: string | null,
    instanceId: ProviderInstanceId | null = null,
  ) =>
    SettingsView(h, {
      // Settings and its sections are one page: a section change keeps its state.
      key: "settings",
      fallback,
      props: {
        section,
        serverSummary: model.serverSummary,
        projectScope,
        instanceId,
        // All environments' projects, or the chosen one's.
        projects:
          page.settingsEnvironmentId === null
            ? model.projects
            : model.projects.filter((p) => p.environmentId === page.settingsEnvironmentId),
        theme: model.theme,
        palette: model.palette,
        inAppNotifications: model.inAppNotifications,
        jump:
          request?.ask._tag === "JumpToSetting"
            ? { seq: request.seq, targetId: request.ask.targetId }
            : null,
        scope: page.settingsEnvironmentId,
        ...(page.settingsScopeGone ? { scopeGone: true } : {}),
        environments: page.settingsEnvironments.map((env) => ({
          environmentId: env.environmentId,
          label: env.label,
          primary: env.primary,
          ...(env.host === true ? { host: true } : {}),
          address: env.address,
          ...(env.pinned === true ? { pinned: true } : {}),
          ...(env.phase === "connected" ? {} : { offline: true }),
          ...(env.phase === "connecting" ? { connecting: true } : {}),
          ...(env.enabled === false ? { enabled: false } : {}),
          ...machineProp(model.environmentMachines.get(env.environmentId)),
        })),
      },
      onEmit: (event) => {
        switch (event._tag) {
          case "SelectedSection":
            return AppMessage.RequestedSettingsSection({
              section: event.section,
              ...(event.targetId === undefined ? {} : { targetId: event.targetId }),
              ...(event.environmentId === undefined ? {} : { environmentId: event.environmentId }),
            });
          case "SelectedTheme":
            return AppMessage.SelectedTheme({ theme: event.theme });
          case "SelectedPalette":
            return AppMessage.SelectedPalette({ palette: event.palette });
          // The form saves the client setting itself; App hears it from there.
          case "ToggledInAppNotifications":
            return undefined;
          case "RequestedAddProject":
            return AppMessage.RequestedAddProject({});
          case "RequestedBack":
            return AppMessage.RequestedCloseAppModal();
          case "SelectedEnvironment":
            return AppMessage.RequestedSettingsEnvironment({
              environmentId: event.environmentId,
            });
          case "HandledJump":
            return AppMessage.HandledRequest({ seq: event.seq });
        }
      },
    });
  const newThread = (
    route: Extract<AppRoute, { readonly _tag: "NewThread" | "Draft" }>,
    primary: EnvironmentId,
  ) =>
    NewThreadView(h, {
      // A project picked while /new is open starts a fresh draft for it.
      key:
        route._tag === "Draft"
          ? AppRoute.printPath(route)
          : `${AppRoute.printPath(route)}?${route.search.env ?? ""}:${route.search.project ?? ""}:${route.search.noProject ?? ""}:${route.search.group ?? ""}`,
      fallback,
      props: {
        projects: model.projects,
        modelOptions: model.modelOptions,
        primaryEnvironmentId: primary,
        ...Option.match(homeEnvironmentOf(model), {
          onNone: () => ({}),
          onSome: (homeEnvironmentId) => ({ homeEnvironmentId }),
        }),
        noPrimary: primaryId === null,
        providerFallbacks: newThreadFallbacks(model),
        threadedProjects: threadedProjects(model.threads),
        environments: page.draftEnvironments,
        draftRouting: true,
        theme: model.theme,
        ...(route._tag === "Draft"
          ? { draftId: route.params.draftId }
          : {
              startWithoutProject: route.search.noProject === "true",
              ...(route.search.branch === undefined ? {} : { initialBranch: route.search.branch }),
              ...(route.search.group === undefined || route.search.groupName === undefined
                ? {}
                : { initialGroup: { id: route.search.group, name: route.search.groupName } }),
              ...(route.search.project === undefined
                ? {}
                : {
                    initialProject: {
                      environmentId: route.search.env ?? primary,
                      projectId: route.search.project,
                    },
                  }),
            }),
      },
      // No outside entry to the sidebar's add-project field yet: the palette opens on its
      // "Add project" action instead.
      onEmit: (event) => {
        switch (event._tag) {
          case "RequestedAddProject":
            return AppMessage.RequestedAddProject(
              event.group === undefined ? {} : { group: event.group },
            );
          case "RequestedNewThreadInProject":
            return AppMessage.RequestedNewThreadInProject({
              project: event.project,
              ...(event.group === undefined ? {} : { group: event.group }),
              anyMachine: true,
            });
          case "ChangedThread":
            return route._tag === "Draft"
              ? AppMessage.ChangedDraftThread({
                  draftId: route.params.draftId,
                  thread: event.thread,
                })
              : undefined;
          default:
            return undefined;
        }
      },
    });
  const none = () => null;
  return AppRoute.match(model.route, {
    // Home with projects redirects to a draft; an empty workspace gets apps/web's NoProjectsHero.
    Home: () => {
      // apps/web's hosted index: nothing until the saved environments load, then the setup
      // steps while there are none.
      if (model.authState === "hosted-static") {
        if (!model.environmentsReady) return null;
        if (model.environments.length === 0) {
          return HostedEmptyState(h, {
            fallback,
            onEmit: () => AppMessage.RequestedSettingsSection({ section: "connections" }),
          });
        }
      }
      return model.shellsBootstrapped && model.projects.length === 0
        ? noProjectsHero(h, m, model.scratchEnvironmentId !== null)
        : null;
    },
    // Full-page routes and redirects draw outside the shell, or not at all.
    Pair: none,
    Welcome: none,
    ConnectAgent: none,
    ConnectCli: none,
    ApproveAgent: none,
    Guest: none,
    ProjectLanding: none,
    Thread: none,
    LegacyEnvironmentThread: none,
    EnvironmentThread: none,
    Settings: () => settings("general", null),
    // apps/web has no route for an unknown section, so it is the 404 page there.
    SettingsSection: (route) =>
      isSettingsSectionId(route.params.section)
        ? settings(
            route.params.section,
            route.search.project ?? null,
            route.search.instanceId ?? null,
          )
        : notFoundPage(h, m),
    PullRequests: (route) =>
      PullRequestsView(h, {
        key: AppRoute.printPath(route),
        fallback,
        props: {
          theme: model.theme,
          route,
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
          findRequest: page.listFind("PullRequests"),
          keybindings: page.keybindings,
        },
        onEmit: (event) => {
          switch (event._tag) {
            case "HandledFindRequest":
              return AppMessage.HandledRequest({ seq: event.seq });
            case "ChangedPanelCopy":
              return AppMessage.ChangedPageCopy({ page: "PullRequests", url: event.url });
            case "RequestedOpenThread":
              return AppMessage.SelectedThread({ thread: event.thread });
            case "RequestedCheckoutThread":
              return AppMessage.RequestedCheckoutThread({
                project: event.project,
                branch: event.branch,
                worktreePath: event.worktreePath,
                prompt: event.prompt,
              });
            default:
              return page.launchMessage(event.project, event.prompt, event.draft);
          }
        },
      }),
    Issues: (route) =>
      IssuesView(h, {
        key: AppRoute.printPath(route),
        fallback,
        props: {
          theme: model.theme,
          route,
          projects: model.projects,
          labelEnvironments: page.connectedEnvironments.length > 1,
          connected: page.connectedEnvironments.map((env) => env.environmentId),
          findRequest: page.listFind("Issues"),
          keybindings: page.keybindings,
        },
        onEmit: (event) => {
          switch (event._tag) {
            case "HandledFindRequest":
              return AppMessage.HandledRequest({ seq: event.seq });
            case "ChangedPanelCopy":
              return AppMessage.ChangedPageCopy({ page: "Issues", url: event.url });
            case "RequestedOpenThread":
              return AppMessage.SelectedThread({ thread: event.thread });
            case "RequestedOpenCommandPalette":
              return AppMessage.RequestedOpenCommandPaletteWithQuery({
                query: event.query,
                linkedThreads: event.linkedThreads,
              });
            default:
              return page.launchMessage(event.project, event.prompt);
          }
        },
      }),
    Usage: (route) =>
      homeId === null
        ? null
        : UsageView(h, {
            key: AppRoute.printPath(route),
            fallback,
            props: {
              primaryEnvironmentId: homeId,
              selectedEnvironmentIds: model.usageEnvironmentIds,
              environments: page.usageEnvironments,
            },
            onEmit: (event) =>
              event._tag === "RequestedClose"
                ? AppMessage.RequestedCloseAppModal()
                : AppMessage.RequestedUsageEnvironments({ environmentIds: event.environmentIds }),
          }),
    Wrapped: (route) =>
      WrappedView(h, {
        key: AppRoute.printPath(route),
        fallback,
        props: {
          // Every saved machine counts; only a connected one can be read.
          environments: model.environments.map((env) => ({
            environmentId: env.environmentId,
            label: env.label,
            connected: env.primary || env.phase === "connected",
            connecting: env.connectionPhase === "connecting",
          })),
          connect: page.cloudConfigured,
          appearance: model.theme,
        },
        onEmit: (event) =>
          event._tag === "RequestedClose"
            ? AppMessage.RequestedCloseAppModal()
            : AppMessage.RequestedRoute({
                route: AppRoute.SettingsSection({ params: { section: "connections" } }),
              }),
      }),
    Workflows: (route) => {
      const environmentId = page.workflowsEnvironmentOf(route.search.env);
      // apps/web keeps an environment the address names while it is away.
      const awayEnvironment = (asked: EnvironmentId | undefined) => {
        if (asked === undefined || asked === environmentId) return null;
        const known = model.environments.find((env) => env.environmentId === asked);
        return known?.phase === "connected"
          ? null
          : { environmentId: asked, label: known?.label ?? asked };
      };
      // apps/web waits for an environment's first connection before saying it is away.
      const starting =
        route.search.env !== undefined &&
        route.search.env !== environmentId &&
        model.environments.some(
          (env) => env.environmentId === route.search.env && env.connectionPhase === "connecting",
        );
      return environmentId === null
        ? null
        : WorkflowsView(h, {
            key: AppRoute.printPath(route),
            fallback,
            props: {
              theme: model.theme,
              search: route.search,
              environmentId,
              environments: page.connectedEnvironments,
              away: starting ? null : awayEnvironment(route.search.env),
              starting,
              ...poppedOutIn(model, environmentId),
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "RequestedPoppedOutThread":
                  return poppedOutMessageOf(event.thread, event.action);
                case "RequestedOpenThread":
                  return event.via === null
                    ? AppMessage.SelectedThread({ thread: event.thread })
                    : AppMessage.RequestedRoute({
                        route: AppRoute.LinkedThread({
                          params: {
                            viaEnvironmentId: event.via,
                            linkedEnvironmentId: event.thread.environmentId,
                            linkedThreadId: event.thread.threadId,
                          },
                        }),
                      });
                case "RequestedSideChatOf":
                  return AppMessage.RequestedOpenSideChat({
                    thread: event.thread,
                    parentThreadId: event.parentThreadId,
                  });
                case "RequestedOpenRoute":
                  return AppMessage.RequestedRoute({ route: event.route });
                case "RequestedEnvironment":
                  return AppMessage.RequestedWorkflowsEnvironment({
                    environmentId: event.environmentId,
                  });
                case "RequestedSearch":
                  return AppMessage.RequestedWorkflowsSearch({
                    search: event.search,
                    history: event.history,
                  });
                default:
                  return undefined;
              }
            },
          });
    },
    NewThread: (route) => {
      const { prompt, repo, pr, provider, model: linkModel } = route.search;
      if (prompt === undefined && pr === undefined) {
        const home = route.search.env ?? homeId;
        return home === null ? null : newThread(route, home);
      }
      const search = promptLinkSearch({ prompt, repo, pr, provider, model: linkModel });
      // apps/web decides once every reachable shell is live; the provider rule also needs each
      // connected machine's config.
      const ready =
        model.connectionStatus === "live" &&
        model.shellsBootstrapped &&
        model.environments.every(
          (entry) =>
            (entry.connectionPhase ?? entry.phase) !== "connected" ||
            model.serverConfigs.has(entry.environmentId),
        );
      return NewThreadLinkView(h, {
        // Each link decides once, after the shells arrive.
        key: `prompt-link:${search}:${ready}`,
        fallback,
        props: {
          search,
          ready,
          projects: model.projects,
          threads: model.threads,
          scratchEnvironmentId: model.scratchEnvironmentId,
          cloneEnvironmentIds: model.environments.flatMap((entry) =>
            (entry.connectionPhase ?? entry.phase) === "connected" &&
            model.newProjectEnvironments.has(entry.environmentId)
              ? [entry.environmentId]
              : [],
          ),
          providerFallbacks: newThreadFallbacks(model),
          fallbackModels: model.environments.flatMap(({ environmentId }) => {
            const first =
              environmentId === primaryId
                ? model.modelOptions[0]
                : model.environmentModels.get(environmentId)?.[0];
            return first === undefined
              ? []
              : [{ environmentId, provider: first.provider, model: first.model }];
          }),
          locale: model.locale,
        },
      });
    },
    Draft: (route) => (homeId === null ? null : newThread(route, homeId)),
    LinkedThread: (route) => {
      if (homeId === null) return null;
      const viaEnvironmentId = hereOr(route.params.viaEnvironmentId, homeId);
      return LinkedThreadView(h, {
        key: `linked:${viaEnvironmentId}:${route.params.linkedThreadId}`,
        fallback,
        props: {
          viaEnvironmentId,
          viaLabel:
            model.environments.find((env) => env.environmentId === viaEnvironmentId)?.label ??
            m(msg("this environment")),
          linkedEnvironmentId: hereOr(route.params.linkedEnvironmentId, homeId),
          threadId: route.params.linkedThreadId,
          theme: model.theme,
        },
      });
    },
    NotFound: () => notFoundPage(h, m),
  });
}

const isSettingsSectionId = Schema.is(SettingsSectionId);

const machineProp = (machine: EnvironmentMachineKind | undefined) =>
  machine === undefined ? {} : { machine };

/** apps/web's root notFoundComponent. */
function notFoundPage(h: Html.H<AppMessage>, m: PageContext["m"]) {
  return h.div
    .class("flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center")
    .children(
      h.h1.class("text-lg font-medium text-foreground").children(m(msg("Page not found"))),
      h.p
        .class("max-w-sm text-sm text-muted-foreground")
        .children(
          m(
            msg`This link doesn't point to a page in ${{ appName: APP_NAME }}. Go home to choose a project or start a thread.`,
          ),
        ),
      Button(h, { onPress: AppMessage.RequestedGoHome() }).children(m(msg("Go home"))),
    );
}

/** apps/web NoProjectsHero: the first thing an empty workspace shows. */
function noProjectsHero(h: Html.H<AppMessage>, m: PageContext["m"], canStartScratch: boolean) {
  return h.main
    .attrs(workspaceAreaAttrs("home", 1))
    .attr("aria-label", m(msg("Home")))
    .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background")
    .children(
      Empty(h, {
        size: "hero",
        title: m(msg("What should we work on?")),
        description: canStartScratch
          ? m(msg("Add a project, or start without one."))
          : m(msg("Add a project to start your first thread.")),
        children: [
          h.div.class("flex justify-center gap-2").children(
            Button(h, { size: "sm", onPress: AppMessage.RequestedAddProject({}) }).children(
              LucideIcon(h, Plus, { size: 16 }),
              m(msg("Add project")),
            ),
            canStartScratch &&
              Button(h, {
                size: "sm",
                variant: "outline",
                onPress: AppMessage.PressedStartWithoutProject(),
              }).children(
                LucideIcon(h, MessageSquareDashed, { size: 16 }),
                m(msg("Start without a project")),
              ),
          ),
        ],
      }),
    );
}

/** apps/web's UseInAnotherAppDialogHost, which the palette opens over the page. */
function useInAnotherAppDialog(h: Html.H<AppMessage>, model: AppState) {
  const open = model.useInAnotherApp;
  if (open === null) return null;
  const environment =
    model.environments.find((env) =>
      open.environmentId === null ? env.primary : env.environmentId === open.environmentId,
    ) ?? null;
  return UseInAnotherAppDialog(h, {
    key: `use-in-another-app:${open.environmentId ?? "primary"}`,
    props: {
      environmentLabel: environment?.label ?? null,
      environmentId: open.environmentId,
    },
    onEmit: () => AppMessage.ClosedUseInAnotherApp(),
  });
}

/** The handoff dialog's props for its thread, or null while it is closed. */
function threadHandoffDialogProps(model: AppState): ThreadHandoffDialogProps | null {
  const thread = model.threadHandoffDialog;
  if (thread === null) return null;
  const shell = [...model.threads, ...model.archivedThreads].find((candidate) =>
    sameThreadRef(threadRefOf(candidate), thread),
  );
  return {
    thread,
    projects: model.projects,
    sourceProjectId: shell?.projectId ?? null,
    machines: model.environmentMachines,
    scratchRoots: model.scratchRoots,
  };
}

/** What the handoff dialog's answer does, in whichever window it was drawn. */
function threadHandoffMessageOf(
  thread: ScopedThreadRef,
  event: typeof ThreadHandoffDialogEvents.Type,
) {
  switch (event._tag) {
    case "Closed":
      return AppMessage.ClosedThreadHandoffDialog();
    case "RequestedMove":
      return AppMessage.RequestedThreadHandoffMove({
        thread,
        environmentId: event.environmentId,
        label: event.label,
        ...(event.projectId === undefined ? {} : { projectId: event.projectId }),
      });
    case "RequestedLinkSettings":
      return AppMessage.RequestedSettingsSection({ section: "connections" });
  }
}

/** apps/web ThreadHandoffDialogHost: keyed by thread, so each open starts fresh. */
function threadHandoffDialog(h: Html.H<AppMessage>, model: AppState) {
  const props = threadHandoffDialogProps(model);
  if (props === null || handoffDialogInPopout(model)) return null;
  return ThreadHandoffDialog(h, {
    key: `thread-handoff:${threadKey(props.thread)}`,
    props,
    onEmit: (event) => threadHandoffMessageOf(props.thread, event),
  });
}

/** apps/web ThreadProjectPicker's thread: where it is now, and its machine's projects. */
function moveThreadOf(model: AppState) {
  const request = model.commandPaletteMoveThread;
  if (request === null) return null;
  const { thread } = request;
  const shell = [...model.threads, ...model.archivedThreads].find((candidate) =>
    sameThreadRef(threadRefOf(candidate), thread),
  );
  return {
    thread,
    projectId: shell?.projectId ?? null,
    worktreePath: shell?.worktreePath ?? null,
    ...(request.droppedOn === undefined ? {} : { droppedOn: request.droppedOn }),
    projects: model.projects.filter((project) => project.environmentId === thread.environmentId),
  };
}

/** apps/web ContinueWithoutProjectDialog: keyed by thread, so each open starts fresh. */
function threadWorkspaceDialog(h: Html.H<AppMessage>, model: AppState) {
  const thread = model.threadWorkspaceDialog;
  if (thread === null || workspaceDialogInPopout(model)) return null;
  return ThreadWorkspaceDialog(h, {
    key: `thread-workspace:${threadKey(thread)}`,
    props: { thread },
    onEmit: () => AppMessage.ClosedThreadWorkspaceDialog(),
  });
}
