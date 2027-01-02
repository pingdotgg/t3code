import { linkedIssueSummaryTrackers } from "@t3tools/client-runtime/state/issues";
import { textDirection } from "@t3tools/shared/textDirection";
import { mcpStartupFailureRows } from "./settings/toolsSettingsLogic.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Mount from "effect/ui/Mount";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import { threadPanelsContext, watchShortcutContext } from "./threadShortcutContext.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { parseProjectKey, projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { type ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part, type M } from "gt-i18n";
import {
  ArrowLeft,
  ArrowRight,
  ChartNoAxesColumn,
  Gift,
  CircleDot,
  ListFilter,
  GitPullRequestArrow,
  ArrowUpLeft,
  Search,
  Settings,
  SquarePen,
  X,
} from "lucide";

import {
  isKeybindingCaptureFocused,
  isThreadJumpModifierHeld,
  keybindingsOf,
  resolveHandledCommand,
  SIDEBAR_SHORTCUT_COMMANDS,
  shortcutLabelForCommand,
} from "../lib/keybindings.ts";
import { openFloatingLayer } from "./composer/promptEditor/typeToFocus.ts";
import { PendingFileDrops } from "./composer/pendingFileDrops.ts";
import { pendingKeyOwnersAtom } from "./composer/pendingKeys.ts";
import { declinedNavigations } from "../lib/navigationBlocks.ts";
import { unsentDraftSummary } from "./sidebar/draftPreview.ts";
import { startWithoutProject } from "./sidebar/sidebarNavigation.ts";
import { observeSidebarListMotion } from "./sidebar/sidebarListMotion.ts";
import { workspaceAreaAttrs } from "./app/workspaceFocus.ts";
import { AppRoute, threadRoute } from "../routes.ts";
import { draftIdOfComposerKey, listDraftSessions } from "./sidebar/draftSessions.ts";
import * as ProjectFavicons from "../services/ProjectFavicons.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as Environments from "../services/Environments.ts";
import * as SidebarApi from "../services/SidebarApi.ts";
import {
  Badge,
  Button,
  ListRow,
  LucideIcon,
  PlainButton,
  Popover,
  Spinner,
  Tooltip,
} from "../ui/index.ts";
import { Icons } from "./Icons.ts";
import { SidebarUpdateArchitectureWarning } from "./desktop/updates/SidebarUpdateArchitectureWarning.ts";
import { SidebarUpdatePill } from "./desktop/updates/SidebarUpdatePill.ts";
import { SidebarProviderUpdatePill } from "./sidebar/SidebarProviderUpdatePill.ts";
import {
  environmentHostPressures,
  hostPressureMovableThreads,
  hostPressureThreadTitles,
  SidebarHostPressureWarning,
} from "./sidebar/SidebarHostPressureWarning.ts";
import { hostPressureOf, threadHostPressureNote } from "./sidebar/hostPressure.ts";
import { environmentRunningTerminals, runningTerminalsFor } from "./sidebar/sidebarTerminals.ts";
import { triggerModelName } from "./composer/modelOptions.ts";
import { subagentBrand } from "./thread/SubagentHoverCard.ts";
import { issueLinkKey, linkedIssueStates, linksToWatch } from "./sidebar/sidebarIssueStates.ts";
import { isElectron } from "../lib/desktop.ts";
import { FolderDropOverlay } from "./desktop/drag/FolderDropOverlay.ts";
import { OpenDroppedFolders } from "./desktop/drag/folderDrop.ts";
import {
  SidebarIconButton,
  sidebarTip,
  SidebarToggle,
  sidebarToggleTitle,
} from "./sidebar/sidebarVisuals.ts";
import {
  resolveStageLabel,
  resolveStagePillLabel,
  resolveStageVariant,
  StageBackdrop,
} from "./sidebar/StageBackdrop.ts";
import { currentSnoozePresets, type SidebarMenuItem } from "./sidebar/sidebarMenus.ts";
import { switcherKeyEvent } from "./sidebar/recentThreadSwitcher.ts";
import { sameProjectRef, sameThreadRef } from "../model.ts";
import { projectOf, type SidebarDerived, threadOf } from "./sidebar/sidebarDerive.ts";
import {
  environmentConnectionOf,
  includesProject,
  filterProjectsByQuery,
  includesThread,
  type SidebarProject,
  type SidebarThread,
  wokeAtUnseen,
} from "./sidebar/sidebarLogic.ts";
import {
  ConfirmDialog,
  ThreadGroupDialog,
  DraftBlock,
  GuestShareDialog,
  SnoozePresetMenu,
  ThreadPreviewCard,
  ErrorNotice,
  ProjectScopePopover,
  environmentFilterOf,
  SidebarContextMenu,
  sidebarMenuMessages,
  UndoNotice,
} from "./sidebar/SidebarOverlays.ts";
import {
  type PopoutDialogArgs,
  type PopoutMenuResult,
  SidebarPopoutDialog,
  SidebarPopoutMenu,
} from "./sidebar/popoutMenu.ts";
import { CustomSnoozeDialog } from "./CustomSnoozeDialog.ts";
import {
  DragBoundary,
  FolderHeader,
  FolderShowMore,
  ProjectBadge,
  RecentThreadsOverlay,
  type RowContext,
  rowLayoutOf,
  GroupHeading,
  SectionHeader,
  SearchResultRow,
  SlimRow,
  ThreadCard,
  avatarProject,
  threadOfDomKey,
  threadPreviewTriggerId,
} from "./sidebar/SidebarRows.ts";
import {
  EMPTY_OLDER_SETTLED,
  MAIN_COLUMN_MIN_WIDTH,
  SETTLED_INITIAL_COUNT,
  SIDEBAR_DEFAULT_WIDTH,
  SidebarEvents,
  type SidebarMenu,
  SidebarMessage,
  SidebarModel,
  SidebarOperation,
  SidebarProps,
  type SidebarSettings,
  type UnsentDraft,
} from "./sidebar/sidebarSchema.ts";
import { SidebarDef } from "./sidebar/sidebarDef.ts";
import { searchQueriesOf } from "./sidebar/sidebarStored.ts";
import {
  listedDrafts,
  ProjectScopeTriggerRef,
  SearchInputRef,
  shelfKeyOf,
  ThreadRowRef,
  TreeButtonRef,
  treeKeyOf,
} from "./sidebar/sidebarTree.ts";
import { branchCheckOf } from "./sidebar/SidebarBranchMismatch.ts";
import {
  clampWidth,
  maxWidthOf,
  minWidthOf,
  initialProjectLayout,
  StoredSidebarWidth,
} from "./sidebar/sidebarStored.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { SearchThreadMessages } from "../queries/SearchThreadMessages.ts";
import {
  FinalPullRequestSummaries,
  LivePullRequestSummary,
} from "../queries/LivePullRequestSummary.ts";
import { finalsOf, livePullRequestLookup, SidebarRowLeases } from "./sidebar/sidebarRowLease.ts";
import {
  archiveThread,
  clickedThread,
  pressedRecentThreads,
  steppedRecentSwitcher,
  visitedThread,
  selectedThreadEvent,
  commitRename,
  confirmDialog,
  CreateGuestShare,
  ctxFor,
  ctxOf,
  discardDraft,
  discardedDraft,
  DiscardDraft,
  RestoreDrafts,
  restoredDrafts,
  draggedOverProjectFolder,
  droppedOnProjectFolder,
  droppedProjectOnFolder,
  projectDropTarget,
  droppedOnSection,
  droppedOnThread,
  folderMoveProject,
  LoadOlderSettled,
  menuItemsFor,
  openThreadMenu,
  pickedSnoozePreset,
  pressedEscape,
  pressedMenuItem,
  pressedSearchKey,
  answered,
  answeredMessageSearch,
  hoveredSearchResult,
  searchHighlightIndex,
  settledMessageOrder,
  clearSearch,
  clearedSearchHistory,
  pickedRecentSearch,
  showsRecentSearches,
  clickedSearch,
  advanceFromThread,
  pressedShortcut,
  pressedTreeKey,
  focusedThreadRow,
  leftThreadRow,
  movedFocusedThread,
  projectMenuAction,
  revealedSelectedThread,
  clearedProjectScope,
  resizeByKey,
  RunSidebarOperations,
  SaveThreadGroups,
  savedGroupDialog,
  runUndo,
  loadedOlderSettled,
  retryOlderSettled,
  scopedTo,
  shownUndo,
  settleThreads,
  dismissWoke,
  showMoreSettled,
  snoozeDefault,
  startRename,
  sidebarWidthOf,
  submitAddProject,
  snoozeCustomUntil,
  threadMenuOf,
  togglePin,
  toggledFolder,
  resolvedProjectScope,
  toggledShelf,
  toggledThreadGroup,
  submittedGroupDialog,
  openedGroupMenu,
  droppedOnGroupHeading,
  droppedGroup,
  draggedOverThread,
  draggedOverGroupHeading,
  leftDropRow,
  leftProjectFolder,
  listedGroups,
  unsentDraftProjectKey,
  environmentFilterChanged,
  messageSearchFailed,
  messageSearchOf,
  messageSearchWaiting,
} from "./sidebar/sidebarUpdate.ts";
import { THREAD_SEARCH_SETTLE_MS } from "@t3tools/client-runtime/state/thread-search";
import { workspaceMoveEnvironments } from "./thread/threadWorkspace.ts";
import { comboboxContains } from "../lib/comboboxFilter.ts";
import { CopyReference } from "../lib/copyReference.ts";
import { appClockMs } from "../lib/appClock.ts";
import { holdSelectAllWithin } from "../lib/selectAll.ts";

export { SidebarEvents, SidebarMessage, SidebarModel, SidebarProps };

const guestSharingEnvironments = Stream.unwrap(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    return environments.entries.pipe(
      Stream.map((entries) => entries.map((entry) => entry.environmentId)),
      Stream.changesWith((a, b) => a.length === b.length && a.every((id, i) => id === b[i])),
      Stream.switchMap((ids) =>
        Stream.mergeAll(
          ids.map((id) =>
            Stream.unwrap(Effect.map(SidebarApi.SidebarApi, (api) => api.environmentInfo)).pipe(
              EnvironmentServices.streamInEnvironment(id),
              Stream.map((info) => [id, info.guestSharing] as const),
              Stream.catchCause(() => Stream.empty),
            ),
          ),
          { concurrency: "unbounded" },
        ).pipe(
          Stream.mapAccum(
            () => new Map<string, boolean>(),
            (byId, [id, on]) => {
              const next = new Map(byId).set(id, on);
              return [next, [[...next].filter(([, enabled]) => enabled).map(([key]) => key)]];
            },
          ),
        ),
      ),
      Stream.map((environmentIds) =>
        SidebarMessage.ChangedGuestSharingEnvironments({ environmentIds }),
      ),
    );
  }),
).pipe(Stream.catchCause(() => Stream.empty));

/** The environments that are down, as apps/web's rows read each thread's connection phase. */
/** apps/web's environment identities: every saved machine's name, which search matches. */
const environmentLabels = Stream.unwrap(
  Effect.map(Environments.Environments, (environments) => environments.entries),
).pipe(
  Stream.map((entries): Record<string, string> =>
    Object.fromEntries(entries.map((entry) => [entry.environmentId, entry.label])),
  ),
  Stream.changesWith(
    (a, b) =>
      Object.keys(a).length === Object.keys(b).length &&
      Object.entries(a).every(([id, label]) => b[id] === label),
  ),
  Stream.map((labels) => SidebarMessage.ChangedEnvironmentLabels({ labels })),
);

const environmentConnections = Stream.unwrap(
  Effect.map(Environments.Environments, (environments) => environments.entries),
).pipe(
  Stream.map((entries) =>
    Object.fromEntries(
      entries.flatMap((entry) => {
        const connection = environmentConnectionOf(entry);
        return connection === null ? [] : [[entry.environmentId, connection] as const];
      }),
    ),
  ),
  Stream.changesWith(
    (a, b) =>
      Object.keys(a).length === Object.keys(b).length &&
      Object.entries(a).every(([id, connection]) => b[id] === connection),
  ),
  Stream.map((connections) => SidebarMessage.ChangedEnvironmentConnections({ connections })),
);

/**
 * The connected environments whose session was answered without the operate scope, as apps/web's
 * menus read `orchestration:operate`; the host stays the authority on every action.
 */
const readOnlyEnvironments = Environments.operateGrants.pipe(
  Stream.map((granted) =>
    SidebarMessage.ChangedReadOnlyEnvironments({
      environmentIds: [...granted].flatMap(([id, operate]) => (operate ? [] : [id])),
    }),
  ),
);

/** apps/web's `isSidebarUtilityPage`: the pages whose footer offers Back instead of its links. */
const UTILITY_ROUTES: ReadonlySet<string> = new Set([
  "ProjectLanding",
  "PullRequests",
  "Issues",
  "Workflows",
]);
/** Pages Back never returns to: the utility pages, Settings and Usage, and the shell-less ones. */
const NOT_MAIN_APP_ROUTES: ReadonlySet<string> = new Set([
  ...UTILITY_ROUTES,
  "Settings",
  "SettingsSection",
  "Usage",
  "Wrapped",
  "Pair",
  "Welcome",
  "ConnectAgent",
  "ConnectCli",
  "ApproveAgent",
  "Guest",
]);

/** Each page outside the utility pages, as apps/web's `startMainAppLocationTracking` records it. */
const mainAppPages = Stream.unwrap(
  Effect.map(Router.Router, (router) =>
    Stream.concat(Stream.fromEffect(Effect.sync(router.location)), router.changes),
  ),
).pipe(
  Stream.filter((location) => !NOT_MAIN_APP_ROUTES.has(location.route._tag)),
  Stream.map((location) => location.url),
  Stream.changes,
  Stream.map((url) => SidebarMessage.VisitedMainAppPage({ url })),
);

/**
 * apps/web's wait for a file drop's own history entry, keyed by the navigation it waits for: the
 * first navigation after the drop either lands on the thread (the drop's own, perhaps let through
 * by an unsaved-changes prompt), or goes elsewhere, which cancels the drop, as Stay at the prompt
 * does.
 */
export const heldFileDropOutcome = (id: string, dropTarget: ScopedThreadRef | string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const router = yield* Router.Router;
      const registry = yield* AtomRegistry.AtomRegistry;
      const target = AppRoute.print(fileDropRoute(dropTarget));
      const landed = router.changes.pipe(
        Stream.zipWithIndex,
        // The first value is where the drop started; it is the thread only if the drop's own
        // navigation already committed.
        Stream.filter(([location, index]) => index > 0 || location.url === target),
        Stream.map(([location]) =>
          location.url === target
            ? SidebarMessage.ArrivedForFileDrop({ id })
            : SidebarMessage.LeftHeldFileDrop({ id }),
        ),
      );
      const declined = AtomRegistry.toStream(registry, declinedNavigations).pipe(
        Stream.drop(1),
        Stream.map(() => SidebarMessage.LeftHeldFileDrop({ id })),
      );
      return Stream.merge(landed, declined).pipe(Stream.take(1));
    }),
  );

/** apps/web's footer Back: the last main-app page, or home. */
export class ReturnToMainApp extends Command.Service<ReturnToMainApp>()("sidebar/ReturnToMainApp", {
  args: { url: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) =>
        ({ url }) =>
          router.navigate(url).pipe(Effect.as(Component.noop)),
    ),
  );
}

/** Where a file drop's files are attached: the thread, or the unsent draft by its composer key. */
const fileDropRoute = (target: ScopedThreadRef | string) => {
  const draftId = typeof target === "string" ? draftIdOfComposerKey(target) : null;
  return typeof target !== "string"
    ? threadRoute(target)
    : draftId === null
      ? AppRoute.NewThread({ search: {} })
      : AppRoute.Draft({ params: { draftId } });
};

/** apps/web's queuePendingFileDrop for a draft: its composer takes the files in once it shows. */
export class AttachDroppedDraftFiles extends Command.Service<AttachDroppedDraftFiles>()(
  "sidebar/AttachDroppedDraftFiles",
  {
    args: { key: Schema.String, files: Schema.Array(Schema.instanceOf(File)) },
    success: Component.Noop,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ key, files }) =>
          Effect.sync(() => {
            registry.update(PendingFileDrops.family(key), (queued) => [...queued, ...files]);
            return Component.noop;
          }),
    ),
  );
}

/**
 * apps/web's queuePendingFileDrop: dropped files go to the thread's composer, which takes them in
 * as a drop on itself, so they upload to the thread's machine like any file it is given.
 */
export class AttachDroppedFiles extends Command.Service<AttachDroppedFiles>()(
  "sidebar/AttachDroppedFiles",
  {
    args: {
      thread: ScopedThreadRef,
      files: Schema.Array(Schema.instanceOf(File)),
      locale: Schema.String,
    },
    success: SidebarMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ thread, files }) =>
          Effect.sync(() => {
            // Composer drafts are stored under the thread's `threadKey`.
            registry.update(PendingFileDrops.family(threadKey(thread)), (queued) => [
              ...queued,
              ...files,
            ]);
            return SidebarMessage.SucceededAttachFiles({ thread });
          }),
    ),
  );
}

const attachDroppedFiles = (thread: ScopedThreadRef, files: ReadonlyArray<File>) =>
  SidebarDef.update(($) =>
    $.evolve({
      attaching: (refs) => (includesThread(refs, thread) ? refs : [...refs, thread]),
    }).run(AttachDroppedFiles.make({ thread, files, locale: $.reads.i18n.locale })),
  );

/**
 * Reads which threads, which projects' new threads and which new-thread draft sessions have an
 * unsent composer draft. apps/web: a draft holding only pasted keys is one too, and is read again
 * as keys come and go.
 */
const scanUnsentDrafts = (keys: ReadonlyArray<string>) =>
  Stream.unwrap(
    Effect.map(AtomRegistry.AtomRegistry, (registry) =>
      AtomRegistry.toStream(registry, pendingKeyOwnersAtom).pipe(
        Stream.changesWith(
          (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
            left.join("\u0000") === right.join("\u0000"),
        ),
        Stream.switchMap((owners) => scanUnsentDraftsOnce(keys, new Set(owners))),
      ),
    ),
  );

const scanUnsentDraftsOnce = (keys: ReadonlyArray<string>, keyOwners: ReadonlySet<string>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      const sessions = yield* listDraftSessions;
      const candidates = [
        ...keys.map((key) => ({ key, projectKey: undefined, branch: undefined })),
        ...sessions.map((session) => ({
          key: session.composerKey,
          projectKey: session.projectKey,
          branch: session.branch,
        })),
      ];
      const drafts = yield* Effect.forEach(candidates, ({ key, projectKey: ofProject, branch }) =>
        composer.loadDraft(key).pipe(
          Effect.map((loaded): Option.Option<UnsentDraft> => {
            const draft = Option.getOrElse(loaded, () => ({ text: "", attachments: [] }));
            const pendingKeys = keyOwners.has(key);
            return draft.text.trim().length === 0 && draft.attachments.length === 0 && !pendingKeys
              ? Option.none()
              : Option.some({
                  key,
                  ...unsentDraftSummary(draft),
                  ...(pendingKeys ? { pendingKeys } : {}),
                  ...(ofProject === undefined ? {} : { projectKey: ofProject }),
                  ...(branch === undefined ? {} : { branch }),
                });
          }),
        ),
      );
      return Stream.make(
        SidebarMessage.FoundUnsentDrafts({ drafts: drafts.flatMap(Option.toArray) }),
      );
    }),
  );

const THREAD_TRAVERSAL_COMMANDS: ReadonlySet<string> = new Set(["thread.previous", "thread.next"]);
const THREAD_UNDO_COMMAND: ReadonlySet<string> = new Set(["thread.undo"]);
const RECENT_THREAD_COMMANDS: ReadonlySet<string> = new Set([
  "thread.recent.next",
  "thread.recent.previous",
]);
/** apps/web's SHOW_DELAY_MS: a quick Ctrl+Tab flips back without showing the list. */
const RECENT_SWITCHER_SHOW_DELAY = "200 millis";

/** How long the undo notice stays, as apps/web's `showThreadUndoNotice`. */
const UNDO_LIFETIME = "5 seconds";

/** apps/web's INTENT_DELAY_MS: a pointer passing over rows prefetches nothing. */
const INTENT_DELAY = "150 millis";

/** Loads a thread's detail once the mouse rests on its row, so its click paints at once. */
const prefetchThread = ({
  environmentId,
  threadId,
}: ScopedThreadRef): Stream.Stream<
  never,
  never,
  ThreadApi.ThreadApi | EnvironmentServices.EnvironmentServices
> => {
  const prefetch = Stream.fromEffect(
    Effect.sleep(INTENT_DELAY).pipe(
      Effect.andThen(
        Effect.flatMap(Effect.service(ThreadApi.ThreadApi), (api) => api.prefetch(threadId)),
      ),
    ),
  ).pipe(Stream.drain);
  return prefetch.pipe(EnvironmentServices.streamInEnvironment(environmentId));
};

/**
 * apps/web's intent prefetch at pointerdown: a pressed row starts loading its thread in the press
 * itself, so the thread syncs while its view mounts and the click paints its timeline in the first
 * frame. A message's Command would run only after the click's render, too late to overlap it.
 */
const PrefetchPressedThreads = Mount.make(
  "PrefetchPressedThreads",
  { args: { selected: Schema.NullOr(Schema.String) } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const ctx = yield* Effect.context<
        ThreadApi.ThreadApi | EnvironmentServices.EnvironmentServices
      >();
      const runFork = Effect.runForkWith(ctx);
      const primaryThreadApi = yield* ThreadApi.ThreadApi;
      const envServices = yield* EnvironmentServices.EnvironmentServices;
      const primaryId = yield* envServices.primaryId;
      const syncScheduler = new Scheduler.MixedScheduler("sync");
      let selected = initial.selected;
      const onDown = (event: PointerEvent) => {
        if (event.button !== 0 || !(event.target instanceof Element)) return;
        const key = event.target.closest("[data-sidebar-row]")?.getAttribute("data-sidebar-row");
        const thread = threadOfDomKey(key ?? undefined);
        if (thread === undefined || key === selected) return;
        const effect =
          thread.environmentId === primaryId
            ? primaryThreadApi.prefetch(thread.threadId)
            : Effect.flatMap(Effect.service(ThreadApi.ThreadApi), (api) =>
                api.prefetch(thread.threadId),
              ).pipe(EnvironmentServices.inEnvironment(thread.environmentId));
        runFork(effect, { scheduler: syncScheduler });
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => node.addEventListener("pointerdown", onDown, { capture: true })),
        () => Effect.sync(() => node.removeEventListener("pointerdown", onDown, { capture: true })),
      );
      return yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          selected = next.selected;
        }),
      ).pipe(Effect.as(Component.noop));
    }),
);

/** The projects to scan, as `[projectKey, cwd, faviconPath]` entries in JSON. */
const faviconScanKey = (
  projects: ReadonlyArray<{
    readonly ref: ScopedProjectRef;
    readonly workspaceRoot: string;
    readonly faviconPath?: string | null | undefined;
  }>,
) => {
  const entries = projects
    .map((project) =>
      JSON.stringify([projectKey(project.ref), project.workspaceRoot, project.faviconPath ?? null]),
    )
    .filter((entry, index, all) => all.indexOf(entry) === index);
  return entries.length === 0 ? "" : `[${entries.join(",")}]`;
};

/** Each project's own icon from the shared favicon atoms; the key is `faviconScanKey`'s. */
const scanProjectFavicons = (key: string) => {
  const entries: ReadonlyArray<readonly [string, string, string | null]> =
    key.length === 0 ? [] : JSON.parse(key);
  const targets = entries.map(([id, cwd, faviconPath]) => ({
    id,
    environmentId: parseProjectKey(id).environmentId,
    cwd,
    faviconPath,
  }));
  // One stream per project: a folder whose icon never resolves must not hold back the rest.
  return Stream.unwrap(
    Effect.map(ProjectFavicons.ProjectFavicons, (favicons) =>
      Stream.mergeAll(
        targets.map((target) => favicons.stream([target])),
        { concurrency: "unbounded" },
      ),
    ),
  ).pipe(
    Stream.mapAccum(
      (): Record<string, string | null> => ({}),
      (found, next) => {
        const merged = { ...found, ...next };
        return [merged, [merged]] as const;
      },
    ),
    Stream.map((favicons) => SidebarMessage.FoundProjectFavicons({ favicons })),
  );
};

const settingsOf = (settings: ClientSettings): SidebarSettings => ({
  workingShelf: settings.sidebarWorkingShelfEnabled,
  projectFolders: settings.boringSidebarEnabled,
  confirmThreadDelete: settings.confirmThreadDelete,
  confirmThreadArchive: settings.confirmThreadArchive,
  confirmThreadUnpin: settings.confirmThreadUnpin,
  identificationMode: settings.environmentIdentificationMode,
  rowLayout: settings.sidebarRowLayout,
  projectSortOrder: settings.sidebarProjectSortOrder,
  interfaceFontSize: settings.fontSizeInterface,
});

/** apps/web's SIDEBAR_COLLAPSE_DRAG_RATIO: let go below a quarter of the minimum, it closes. */
const COLLAPSE_DRAG_RATIO = 0.75;

type ResizeDrag =
  | { readonly _tag: "Resized"; readonly width: number }
  | { readonly _tag: "Released"; readonly width: number }
  | { readonly _tag: "PassedCollapse" }
  | { readonly _tag: "Collapsed" }
  | { readonly _tag: "CancelledCollapse" }
  | { readonly _tag: "DoubleClicked" };

/**
 * Drags the sidebar's edge: reports each width while the pointer is held, and the last on release.
 * Past the collapse threshold it reports that once, and on release that it was let go there. The
 * main column keeps its own minimum width. As apps/web, an interrupted drag keeps its width but
 * never collapses, and a double-click whose second press dragged resets nothing.
 */
export const TrackSidebarResize = Mount.makeStream(
  "TrackSidebarResize",
  { args: { minWidth: Schema.Number } },
  (node: HTMLElement, { minWidth: initialMinWidth }, changes) =>
    Stream.callback<ResizeDrag>(
      Effect.fnUntraced(function* (queue) {
        let minWidth = initialMinWidth;
        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            minWidth = args.minWidth;
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            let dragging = false;
            let moved = false;
            let startX = 0;
            let last: ResizeDrag | null = null;
            const onDown = (event: PointerEvent) => {
              if (event.button !== 0) return;
              dragging = true;
              moved = false;
              startX = event.clientX;
              last = null;
              event.preventDefault();
            };
            const onMove = (event: PointerEvent) => {
              if (!dragging) return;
              if (Math.abs(event.clientX - startX) > 2) moved = true;
              const raw = event.clientX - (node.parentElement?.getBoundingClientRect().left ?? 0);
              if (raw < minWidth * (1 - COLLAPSE_DRAG_RATIO)) {
                if (last?._tag !== "PassedCollapse") {
                  last = { _tag: "PassedCollapse" };
                  Queue.offerUnsafe(queue, last);
                }
                return;
              }
              last = {
                _tag: "Resized",
                width: Math.min(maxWidthOf(minWidth, window.innerWidth), clampWidth(raw, minWidth)),
              };
              Queue.offerUnsafe(queue, last);
            };
            const end = (interrupted: boolean) => {
              if (!dragging) return;
              dragging = false;
              if (last === null) return;
              Queue.offerUnsafe(
                queue,
                last._tag === "Resized"
                  ? { _tag: "Released", width: last.width }
                  : { _tag: interrupted ? "CancelledCollapse" : "Collapsed" },
              );
            };
            const onUp = () => end(false);
            const onInterrupt = () => end(true);
            // A drag begun on the second press of a double-click still ends in a dblclick.
            const onDoubleClick = () => {
              if (!moved) Queue.offerUnsafe(queue, { _tag: "DoubleClicked" });
            };
            node.addEventListener("pointerdown", onDown);
            node.addEventListener("dblclick", onDoubleClick);
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onInterrupt);
            window.addEventListener("blur", onInterrupt);
            return () => {
              node.removeEventListener("pointerdown", onDown);
              node.removeEventListener("dblclick", onDoubleClick);
              window.removeEventListener("pointermove", onMove);
              window.removeEventListener("pointerup", onUp);
              window.removeEventListener("pointercancel", onInterrupt);
              window.removeEventListener("blur", onInterrupt);
            };
          }),
          (cleanup) => Effect.sync(cleanup),
        );
      }),
    ),
);

/**
 * apps/web's list motion: rows slide to new places and fade in and out (sidebarListMotion).
 * Also as apps/web, Cmd/Ctrl+A on a row selects nothing rather than the whole window.
 */
const MountSidebarList = Mount.make("MountSidebarList", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const stopMotion = observeSidebarListMotion(node);
      const releaseSelectAll = holdSelectAllWithin(node);
      return () => {
        releaseSelectAll();
        stopMotion();
      };
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.andThen(Effect.never)),
);

/** Reports the natural width of the header's title, which the sidebar's minimum follows. */
const MeasureSidebarTitle = Mount.makeStream(
  "MeasureSidebarTitle",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<number>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const observer = new ResizeObserver(([entry]) => {
            Queue.offerUnsafe(
              queue,
              Math.ceil(entry?.borderBoxSize[0]?.inlineSize ?? node.offsetWidth),
            );
          });
          observer.observe(node);
          return observer;
        }),
        (observer) => Effect.sync(() => observer.disconnect()),
      ),
    ).pipe(Stream.changes),
);

/** `refs` with `project` added, or taken out when it is there. */
const toggledProject = (refs: ReadonlyArray<ScopedProjectRef>, project: ScopedProjectRef) =>
  includesProject(refs, project)
    ? refs.filter((ref) => !sameProjectRef(ref, project))
    : [...refs, project];

/** The listed thread a draft's storage key names. */
const draftThreadOf = (props: SidebarProps, key: string) =>
  props.threads.find((thread) => threadKey(thread.ref) === key)?.ref;

/** The desktop title bar's back or forward button, beside the wordmark as in apps/web. */
const historyButton = (
  h: Html.H<SidebarMessage>,
  onBackdrop: boolean,
  direction: "back" | "forward",
  label: string,
) =>
  sidebarTip(h, {
    id: `history-${direction}`,
    label,
    side: "bottom",
    element: Button(h, {
      variant: onBackdrop ? "media-ghost" : "ghost",
      size: "icon-sm",
      onPress: SidebarMessage.PressedHistory({ direction }),
    })
      .attr("aria-label", label)
      .children(LucideIcon(h, direction === "back" ? ArrowLeft : ArrowRight, { size: 14 })),
  });

/** Opens a thread's menu. */
/** What the hover card draws for `thread`, from its machine's config as apps/web reads it. */
function previewCardOptions(
  h: { readonly props: SidebarProps; readonly queries: Parameters<typeof ctxOf>[2]["queries"] },
  m: M,
  model: SidebarModel,
  derived: SidebarDerived,
  thread: SidebarThread | undefined,
  avatar: SidebarProject | undefined,
) {
  const environmentId = thread?.ref.environmentId;
  const configResult = h.queries.configs.find(
    ({ args }) => args.environmentId === environmentId,
  )?.result;
  const config =
    configResult !== undefined && AsyncResult.isSuccess(configResult)
      ? configResult.value
      : undefined;
  const providers = config?.providers ?? [];
  const provider = providers.find((candidate) => candidate.instanceId === thread?.provider);
  const model_ = provider?.models.find((candidate) => candidate.slug === thread?.model);
  const nameOf = (instanceId: string) => {
    const known = providers.find((candidate) => candidate.instanceId === instanceId);
    return known === undefined ? instanceId : resolveProviderInstanceDisplayName(known);
  };
  const group = thread === undefined ? undefined : projectOf(derived, thread.groupProject);
  return {
    thread,
    project: avatar,
    projectLabel: group?.repoName ?? group?.title ?? null,
    environmentLabel:
      environmentId === undefined
        ? null
        : (model.environmentLabels[environmentId] ??
          thread?.environmentLabel ??
          h.props.environmentLabel ??
          null),
    machineKind: resolveEnvironmentMachineKind(config ?? null),
    brand:
      thread === undefined || provider === undefined
        ? null
        : subagentBrand(providers, {
            providerInstanceId: thread.provider,
            driver: provider.driver,
            remote: null,
          }),
    modelLabel:
      thread === undefined
        ? ""
        : model_ === undefined || provider === undefined
          ? thread.model
          : triggerModelName(model_, provider.driver),
    previousProviders: (thread?.providerInstanceHistory ?? [])
      .filter((instanceId) => instanceId !== thread?.provider)
      .map(nameOf),
    runningTerminals:
      thread === undefined
        ? 0
        : runningTerminalsFor(model.runningTerminals, threadKey(thread.ref)).length,
    hostPressureNote:
      thread === undefined
        ? null
        : threadHostPressureNote(
            hostPressureOf(model.hostPressures, thread.ref.environmentId),
            thread.ref.threadId,
            true,
            m,
          ),
    checkout: {
      cwd: thread?.worktreePath ?? avatar?.workspaceRoot ?? null,
      tracksFolders: avatar?.tracksFolders === true,
      comparedBranch:
        thread === undefined
          ? null
          : (branchCheckOf(thread, avatar?.workspaceRoot)?.branch ?? null),
    },
    // apps/web lists linked pull requests once the thread's machine has answered.
    listsPullRequests: config !== undefined,
  };
}

const openedThreadMenu = (thread: ScopedThreadRef, x: number, y: number) =>
  SidebarDef.update(($) => {
    // Search results aren't selectable rows, so they always act on their own thread.
    const menu = threadMenuOf(ctxFor($).derived.searching ? [] : $.model.selection, thread, x, y);
    return $.combine(openThreadMenu(menu));
  });

const openedDraftMenu = (draft: string, x: number, y: number) =>
  SidebarDef.update(($) => {
    const menu = { target: "draft" as const, draft, x, y, submenu: null };
    return $.evolve({ menu });
  });

/** Some machine answered the typed query and another is still answering, before the order held. */
const messageOrderSettling = (
  model: Pick<SidebarModel, "search" | "messageOrder">,
  queries: Parameters<typeof messageSearchOf>[0],
) => {
  const searched = model.search.trim();
  const search = messageSearchOf(queries);
  return (
    searched.length > 0 &&
    !(model.messageOrder?.query === searched && model.messageOrder.locked) &&
    answered(search) !== null &&
    messageSearchWaiting(search)
  );
};

/** apps/web's `holdOrder`: the pointer touched the results while the order could still move. */
const touchedSearchResults = (
  model: Pick<SidebarModel, "search" | "messageOrder">,
  queries: Parameters<typeof messageSearchOf>[0],
) =>
  messageOrderSettling(model, queries)
    ? SidebarMessage.SettledMessageOrder({ query: model.search.trim() })
    : undefined;

const endedCollapsePreview = SidebarDef.update(($) =>
  $.model.collapsePreview
    ? $.evolve({ collapsePreview: false }).emit(
        SidebarEvents.PreviewedCollapse({ collapsing: false }),
      )
    : $,
);

const nav = (target: Parameters<typeof SidebarEvents.RequestedNavigate>[0]["target"]) =>
  SidebarEvents.RequestedNavigate({ target });

const recentSearchId = (index: number) => `sidebar-recent-search-${index}`;

// apps/web's chip in the empty list, lighter than an outline button.
const EMPTY_LIST_CHIP =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground";

/** The open menu, in this window or in the pop-out it was asked from. */
function sidebarMenu(
  h: Html.H<SidebarMessage>,
  menu: SidebarMenu,
  items: ReadonlyArray<SidebarMenuItem>,
  label: string,
) {
  const popout = menu.target === "thread" || menu.target === "bulk" ? menu.popout : undefined;
  if (popout === undefined) return SidebarContextMenu(h, menu, items, label, sidebarMenuMessages);
  return h.div
    .key(`popout-menu:${threadKey(popout)}`)
    .attr("hidden", "")
    .onMount(
      SidebarPopoutMenu({ popout, menu, items, label }).pipe(
        Mount.map((result: PopoutMenuResult) => {
          switch (result._tag) {
            case "Dismissed":
              return SidebarMessage.DismissedMenu();
            case "Picked":
              return SidebarMessage.PressedMenuItem({ menuItemId: result.menuItemId });
            case "OpenedSubmenu":
              return SidebarMessage.OpenedSubmenu({ menuItemId: result.menuItemId });
            case "ClosedSubmenu":
              return SidebarMessage.ClosedSubmenu();
            case "PickedSubmenuItem":
              return SidebarMessage.PickedSubmenuItem({
                menuItemId: result.menuItemId,
                menu: result.menu,
              });
          }
        }),
      ),
    );
}

/** A dialog a pop-out's menu opened, drawn in that window. */
function popoutDialog(
  h: Html.H<SidebarMessage>,
  popout: ScopedThreadRef,
  locale: string,
  dialog: Omit<PopoutDialogArgs, "popout" | "locale">,
) {
  const kind =
    dialog.confirm !== undefined
      ? "confirm"
      : dialog.guestShare !== undefined
        ? "guest-share"
        : dialog.group !== undefined
          ? "group"
          : "snooze";
  return h.div
    .key(`popout-dialog:${kind}:${threadKey(popout)}`)
    .attr("hidden", "")
    .onMount(
      SidebarPopoutDialog({ popout, locale, ...dialog }).pipe(
        Mount.map((message: SidebarMessage) => message),
      ),
    );
}

export const SidebarNoDeps = SidebarDef.make({
  init: () => {
    return {
      shortcutContext: {},
      search: "",
      searchHighlight: null,
      searchKeyboardHighlight: false,
      messageOrder: null,
      searchFileDrop: null,
      leasedRows: [],
      recentSearchesOpen: false,
      recentHighlight: null,
      hiddenNavigationEntries: [],
      settledVisibleCount: SETTLED_INITIAL_COUNT,
      projectFilterOpen: false,
      projectQuery: "",
      projectActive: null,
      environmentFilterExpanded: false,
      ...initialProjectLayout(),
      addProjectPath: null,
      foldersShowingAll: [],
      menu: null,
      reentryRename: null,
      renaming: null,
      selection: [],
      selectionAnchor: null,
      confirm: null,
      customSnooze: null,
      groupDialog: null,
      undo: null,
      dragging: null,
      draggingGroup: null,
      dropSlot: null,
      jumpHints: false,
      recentVisits: [],
      recentSwitcher: null,
      mainAppUrl: null,
      resizingWidth: null,
      undoHeldKey: null,
      collapsePreview: false,
      focusedRow: null,
      titleWidth: 0,
      error: null,
      // Like apps/web, no stage artwork or pill until the stored settings arrive.
      settings: { ...settingsOf(DEFAULT_CLIENT_SETTINGS), identificationMode: "none" },
      environment: SidebarApi.DEFAULT_ENVIRONMENT_INFO,
      guestSharingEnvironments: [],
      environmentConnections: {},
      environmentLabels: {},
      readOnlyEnvironments: [],
      workspaceMoveEnvironments: [],
      hostPressures: [],
      runningTerminals: {},
      issueStates: {},
      drafts: [],
      previewThread: null,
      badgeHovered: false,
      intentThread: null,
      snoozeMenuThread: null,
      attaching: [],
      guestShare: null,
      olderSettled: EMPTY_OLDER_SETTLED,
      favicons: {},
    };
  },
  update: {
    ChangedShortcutContext: ($, { values }) => $.evolve({ shortcutContext: values }),
    // The message search follows `search` through the `messageSearch` query.
    UpdatedSearch: ($, { value }) =>
      $.evolve({
        search: value,
        searchHighlight: null,
        searchKeyboardHighlight: false,
        ...(value.trim().length > 0 ? { recentSearchesOpen: false } : {}),
      }),
    ChangedRowLeases: ($, { rows }) => $.evolve({ leasedRows: rows }),
    HighlightedSearchResult: ($, { thread }) => $.combine(hoveredSearchResult(thread)),
    PressedClearSearch: ($) => $.combine(clearSearch),
    PressedSearchKey: ($, { key, held }) => $.combine(pressedSearchKey(key, held)),
    AnsweredMessageSearch: ($) => $.combine(answeredMessageSearch),
    SettledMessageOrder: ($, { query }) => $.combine(settledMessageOrder(query)),
    ClickedSearch: ($) => $.combine(clickedSearch),
    BlurredSearch: ($) => $.evolve({ recentSearchesOpen: false, recentHighlight: null }),
    PickedRecentSearch: ($, { query }) => $.combine(pickedRecentSearch(query)),
    HighlightedRecentSearch: ($, { query }) =>
      $.evolve({ recentHighlight: query, searchKeyboardHighlight: false }),
    PressedClearSearchHistory: ($) => $.combine(clearedSearchHistory),
    ToggledSnoozed: ($) => $.combine(toggledShelf("snoozed")),
    UpdatedGroupName: ($, { value }) =>
      $.evolve({
        groupDialog: (dialog) => (dialog == null ? dialog : { ...dialog, name: value }),
      }),
    ChangedGroupIcon: ($, { icon }) =>
      $.evolve({
        groupDialog: (dialog) => {
          if (dialog == null) return dialog;
          if (icon !== null) return { ...dialog, icon, iconInvalid: false };
          const { icon: _invalid, ...rest } = dialog;
          return { ...rest, iconInvalid: true };
        },
      }),
    PressedRemoveGroupIcon: ($) =>
      $.evolve({
        groupDialog: (dialog) => {
          if (dialog == null) return dialog;
          const { icon: _removed, ...rest } = dialog;
          return { ...rest, iconInvalid: false };
        },
      }),
    SubmittedGroupDialog: ($, { group }) => $.combine(submittedGroupDialog(group)),
    ClosedGroupDialog: ($) =>
      $.model.groupDialog?.saving === true ? $.model : $.evolve({ groupDialog: null }),
    SavedGroupDialog: ($, { failed, message }) => $.combine(savedGroupDialog(failed, message)),
    DroppedOnGroupHeading: ($, { groupId, section, dragged }) =>
      $.combine(droppedOnGroupHeading(groupId, section, dragged)),
    DroppedGroup: ($, input) => $.combine(droppedGroup(input)),
    // Only that thread's menu: the sidebar's selection is not what was right-clicked. As
    // apps/web's origin menu, it has no title to edit, so Rename is off.
    ReceivedThreadMenuRequest: ($, { thread, x, y, popout }) =>
      $.evolve({
        menu: {
          target: "thread",
          thread,
          x,
          y,
          submenu: null,
          origin: true,
          ...(popout === undefined ? {} : { popout }),
        },
      }),
    ReceivedGroupRequest: ($, { threads }) =>
      $.evolve({ groupDialog: { kind: "add", threads, group: null, name: "" } }),
    ToggledThreadGroup: ($, { section, groupId }) =>
      $.combine(toggledThreadGroup(section, groupId)),
    ToggledSettled: ($) => $.combine(toggledShelf("settled")),
    ToggledWorking: ($) => $.combine(toggledShelf("working")),
    // A failed read retries before the shelf grows, as apps/web's Retry.
    PressedShowMoreSettled: ($) =>
      $.combine(ctxFor($).derived.olderFailed ? retryOlderSettled : showMoreSettled),
    ToggledProjectFilter: ($) =>
      $.evolve({
        projectFilterOpen: (open) => !open,
        projectQuery: "",
        projectActive: null,
        addProjectPath: null,
        // apps/web opens the environment list while it hides a machine.
        environmentFilterExpanded: ($.props.environmentFilter?.excluded.length ?? 0) > 0,
      }),
    ToggledEnvironmentFilterList: ($) =>
      $.evolve({ environmentFilterExpanded: (expanded) => !expanded }),
    ChangedEnvironmentFilter: ($, { excluded }) => $.combine(environmentFilterChanged(excluded)),
    ClosedProjectFilter: ($) =>
      $.model.projectFilterOpen
        ? $.evolve({
            projectFilterOpen: false,
            projectQuery: "",
            projectActive: null,
            addProjectPath: null,
          })
        : $.model,
    PressedProjectRowAction: ($, { project, menuItemId, held }) =>
      held === true ? $.model : $.combine(projectMenuAction(project, menuItemId)),
    UpdatedProjectQuery: ($, { value }) => $.evolve({ projectQuery: value, projectActive: null }),
    SelectedProjectFilter: ($, { project }) =>
      $.combine(scopedTo(project === null ? [] : [project])).evolve({
        projectFilterOpen: false,
        projectQuery: "",
      }),
    PressedClearProjectScope: ($, { keyboard }) => $.combine(clearedProjectScope(keyboard)),
    ToggledProjectInFilter: ($, { project }) =>
      $.combine(scopedTo(toggledProject($.model.projectScope, project), project)),
    PressedProjectQueryKey: ($, { key, shift }) => {
      if (key === "Escape") {
        return $.evolve({ projectFilterOpen: false, projectQuery: "", projectActive: null });
      }
      // The rows as the popover draws them; the active one is an id into them.
      const rows = filterProjectsByQuery(ctxFor($).derived.orderedProjects, $.model.projectQuery);
      const active = rows.find((project) => projectKey(project.ref) === $.model.projectActive);
      if (key === "ArrowDown" || key === "ArrowUp") {
        if (rows.length === 0) return $.model;
        const at = active === undefined ? -1 : rows.indexOf(active);
        const next =
          at === -1
            ? key === "ArrowDown"
              ? 0
              : rows.length - 1
            : (at + (key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
        const nextKey = projectKey(rows[next]!.ref);
        // Focus stays in the field (`aria-activedescendant`); the list scrolls to the active row.
        return $.evolve({ projectActive: nextKey });
      }
      const q = $.model.projectQuery.trim();
      const picked =
        active ??
        $.props.projects.find(
          (project) => project.archived !== true && comboboxContains(project.title, q),
        );
      if (!picked) return $.model;
      return shift
        ? $.combine(scopedTo(toggledProject($.model.projectScope, picked.ref), picked.ref))
        : $.combine(scopedTo([picked.ref])).evolve({
            projectFilterOpen: false,
            projectQuery: "",
            projectActive: null,
          });
    },
    // apps/web adds projects in the palette: the machine first, then the source.
    PressedAddProject: ($) =>
      $.evolve({ projectFilterOpen: false, projectQuery: "", addProjectPath: null }).emit(
        SidebarEvents.RequestedAddProject(),
      ),
    UpdatedAddProjectPath: ($, { value }) => $.evolve({ addProjectPath: value }),
    SubmittedAddProject: ($) => $.combine(submitAddProject),
    CancelledAddProject: ($) => $.evolve({ addProjectPath: null }),
    ToggledProjectFolder: ($, { project }) => $.combine(toggledFolder(project)),
    ResolvedProjectScope: ($) => $.combine(resolvedProjectScope),
    PressedFolderShowMore: ($, { project }) =>
      $.evolve({ foldersShowingAll: (refs) => toggledProject(refs, project) }),
    ClickedThread: ($, input) => $.combine(clickedThread(input)),
    PressedThreadKey: ($, { thread, key, shift }) => {
      if (key === "F2") return $.combine(startRename(thread));
      if (key === "ContextMenu" || (key === "F10" && shift)) {
        return $.combine(openedThreadMenu(thread, sidebarWidthOf($.model, $.reads) - 24, 120));
      }
      if (key === "Enter" || key === " ") {
        return $.emit(selectedThreadEvent(ctxFor($), thread));
      }
      return $.model;
    },
    PressedTreeKey: ($, { row, key }) => $.combine(pressedTreeKey(row, key)),
    FocusedThreadRow: ($, { row }) => $.combine(focusedThreadRow(row)),
    LeftThreadRow: ($, { row }) => $.combine(leftThreadRow(row)),
    MovedFocusedThread: ($, { shelf }) => $.combine(movedFocusedThread(shelf)),
    RestedOnThread: ($, { thread }) => $.evolve({ intentThread: thread }),
    DoubleClickedThread: ($, { thread }) =>
      $.combine(startRename(thread)).evolve({ reentryRename: null }),
    PressedReentryRename: ($) => {
      const thread = $.model.reentryRename;
      return thread === null
        ? $.evolve({ reentryRename: null })
        : $.combine(startRename(thread)).evolve({ reentryRename: null });
    },
    DisarmedReentryRename: ($) => $.evolve({ reentryRename: null }),
    RightClickedThread: ($, { thread, x, y }) => $.combine(openedThreadMenu(thread, x, y)),
    RightClickedProject: ($, { project, x, y }) => {
      const menu = { target: "project" as const, project, x, y, submenu: null };
      return $.evolve({ menu });
    },
    RightClickedDraft: ($, { key, x, y }) => $.combine(openedDraftMenu(key, x, y)),
    OpenedGroupMenu: ($, { groupId, section, x, y }) =>
      $.combine(openedGroupMenu(groupId, section, x, y)),
    PressedDraftMenuKey: ($, { key }) =>
      $.combine(openedDraftMenu(key, sidebarWidthOf($.model, $.reads) - 24, 120)),
    PressedMenuItem: ($, { menuItemId }) => $.combine(pressedMenuItem(menuItemId)),
    DismissedMenu: ($) => $.evolve({ menu: null }),
    PickedSubmenuItem: ($, { menuItemId, menu }) => $.combine(pressedMenuItem(menuItemId, menu)),
    OpenedSubmenu: ($, { menuItemId }) =>
      $.evolve({ menu: (menu) => (menu === null ? null : { ...menu, submenu: menuItemId }) }),
    ClosedSubmenu: ($) =>
      $.evolve({ menu: (menu) => (menu === null ? null : { ...menu, submenu: null }) }),
    UpdatedRenameTitle: ($, { value }) =>
      $.evolve({
        renaming: (renaming) => (renaming === null ? null : { ...renaming, title: value }),
      }),
    PressedRenameKey: ($, { key }) => {
      const thread = $.model.renaming?.thread;
      const ended = key === "Escape" ? $.evolve({ renaming: null }) : $.combine(commitRename);
      // apps/web: Enter or Escape leaves focus on the row, not the page, once the field is gone.
      return thread === undefined
        ? ended
        : ended.run(HtmlCommand.focus(ThreadRowRef.at(threadKey(thread)), () => Component.noop));
    },
    BlurredRenameInput: ($) =>
      $.model.renaming?.target === "thread" ? $.combine(commitRename) : $.model,
    PressedNewThread: ($, { project }) =>
      $.evolve({ projectFilterOpen: false }).emit(SidebarEvents.RequestedCreateThread({ project })),
    PressedTogglePinThread: ($, { thread, pinned }) => $.combine(togglePin(thread, pinned)),
    PressedSettleThread: ($, { thread }) => $.combine(settleThreads([thread])),
    PressedHostPressureMove: ($, { thread }) =>
      $.emit(SidebarEvents.RequestedThreadHandoff({ thread })),
    PressedUnsettleThread: ($, { thread }) =>
      $.emit(SidebarEvents.RequestedUnsettleThread({ thread })),
    PressedArchiveThread: ($, { thread }) => $.combine(archiveThread(thread)),
    PressedUnarchiveThread: ($, { thread }) =>
      $.emit(SidebarEvents.RequestedUnarchiveThread({ thread })),
    PressedSnoozeThread: ($, { thread }) => $.combine(snoozeDefault(thread)),
    PressedUnsnoozeThread: ($, { thread }) =>
      $.emit(SidebarEvents.RequestedUnsnoozeThread({ thread })),
    PressedDismissWoke: ($, { thread }) => $.combine(dismissWoke(thread)),
    PressedPullRequestBadge: ($, { thread, url }) =>
      $.emit(SidebarEvents.RequestedOpenPullRequest({ thread, url })),
    PressedDeleteThread: ($, { thread }) => $.emit(SidebarEvents.RequestedDeleteThread({ thread })),
    PressedUndo: ($) => $.combine(runUndo),
    PressedUndoKey: ($, { code }) => $.combine(runUndo, ($) => $.evolve({ undoHeldKey: code })),
    RepeatedUndoKey: ($) => $.model,
    ReleasedUndoShortcut: ($) =>
      $.evolve({
        undoHeldKey: null,
        undo: (undo) => (undo === null ? null : { ...undo, claimsShortcut: false }),
      }),
    ExpiredUndo: ($, { token }) =>
      $.model.undo?.token === token ? $.evolve({ undo: null }) : $.model,
    ConfirmedDialog: ($) => $.combine(confirmDialog),
    CancelledDialog: ($) =>
      $.evolve({
        confirm: null,
        customSnooze: null,
        renaming: null,
        guestShare: null,
        // A closed pop-out window takes its group dialog with it, unless it is saving.
        groupDialog: (dialog) =>
          dialog?.popout !== undefined && dialog.saving !== true ? null : dialog,
      }),
    PickedCustomSnooze: ($, { snoozedUntil }) => $.combine(snoozeCustomUntil(snoozedUntil)),
    PressedSnoozeOptions: ($) =>
      $.evolve({ customSnooze: null }).emit(SidebarEvents.RequestedSnoozeSettings()),
    ReceivedAdvanceRequest: ($, { seq, from, wrap }) =>
      $.combine(advanceFromThread(seq, from, wrap === true)),
    PressedShortcut: ($, { command }) =>
      command === "chat.newWithoutProject"
        ? $.run(startWithoutProject($.props.selectedThread?.environmentId))
        : $.combine(pressedShortcut(command)),
    PressedEscape: ($) => $.combine(pressedEscape),
    // The recent threads list hides the jump hints, as apps/web's.
    HeldJumpModifier: ($) =>
      $.model.jumpHints || $.model.recentSwitcher !== null
        ? $.model
        : $.evolve({ jumpHints: true }),
    ReleasedJumpModifier: ($) => ($.model.jumpHints ? $.evolve({ jumpHints: false }) : $.model),
    VisitedThread: ($, { key }) => $.combine(visitedThread(key)),
    PressedRecentThreads: ($, { backwards, ctrl }) =>
      $.combine(pressedRecentThreads(backwards, ctrl)),
    PressedRecentSwitcherKey: ($, { key, ctrl, shift, command }) => {
      const event = switcherKeyEvent({ key, ctrlKey: ctrl, shiftKey: shift }, command);
      return event === null ? $.model : $.combine(steppedRecentSwitcher(event));
    },
    ReleasedRecentSwitcherControl: ($) => $.combine(steppedRecentSwitcher({ type: "commit" })),
    ElapsedRecentSwitcherDelay: ($) => $.combine(steppedRecentSwitcher({ type: "show" })),
    CancelledRecentSwitcher: ($) => $.combine(steppedRecentSwitcher({ type: "cancel" })),
    ChoseRecentThread: ($, { index }) =>
      $.combine(steppedRecentSwitcher({ type: "choose", index })),
    StartedThreadDrag: ($, { thread, section }) =>
      $.evolve({ dragging: { thread, section }, menu: null }),
    EndedThreadDrag: ($) => $.evolve({ dragging: null, dropSlot: null, threadMoveOver: null }),
    StartedGroupDrag: ($, { groupId, section }) =>
      $.evolve({ draggingGroup: { groupId, section }, menu: null }),
    EndedGroupDrag: ($) => $.evolve({ draggingGroup: null, dropSlot: null }),
    DraggedOverThread: ($, input) => $.combine(draggedOverThread(input)),
    DraggedOverGroupHeading: ($, { groupId, section }) =>
      $.combine(draggedOverGroupHeading(groupId, section)),
    LeftDropRow: ($, { row }) => $.combine(leftDropRow(row)),
    DraggedOverProjectFolder: ($, { project }) => $.combine(draggedOverProjectFolder(project)),
    LeftProjectFolder: ($, { project }) => $.combine(leftProjectFolder(project)),
    DroppedOnProjectFolder: ($, { project, dragged }) =>
      $.combine(droppedOnProjectFolder(project, dragged)),
    StartedProjectDrag: ($, { project }) =>
      $.evolve({ projectDrag: projectKey(project), menu: null }),
    EndedProjectDrag: ($) => $.evolve({ projectDrag: null, threadMoveOver: null }),
    DroppedProjectOnFolder: ($, { project }) => $.combine(droppedProjectOnFolder(project)),
    DroppedOnThread: ($, input) => $.combine(droppedOnThread(input)),
    DroppedOnSection: ($, { section, dragged }) => $.combine(droppedOnSection(section, dragged)),
    ResizedSidebar: ($, { width }) =>
      $.combine(endedCollapsePreview).evolve({
        resizingWidth: clampWidth(
          width,
          minWidthOf($.model.titleWidth, $.model.settings.interfaceFontSize),
        ),
        collapsePreview: false,
      }),
    DraggedSidebarPastCollapse: ($) =>
      $.model.collapsePreview
        ? $
        : $.evolve({ collapsePreview: true }).emit(
            SidebarEvents.PreviewedCollapse({ collapsing: true }),
          ),
    ReleasedSidebarResize: ($, { width }) =>
      $.combine(endedCollapsePreview)
        .evolve({ resizingWidth: null, collapsePreview: false })
        .run(
          StoredSidebarWidth.set(
            clampWidth(width, minWidthOf($.model.titleWidth, $.model.settings.interfaceFontSize)),
          ),
        ),
    ReleasedSidebarCollapse: ($) =>
      $.combine(endedCollapsePreview)
        .evolve({ resizingWidth: null, collapsePreview: false })
        .emit(SidebarEvents.RequestedCollapseSidebar()),
    // apps/web cancels an interrupted drag past the collapse point: the sidebar stays as it was.
    CancelledSidebarCollapse: ($) =>
      $.combine(endedCollapsePreview).evolve({ resizingWidth: null, collapsePreview: false }),
    // apps/web forgets the saved width, so the sidebar opens at its default again.
    DoubleClickedResizeRail: ($) =>
      $.evolve({ resizingWidth: null }).run(StoredSidebarWidth.set(SIDEBAR_DEFAULT_WIDTH)),
    MeasuredSidebarTitle: ($, { width }) => $.evolve({ titleWidth: width }),
    PressedResizeKey: ($, { key }) => $.combine(resizeByKey(key)),
    FailedSidebarOperation: ($, { message }) => $.evolve({ error: message }),
    DismissedError: ($) => $.evolve({ error: null }),
    PressedToggleTheme: ($) => $.emit(SidebarEvents.RequestedToggleTheme()),
    PressedToggleSidebar: ($) => $.emit(SidebarEvents.RequestedToggleSidebar()),
    PressedOpenCommandPalette: ($) => $.emit(SidebarEvents.RequestedOpenCommandPalette()),
    PressedOpenSettings: ($) => $.emit(SidebarEvents.RequestedOpenSettings()),
    PressedNavigate: ($, { target }) => $.emit(nav(target)),
    PressedBack: ($) => $.run(ReturnToMainApp.make({ url: $.model.mainAppUrl ?? "/" })),
    VisitedMainAppPage: ($, { url }) => $.evolve({ mainAppUrl: url }),
    PressedHome: ($) => $.emit(SidebarEvents.RequestedGoHome()),
    PressedHistory: ($, { direction }) => $.emit(SidebarEvents.RequestedHistory({ direction })),
    ChangedClientSettings: ($, { settings }) => $.evolve({ settings }),
    ChangedHiddenNavigationEntries: ($, { entries }) =>
      $.evolve({ hiddenNavigationEntries: entries }),
    ChangedEnvironment: ($, { environment }) => $.evolve({ environment }),
    ChangedGuestSharingEnvironments: ($, { environmentIds }) =>
      $.evolve({ guestSharingEnvironments: environmentIds }),
    ChangedReadOnlyEnvironments: ($, { environmentIds }) =>
      $.evolve({ readOnlyEnvironments: environmentIds }),
    ChangedEnvironmentLabels: ($, { labels }) => $.evolve({ environmentLabels: labels }),
    ChangedEnvironmentConnections: ($, { connections }) =>
      $.evolve({ environmentConnections: connections }),
    ChangedWorkspaceMoveEnvironments: ($, { environmentIds }) =>
      $.evolve({ workspaceMoveEnvironments: environmentIds }),
    ChangedHostPressures: ($, { entries }) => $.evolve({ hostPressures: entries }),
    FoundUnsentDrafts: ($, { drafts }) => $.evolve({ drafts }),
    ChangedSelectedThread: ($, { thread }) => $.combine(revealedSelectedThread(thread)),
    PressedDiscardDraft: ($, { key }) => $.combine(discardDraft(key)),
    DiscardedDraft: ($, { discarded }) => $.combine(discardedDraft(discarded)),
    RestoredDrafts: ($, { rows, refused }) => $.combine(restoredDrafts(rows, refused)),
    PressedOpenDraft: ($, { key }) => {
      const draftId = draftIdOfComposerKey(key);
      if (draftId !== null) {
        return $.run(
          Router.push(AppRoute, AppRoute.Draft({ params: { draftId } })).pipe(Command.asNoop),
        );
      }
      // A thread's draft is stored under its `threadKey`.
      const thread = key.startsWith("new:") ? undefined : draftThreadOf($.props, key);
      return $.emit(
        thread === undefined
          ? SidebarEvents.RequestedNavigate({ target: "new" })
          : SidebarEvents.SelectedThread({ thread }),
      );
    },
    PressedTerminalBadge: ($, { thread, terminalId }) =>
      $.evolve({ previewThread: null }).emit(
        SidebarEvents.RequestedRevealTerminal({ thread, terminalId }),
      ),
    ChangedRunningTerminals: ($, { terminals }) => $.evolve({ runningTerminals: terminals }),
    FoundIssueStates: ($, { states }) =>
      $.evolve({ issueStates: (known) => ({ ...known, ...states }) }),
    PressedLinkedItemsBadge: ($, { thread }) =>
      $.evolve({ previewThread: null }).emit(SidebarEvents.RequestedShowLinkedItems({ thread })),
    // The badge's tooltip takes the shared HoverGroup popup from the row's card, and gives it back.
    HoveredLinkBadge: ($, { hovered }) => $.evolve({ badgeHovered: hovered }),
    RequestedOpenThreadPreview: ($, { thread }) =>
      $.model.dragging !== null ||
      $.model.menu !== null ||
      $.model.renaming !== null ||
      $.model.badgeHovered
        ? $.model
        : $.evolve({ previewThread: thread }),
    RequestedCloseThreadPreview: ($) => $.evolve({ previewThread: null }),
    PressedSnoozeMenu: ($, { thread }) =>
      $.evolve({
        snoozeMenuThread: (open) => (sameThreadRef(open, thread) ? null : thread),
        previewThread: null,
      }),
    ClosedSnoozeMenu: ($) => $.evolve({ snoozeMenuThread: null }),
    PickedSnoozePreset: ($, { thread, presetId }) =>
      $.combine(pickedSnoozePreset(thread, presetId)),
    EnteredFolderDropZone: ($) => $.evolve({ folderDropActive: true }),
    LeftFolderDropZone: ($) => $.evolve({ folderDropActive: false }),
    DroppedOnThreadList: ($, { files }) =>
      $.evolve({ folderDropActive: false }).run(
        OpenDroppedFolders.make({
          files,
          projects: $.props.projects.map((project) => ({
            projectId: project.id,
            environmentId: project.environmentId,
            workspaceRoot: project.workspaceRoot,
            archived: project.archived === true,
          })),
          locale: $.reads.i18n.locale,
        }).pipe(
          Command.map(({ opened, notices }) =>
            SidebarMessage.CompletedOpenDroppedFolders({
              opened,
              notice:
                notices.length === 0
                  ? null
                  : notices.map((notice) => `${notice.title}. ${notice.description}`).join("\n"),
            }),
          ),
        ),
      ),
    CompletedOpenDroppedFolders: ($, { opened, notice }) => {
      const last = opened.at(-1);
      const step = notice === null ? $.evolve({}) : $.evolve({ error: notice });
      return last === undefined
        ? step
        : step.emit(SidebarEvents.RequestedCreateThread({ project: last }));
    },
    // A drop ends the search result's drag-over ring.
    DroppedFilesOnThread: ($, { thread, files }) =>
      $.combine(($) =>
        files.length === 0
          ? $.model
          : sameThreadRef($.props.selectedThread, thread)
            ? $.combine(attachDroppedFiles(thread, files))
            : // As apps/web: the files go to the composer only once this drop's own navigation
              // commits, so one an unsaved-changes prompt stops waits for Leave, and Stay cancels it.
              (() => {
                const count = ($.model.fileDrops ?? 0) + 1;
                const id = `sidebar-file-drop-${count}`;
                return $.evolve({
                  fileDrops: count,
                  heldFileDrop: { id, target: thread, files },
                }).run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop));
              })(),
      ).evolve({ searchFileDrop: null }),
    EnteredSearchResultFileDrop: ($, { thread }) => $.evolve({ searchFileDrop: threadKey(thread) }),
    LeftSearchResultFileDrop: ($, { thread }) =>
      $.model.searchFileDrop === threadKey(thread) ? $.evolve({ searchFileDrop: null }) : $.model,
    DroppedFilesOnDraft: ($, { key, files }) => {
      const cleared = $.evolve({ draftFileDrop: null });
      if (files.length === 0 || draftIdOfComposerKey(key) === null) return cleared;
      if ($.props.activeDraftKey === key) {
        return cleared.run(AttachDroppedDraftFiles.make({ key, files }));
      }
      const count = ($.model.fileDrops ?? 0) + 1;
      return cleared
        .evolve({
          fileDrops: count,
          heldFileDrop: { id: `sidebar-file-drop-${count}`, target: key, files },
          selection: [],
        })
        .run(Router.push(AppRoute, fileDropRoute(key)).pipe(Command.asNoop));
    },
    EnteredDraftFileDrop: ($, { key }) => $.evolve({ draftFileDrop: key }),
    LeftDraftFileDrop: ($, { key }) =>
      $.model.draftFileDrop === key ? $.evolve({ draftFileDrop: null }) : $.model,
    ArrivedForFileDrop: ($, { id }) => {
      const held = $.model.heldFileDrop;
      if (held === undefined || held.id !== id) return $.model;
      const { target, files } = held;
      return typeof target === "string"
        ? $.evolve({ heldFileDrop: undefined }).run(
            AttachDroppedDraftFiles.make({ key: target, files }),
          )
        : $.combine(
            ($) => $.evolve({ heldFileDrop: undefined }),
            attachDroppedFiles(target, files),
          );
    },
    LeftHeldFileDrop: ($, { id }) =>
      $.model.heldFileDrop?.id === id ? $.evolve({ heldFileDrop: undefined }) : $.model,
    SucceededAttachFiles: ($, { thread }) =>
      $.evolve({ attaching: (refs) => refs.filter((ref) => !sameThreadRef(ref, thread)) }).emit(
        SidebarEvents.SelectedThread({ thread }),
      ),
    FailedAttachFiles: ($, { thread, message }) =>
      $.evolve({
        attaching: (refs) => refs.filter((ref) => !sameThreadRef(ref, thread)),
        error: message,
      }),
    SucceededCreateGuestShare: ($, { thread, shareId, url, expiresAt }) =>
      sameThreadRef($.model.guestShare?.thread ?? null, thread)
        ? $.evolve({
            guestShare: { thread, shareId, url, expiresAt, error: null, creating: false },
          })
        : $.model,
    FailedCreateGuestShare: ($, { thread, message }) =>
      sameThreadRef($.model.guestShare?.thread ?? null, thread)
        ? $.evolve({
            guestShare: {
              thread,
              shareId: null,
              url: null,
              expiresAt: null,
              error: message,
              creating: false,
            },
          })
        : $.model,
    PressedCreateGuestShare: ($) => {
      const share = $.model.guestShare;
      return share === null || share.creating || share.url !== null
        ? $.model
        : $.evolve({ guestShare: { ...share, error: null, creating: true } }).run(
            CreateGuestShare.make({ thread: share.thread }),
          );
    },
    PressedCopyGuestLink: ($) => {
      const url = $.model.guestShare?.url;
      return url
        ? $.run(
            RunSidebarOperations.make({ operations: [SidebarOperation.CopyText({ text: url })] }),
          )
        : $.model;
    },
    PressedStopGuestShare: ($) => {
      const share = $.model.guestShare;
      return share?.shareId == null
        ? $.model
        : $.evolve({ guestShare: null }).run(
            RunSidebarOperations.make({
              operations: [
                SidebarOperation.CloseGuestShare({ thread: share.thread, shareId: share.shareId }),
              ],
            }),
          );
    },
    SucceededLoadOlderSettled: ($, page) => $.combine(loadedOlderSettled(page)),
    FoundProjectFavicons: ($, { favicons }) => $.evolve({ favicons }),
    FailedLoadOlderSettled: ($, { environmentId, generation }) =>
      generation !== $.model.olderSettled.generation
        ? $.model
        : $.evolve({
            olderSettled: (older) => ({
              ...older,
              environments: {
                ...older.environments,
                [environmentId]: {
                  remaining: older.environments[environmentId]?.remaining ?? null,
                  loading: false,
                  failed: true,
                },
              },
            }),
          }),
  },
  subscriptions: ({ model, props, queries }) => {
    const keybindings = keybindingsOf(queries.config);
    const overlayOpen =
      model.menu !== null ||
      model.confirm !== null ||
      model.customSnooze !== null ||
      model.renaming !== null ||
      model.addProjectPath !== null ||
      model.projectFilterOpen ||
      model.selection.length > 0;
    // Composer drafts are stored under `threadKey`, or `new:<projectKey>` for a new thread.
    const draftKeys = [
      ...props.threads.map((thread) => threadKey(thread.ref)),
      ...props.projects.map((project) => `new:${projectKey(project.ref)}`),
    ];
    const issueLinks = linksToWatch(props.threads);
    // apps/web reads linked issues' summaries for the trackers the server offers them for.
    const summaryTrackers = new Map(
      queries.configs.flatMap(({ args, result }) =>
        AsyncResult.isSuccess(result)
          ? [
              [
                args.environmentId,
                linkedIssueSummaryTrackers(result.value.environment.capabilities),
              ] as const,
            ]
          : [],
      ),
    );
    const undoShown = shownUndo(model.undo, props.threads);
    // Search results replace the list, so the reveal waits for the search to end, as in apps/web.
    const selectedRef = props.selectedThread;
    const revealThread =
      selectedRef === null || model.search.trim().length > 0
        ? undefined
        : props.threads.find((thread) => sameThreadRef(thread.ref, selectedRef));
    const focusedRow = model.focusedRow;
    const isFocused = (thread: SidebarThread) => threadKey(thread.ref) === focusedRow?.id;
    const focusedShelf =
      focusedRow === null
        ? null
        : shelfKeyOf(props.threads.find(isFocused) ?? model.olderSettled.threads.find(isFocused));
    const intentRef = model.intentThread;
    const intent =
      intentRef === null || sameThreadRef(intentRef, props.selectedThread)
        ? null
        : (props.threads.find((thread) => sameThreadRef(thread.ref, intentRef)) ?? null);
    // apps/web's settle window: once one machine answered, the order holds after a short wait
    // even while another is still answering.
    const searched = model.search.trim();
    const settling = messageOrderSettling(model, queries);
    const heldFileDrop = model.heldFileDrop;
    const advance = props.advanceRequest ?? null;
    const groupRequest = props.groupRequest ?? null;
    const threadMenuRequest = props.threadMenuRequest ?? null;
    const renamingRef = model.renaming?.thread ?? null;
    const shownVisitKey =
      props.selectedThread != null
        ? threadKey(props.selectedThread)
        : (props.activeDraftKey ?? null);
    return [
      threadMenuRequest !== null &&
        Subscription.make(
          `thread-menu-request:${threadMenuRequest.seq}`,
          Stream.succeed(SidebarMessage.ReceivedThreadMenuRequest(threadMenuRequest)),
        ),
      groupRequest !== null &&
        Subscription.make(
          `group-request:${groupRequest.seq}`,
          Stream.succeed(SidebarMessage.ReceivedGroupRequest({ threads: groupRequest.threads })),
        ),
      advance !== null &&
        Subscription.make(
          `advance:${advance.seq}`,
          Stream.succeed(SidebarMessage.ReceivedAdvanceRequest(advance)),
        ),
      heldFileDrop !== undefined &&
        Subscription.make("held-file-drop", heldFileDrop.id, (id) =>
          heldFileDropOutcome(id, heldFileDrop.target),
        ),
      model.projectScopeKeys.length > 0 &&
        Subscription.make(
          "projectScope",
          [
            model.projectScopeKeys.join("\n"),
            props.projects.map((project) => project.layoutKeys?.project ?? "").join("\n"),
          ],
          () => Stream.make(SidebarMessage.ResolvedProjectScope()),
        ),
      settling &&
        Subscription.make("messageOrderSettle", searched, (query) =>
          Stream.fromEffect(
            Effect.as(
              Effect.sleep(Duration.millis(THREAD_SEARCH_SETTLE_MS)),
              SidebarMessage.SettledMessageOrder({ query }),
            ),
          ),
        ),
      // apps/web: an archived, deleted or filtered-out row takes its rename along, or its editor
      // would take focus when the row returns.
      renamingRef !== null &&
        !props.threads.some((thread) => sameThreadRef(thread.ref, renamingRef)) &&
        Subscription.make("renaming-row-left", threadKey(renamingRef), () =>
          Stream.succeed(SidebarMessage.PressedRenameKey({ key: "Escape" })),
        ),
      // apps/web's recentThreadVisitsStore: each thread or draft this window shows counts as a visit.
      shownVisitKey !== null &&
        Subscription.make("recent-visit", shownVisitKey, (key) =>
          Stream.make(SidebarMessage.VisitedThread({ key })),
        ),
      // apps/web's threadShortcutContext for the shown thread's panels.
      props.selectedThread != null &&
        Subscription.make("shortcut-context", props.selectedThread.threadId, (threadId) =>
          watchShortcutContext(threadId, (values) =>
            SidebarMessage.ChangedShortcutContext({ values }),
          ),
        ),
      // Each new or grown notice gets its own token, so its five seconds start again, as in apps/web.
      undoShown !== null &&
        Subscription.make("undoExpiry", undoShown.token, (token) =>
          Stream.fromEffect(
            Effect.as(Effect.sleep(UNDO_LIFETIME), SidebarMessage.ExpiredUndo({ token })),
          ),
        ),
      intent !== null &&
        Subscription.make("threadIntent", threadKey(intent.ref), () => prefetchThread(intent.ref)),
      // apps/web's sidebar tree `restoreFocus`: a row that moves shelves draws anew, so focus
      // follows it there.
      focusedShelf !== null &&
        Subscription.make("focusFollowsRow", `${focusedRow?.id}\n${focusedShelf}`, () =>
          Stream.make(SidebarMessage.MovedFocusedThread({ shelf: focusedShelf })),
        ),
      revealThread !== undefined &&
        Subscription.make("revealSelectedThread", threadKey(revealThread.ref), () =>
          Stream.make(SidebarMessage.ChangedSelectedThread({ thread: revealThread.ref })),
        ),
      Subscription.make(
        "clientSettings",
        Stream.unwrap(
          Effect.gen(function* () {
            const api = yield* SettingsCoreApi.SettingsCoreApi;
            return api.clientSettings.pipe(
              Stream.map((settings) =>
                SidebarMessage.ChangedClientSettings({ settings: settingsOf(settings) }),
              ),
            );
          }),
        ),
      ),
      Subscription.make(
        "hiddenNavigationEntries",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
            api.devicePreferences.pipe(
              Stream.map((device) => device.hiddenNavigationEntries),
              Stream.changes,
              Stream.map((entries) => SidebarMessage.ChangedHiddenNavigationEntries({ entries })),
            ),
          ),
        ),
      ),
      Subscription.make("environment", [props.homeEnvironmentId ?? null], () => {
        const info = Stream.unwrap(
          Effect.map(SidebarApi.SidebarApi, (api) =>
            api.environmentInfo.pipe(
              Stream.map((environment) => SidebarMessage.ChangedEnvironment({ environment })),
            ),
          ),
        );
        // With no primary the root's services reach nothing; the home machine's answer.
        const home = props.homeEnvironmentId ?? null;
        return home === null || home === props.primaryEnvironmentId
          ? info
          : EnvironmentServices.streamInEnvironment(home)(info);
      }),
      // Guest links are a per-environment setting, so each environment's config says.
      Subscription.make("guestSharingEnvironments", guestSharingEnvironments),
      Subscription.make("environmentConnections", environmentConnections),
      Subscription.make("environmentLabels", environmentLabels),
      // The rows holding a lease, which they release as they leave the list or unmount.
      Subscription.make(
        "rowLeases",
        Stream.unwrap(
          Effect.map(SidebarRowLeases, (leases) =>
            leases.changes.pipe(Stream.map((rows) => SidebarMessage.ChangedRowLeases({ rows }))),
          ),
        ),
      ),
      Subscription.make("mainAppPages", mainAppPages),
      Subscription.make("readOnlyEnvironments", readOnlyEnvironments),
      Subscription.make(
        "runningTerminals",
        environmentRunningTerminals.pipe(
          Stream.map((terminals) => SidebarMessage.ChangedRunningTerminals({ terminals })),
        ),
      ),
      issueLinks.length > 0 &&
        Subscription.make(
          "issueStates",
          [
            ...issueLinks.map(issueLinkKey),
            ...[...summaryTrackers].map(([id, trackers]) => `${id}:${trackers.join(",")}`),
          ].join("\n"),
          () => linkedIssueStates(issueLinks, summaryTrackers),
        ),
      Subscription.make(
        "hostPressures",
        environmentHostPressures.pipe(
          Stream.map((entries) => SidebarMessage.ChangedHostPressures({ entries })),
        ),
      ),
      Subscription.make(
        "workspaceMoveEnvironments",
        workspaceMoveEnvironments.pipe(
          Stream.map((environmentIds) =>
            SidebarMessage.ChangedWorkspaceMoveEnvironments({ environmentIds }),
          ),
        ),
      ),
      // Drafts are saved as the user types, so a new route or thread list is when they change here.
      Subscription.make(
        "projectFavicons",
        faviconScanKey([
          // A project's own icon setting wins over its folder's icon file, as in apps/web.
          ...props.projects.filter((project) => project.icon == null),
          // apps/web's group icon fallbacks: a repository root often has none while a member does.
          ...props.projects.flatMap((project) =>
            project.icon == null
              ? (project.groupIconFallbacks ?? []).map((member) => ({
                  ref: { environmentId: member.environmentId, projectId: member.id },
                  workspaceRoot: member.workspaceRoot,
                  faviconPath: member.faviconPath,
                }))
              : [],
          ),
          ...props.threads.flatMap((thread) =>
            thread.memberProject && thread.memberProject.icon == null ? [thread.memberProject] : [],
          ),
        ]),
        (key) => scanProjectFavicons(key),
      ),
      Subscription.make(
        "unsentDrafts",
        [
          props.selectedThread === null ? "" : threadKey(props.selectedThread),
          props.activeRouteTag,
          draftKeys.join(","),
        ],
        () => scanUnsentDrafts(draftKeys),
      ),
      model.reentryRename !== null &&
        HtmlSubscription.onDocument("mousedown", () => SidebarMessage.DisarmedReentryRename(), {
          capture: true,
        }),
      // apps/web: thread traversal runs before a focused editor can consume its key. Jumps and
      // the rest wait for the bubble phase, because focused widgets claim them.
      // One capture keydown listener per instance (effect/ui keys it by event and phase): the
      // open switcher takes every key, then F2 after a click on the open row, then traversal.
      (props.shortcutsDisabled !== true ||
        model.recentSwitcher !== null ||
        model.reentryRename !== null) &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (model.recentSwitcher !== null) {
              return SidebarMessage.PressedRecentSwitcherKey({
                key: press.key,
                ctrl: press.ctrl,
                shift: press.shift,
                command: resolveHandledCommand(press, RECENT_THREAD_COMMANDS, {
                  keybindings,
                  context: threadPanelsContext(model.shortcutContext),
                }),
              });
            }
            if (
              model.reentryRename !== null &&
              press.key === "F2" &&
              !press.defaultPrevented &&
              !press.composing &&
              !(press.meta || press.ctrl || press.alt || press.shift)
            ) {
              return SidebarMessage.PressedReentryRename();
            }
            if (props.shortcutsDisabled === true) return undefined;
            if (press.composing || press.defaultPrevented) {
              return undefined;
            }
            // apps/web: a held undo key's repeats can't fall through to a field's own undo.
            if (press.repeat) {
              return press.code === model.undoHeldKey
                ? SidebarMessage.RepeatedUndoKey()
                : undefined;
            }
            if (overlayOpen && model.selection.length === 0) return undefined;
            if (isKeybindingCaptureFocused()) return undefined;
            // A notice's claimed undo runs before a focused field can undo its own text.
            if (model.undo !== null && openFloatingLayer() === null) {
              const claimed = model.undo.claimsShortcut && props.collapsed !== true;
              const undo = resolveHandledCommand(press, THREAD_UNDO_COMMAND, {
                keybindings,
                context: {
                  ...threadPanelsContext(model.shortcutContext),
                  editableFocus: press.editable && !claimed,
                },
              });
              if (undo !== null) return SidebarMessage.PressedUndoKey({ code: press.code });
            }
            const recent =
              openFloatingLayer() === null
                ? resolveHandledCommand(press, RECENT_THREAD_COMMANDS, {
                    keybindings,
                    context: threadPanelsContext(model.shortcutContext),
                  })
                : null;
            if (recent !== null) {
              return SidebarMessage.PressedRecentThreads({
                backwards: recent === "thread.recent.previous",
                ctrl: press.ctrl,
              });
            }
            const command = resolveHandledCommand(press, THREAD_TRAVERSAL_COMMANDS, {
              keybindings,
              context: threadPanelsContext(model.shortcutContext),
            });
            return command === null ? undefined : SidebarMessage.PressedShortcut({ command });
          },
          { preventDefault: true, capture: true },
        ),
      model.recentSwitcher !== null &&
        HtmlSubscription.onDocument(
          "keyup",
          (press) =>
            press.key === "Control" ? SidebarMessage.ReleasedRecentSwitcherControl() : undefined,
          { capture: true },
        ),
      model.recentSwitcher !== null &&
        HtmlSubscription.onWindow("blur", () => SidebarMessage.CancelledRecentSwitcher()),
      // A quick tap never flashes the list; until it shows, a press anywhere cancels it.
      model.recentSwitcher !== null &&
        !model.recentSwitcher.shown &&
        Subscription.make("recent-switcher-show", model.recentSwitcher.now, () =>
          Stream.fromEffect(
            Effect.as(
              Effect.sleep(RECENT_SWITCHER_SHOW_DELAY),
              SidebarMessage.ElapsedRecentSwitcherDelay(),
            ),
          ),
        ),
      model.recentSwitcher !== null &&
        !model.recentSwitcher.shown &&
        HtmlSubscription.onDocument("mousedown", () => SidebarMessage.CancelledRecentSwitcher(), {
          capture: true,
        }),
      props.shortcutsDisabled !== true &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (press.composing) return undefined;
            if (press.key === "Escape" && overlayOpen) return SidebarMessage.PressedEscape();
            if (press.defaultPrevented || press.repeat) return undefined;
            if (overlayOpen && model.selection.length === 0) return undefined;
            const command = resolveHandledCommand(press, SIDEBAR_SHORTCUT_COMMANDS, {
              keybindings,
              context: threadPanelsContext(model.shortcutContext),
            });
            if (command !== null && THREAD_TRAVERSAL_COMMANDS.has(command)) return undefined;
            if (
              (command === "thread.settle" ||
                command === "thread.pin" ||
                command === "thread.toggleRead") &&
              openFloatingLayer() !== null
            ) {
              return undefined;
            }
            if (command !== null) return SidebarMessage.PressedShortcut({ command });
            return (press.key === "Meta" || press.key === "Control") &&
              !model.jumpHints &&
              isThreadJumpModifierHeld(press, { keybindings })
              ? SidebarMessage.HeldJumpModifier()
              : undefined;
          },
          { preventDefault: true },
        ),
      // The held undo key coming up ends its repeats.
      model.undoHeldKey !== null &&
        HtmlSubscription.onDocument(
          "keyup",
          (press) =>
            press.code === model.undoHeldKey ? SidebarMessage.ReleasedUndoShortcut() : undefined,
          { capture: true },
        ),
      // apps/web hands Mod+Z back to fields once text is edited. (It also lets go on any other
      // key; a document listener that sends a message cancels the key, so typing is what counts.)
      model.undo?.claimsShortcut === true &&
        HtmlSubscription.onCustomEvent("input", () => SidebarMessage.ReleasedUndoShortcut(), {
          capture: true,
        }),
      // Bubble keyup: the jump modifier let go, or any key but F2 ends F2-after-click, without
      // cancelling that key as a keydown listener returning a message would.
      (model.jumpHints || model.reentryRename !== null) &&
        HtmlSubscription.onDocument("keyup", (press) =>
          model.jumpHints && (press.key === "Meta" || press.key === "Control")
            ? SidebarMessage.ReleasedJumpModifier()
            : model.reentryRename !== null && press.key !== "F2"
              ? SidebarMessage.DisarmedReentryRename()
              : undefined,
        ),
      model.jumpHints &&
        HtmlSubscription.onWindow("blur", () => SidebarMessage.ReleasedJumpModifier()),
    ];
  },
  view: (h, model) => {
    const ctx = ctxOf(h.props, model, h);
    const width = sidebarWidthOf(model, h.reads);
    const shownWidth = `min(${width}px, 85vw, max(${minWidthOf(model.titleWidth, model.settings.interfaceFontSize)}px, 100vw - ${MAIN_COLUMN_MIN_WIDTH}px))`;
    const { derived, m } = ctx;
    const rows: RowContext = {
      props: ctx.props,
      model,
      derived,
      nowMs: Date.parse(derived.now),
      m,
      livePullRequestOf: livePullRequestLookup(
        h.queries.configs,
        finalsOf(h.queries.finalPullRequests),
        h.queries.livePullRequests,
      ),
    };
    const { partition } = derived;
    // Visible rows are the rows' own refs, so identity finds each row's place.
    const jumpIndex = new Map(derived.visibleThreads.map((ref, index) => [ref, index]));
    const jumpOf = (ref: ScopedThreadRef) => jumpIndex.get(ref) ?? -1;
    const scoped = derived.scopedProjects;
    const environmentFilter = environmentFilterOf(m, h.props.environmentFilter);
    // apps/web: hidden machines still leave the filter, so the projects can come back.
    const hasProjects = h.props.projects.length > 0 || environmentFilter.excluded.length > 0;
    const shownDrafts = listedDrafts(
      model,
      unsentDraftProjectKey,
      h.props.environmentFilter?.excluded,
    );
    const nothingActive =
      partition.pinned.length +
        partition.active.length +
        partition.working.length +
        partition.snoozed.length ===
      0;
    const keybindings = keybindingsOf(h.queries.config);
    const configs = h.queries.configs.flatMap((entry) =>
      AsyncResult.isSuccess(entry.result) ? [entry.result.value] : [],
    );
    const pullRequestsSupported = configs.length > 0;
    const hasMcpFailures = configs.some((config) => mcpStartupFailureRows(config).length > 0);
    const issuesSupported = configs.some(
      (config) => config.environment.capabilities.issues === true,
    );
    const undoShortcut = shortcutLabelForCommand("thread.undo", { keybindings });
    const shownUndoNotice = shownUndo(model.undo, h.props.threads);
    const stageLabel = resolveStageLabel(model.environment.serverVersion);
    const stage = resolveStageVariant(stageLabel, model.settings.identificationMode);
    const pill =
      model.settings.identificationMode === "pill" ? resolveStagePillLabel(stageLabel) : null;
    const menuItems = model.menu === null ? [] : menuItemsFor(ctx, model.menu);
    const previewThread =
      model.previewThread === null ? undefined : threadOf(derived, model.previewThread);
    const snoozeThread =
      model.snoozeMenuThread === null ? undefined : threadOf(derived, model.snoozeMenuThread);

    const previewAvatar = previewThread
      ? avatarProject(
          previewThread,
          projectOf(derived, previewThread.groupProject),
          previewThread.memberProject === undefined
            ? null
            : (model.favicons[projectKey(previewThread.memberProject.ref)] ?? null),
        )
      : undefined;

    // apps/web's highlighted search result: the row Enter opens, which follows its thread.
    const highlighted = derived.searching
      ? derived.visibleThreads[searchHighlightIndex(derived.visibleThreads, model.searchHighlight)]
      : undefined;
    const orderSettling = messageOrderSettling(model, h.queries);
    const searchRow = (
      thread: SidebarThread,
      match?: { readonly snippet: string; readonly source: "user" | "assistant" | undefined },
    ) => {
      const isHighlighted = highlighted !== undefined && sameThreadRef(highlighted, thread.ref);
      return SearchResultRow(h, rows, thread, {
        highlighted: isHighlighted,
        keyboardHighlighted: isHighlighted && model.searchKeyboardHighlight,
        holdsOrder: orderSettling,
        fileDragOver: model.searchFileDrop === threadKey(thread.ref),
        query: model.search,
        ...(match === undefined ? {} : { match: { ...match, query: model.search.trim() } }),
      });
    };
    const recentQueries = searchQueriesOf(h.reads.searchHistory);
    const recent = showsRecentSearches(model, recentQueries);
    const recentAt =
      model.recentHighlight === null ? -1 : recentQueries.indexOf(model.recentHighlight);
    const emptyShown =
      !recent &&
      !derived.searching &&
      derived.folders === null &&
      nothingActive &&
      shownDrafts.length === 0 &&
      (derived.settledCount === 0 || scoped.length > 0);
    const listChildren = recent
      ? [
          ...recentQueries.map((query, index) =>
            h.li
              .key(`recent:${query}`)
              .attr("role", "presentation")
              .class("group/recent-search list-none")
              .children(
                h.button
                  .attr("type", "button")
                  .attr("role", "option")
                  .attr("tabindex", "-1")
                  .attr("id", recentSearchId(index))
                  .attr("aria-selected", recentAt === index ? "true" : "false")
                  .attr("data-active", recentAt === index ? "true" : undefined)
                  .class(
                    "flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm text-sidebar-foreground hover:bg-sidebar-row-hover data-[active=true]:bg-sidebar-row-hover",
                    recentAt === index && model.searchKeyboardHighlight
                      ? "ring-1 ring-inset ring-ring/70"
                      : "",
                  )
                  // Keeps focus in the search field, so the list stays open.
                  .on("pointerdown", () => undefined, { preventDefault: "always" })
                  .on("pointermove", () =>
                    recentAt === index
                      ? undefined
                      : SidebarMessage.HighlightedRecentSearch({ query }),
                  )
                  .on("click", () => SidebarMessage.PickedRecentSearch({ query }))
                  .children(
                    h.span
                      .class("min-w-0 flex-1 truncate")
                      .attr("dir", textDirection(query) ?? "auto")
                      .children(query),
                    h.span
                      .attr("aria-hidden", "true")
                      .class(
                        "inline-flex shrink-0 rtl:-scale-x-100",
                        recentAt === index
                          ? ""
                          : "opacity-60 group-hover/recent-search:opacity-100",
                      )
                      .children(LucideIcon(h, ArrowUpLeft, { size: 14 })),
                  ),
              ),
          ),
          h.li
            .key("clear-search-history")
            .attr("role", "presentation")
            .class("mt-2 list-none pl-0.5")
            .children(
              Button(h, {
                size: "xs",
                variant: "ghost-muted",
                onPress: SidebarMessage.PressedClearSearchHistory(),
              })
                .on("pointerdown", () => undefined, { preventDefault: "always" })
                .children(
                  h.span
                    .class("text-xs font-normal opacity-75")
                    .children(m(msg("Clear search history"))),
                ),
            ),
        ]
      : derived.searching
        ? [
            derived.searchResults.length + derived.messageResults.length === 0
              ? h.li
                  .key("search-empty")
                  .attr("role", "status")
                  .class("list-none px-2 py-6 text-center text-xs text-sidebar-muted-foreground")
                  .children(
                    messageSearchWaiting(messageSearchOf(h.queries))
                      ? m(msg("Searching thread messages…"))
                      : messageSearchFailed(messageSearchOf(h.queries))
                        ? m(msg("Couldn't search thread messages"))
                        : m(msg("No threads found")),
                  )
              : null,
            ...derived.searchResults.map((thread) =>
              derived.leadMatch !== null && derived.leadMatch.thread === thread
                ? searchRow(thread, derived.leadMatch)
                : searchRow(thread),
            ),
            derived.messageResults.length > 0
              ? h.li
                  .key("in-messages")
                  .class(
                    "list-none px-2.5 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wider text-sidebar-muted-foreground/80",
                  )
                  .children(m(msg("In messages")))
              : null,
            ...derived.messageResults.map(({ thread, snippet, source }) =>
              searchRow(thread, { snippet, source }),
            ),
            // Titles still match locally; only the server's message search is missing.
            messageSearchFailed(messageSearchOf(h.queries)) &&
            derived.searchResults.length + derived.messageResults.length > 0
              ? h.li
                  .key("search-failed")
                  .attr("role", "status")
                  .class("list-none px-2.5 pt-3 text-xs text-sidebar-muted-foreground")
                  .children(m(msg("Couldn't search thread messages")))
              : null,
          ]
        : [
            ...DraftBlock(h, shownDrafts, derived.projectByKey, m, {
              layout: rowLayoutOf(model.settings.rowLayout),
              activeKey: h.props.activeDraftKey ?? null,
              fileDragOver: model.draftFileDrop ?? null,
            }),
            emptyShown
              ? h.li
                  .key("empty")
                  .class(
                    "flex list-none flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60",
                  )
                  .children(
                    !hasProjects
                      ? [
                          h.span.key("t").children(m(msg("No projects yet"))),
                          PlainButton(h, { onPress: SidebarMessage.PressedAddProject() })
                            .key("b")
                            .class(EMPTY_LIST_CHIP)
                            .children(Icons.plus(h, 12).class("-mx-0.5"), m(msg("Add project"))),
                        ]
                      : scoped.length > 0
                        ? [
                            h.span
                              .key("t")
                              .children(
                                derived.settledCount > 0
                                  ? scoped.length > 1
                                    ? m(msg("No active threads in these projects"))
                                    : m(msg`No active threads in ${{ project: scoped[0]!.title }}`)
                                  : scoped.length > 1
                                    ? m(msg("No threads in these projects yet"))
                                    : m(msg`No threads in ${{ project: scoped[0]!.title }} yet`),
                              ),
                            PlainButton(h, {
                              onPress: SidebarMessage.SelectedProjectFilter({ project: null }),
                            })
                              .key("b")
                              .class(EMPTY_LIST_CHIP)
                              .children(m(msg("Show all projects"))),
                          ]
                        : environmentFilter.excluded.length > 0
                          ? [
                              h.span
                                .key("t")
                                .children(m(msg("No threads in the selected environments"))),
                              PlainButton(h, {
                                onPress: SidebarMessage.ChangedEnvironmentFilter({ excluded: [] }),
                              })
                                .key("b")
                                .class(EMPTY_LIST_CHIP)
                                .children(m(msg("Show all environments"))),
                            ]
                          : [h.span.key("t").children(m(msg("No threads yet")))],
                  )
              : null,
            partition.pinned.length > 0
              ? DragBoundary(h, rows, "pinned", m(msg({ context: "sidebar section" })`Pinned`))
              : null,
            ...derived.entries.pinned.map((entry) =>
              entry._tag === "heading"
                ? GroupHeading(h, rows, entry)
                : entry.outline === null
                  ? ThreadCard(h, rows, entry.thread, jumpOf(entry.thread.ref))
                  : SlimRow(
                      h,
                      rows,
                      entry.thread,
                      "pinned",
                      jumpOf(entry.thread.ref),
                      entry.outline,
                    ),
            ),
            partition.pinned.length > 0 || model.dragging !== null
              ? DragBoundary(h, rows, "active", m(msg({ context: "sidebar section" })`Active`))
              : null,
            ...(derived.folders === null
              ? derived.entries.active.map((entry) =>
                  entry._tag === "heading"
                    ? GroupHeading(h, rows, entry)
                    : entry.outline === null
                      ? ThreadCard(h, rows, entry.thread, jumpOf(entry.thread.ref))
                      : SlimRow(
                          h,
                          rows,
                          entry.thread,
                          "active",
                          jumpOf(entry.thread.ref),
                          entry.outline,
                        ),
                )
              : derived.folders.flatMap((folder) => [
                  FolderHeader(h, m, folder, {
                    movable: folderMoveProject(model, derived, folder.project) !== null,
                    moveOver: model.threadMoveOver === projectKey(folder.project.ref),
                    draggable: model.settings.projectSortOrder === "manual",
                    projectDrop:
                      projectDropTarget(model, derived.folders, folder.project.ref) !== null,
                  }),
                  ...folder.shown.map((thread) =>
                    SlimRow(h, rows, thread, "active", jumpOf(thread.ref)),
                  ),
                  FolderShowMore(h, m, folder),
                ])),
            partition.working.length > 0
              ? SectionHeader(h, rows, {
                  section: "working",
                  label: m(msg({ context: "sidebar section" })`Working`),
                  count: partition.working.length,
                  expanded: h.reads.workingExpanded,
                  onToggle: SidebarMessage.ToggledWorking(),
                  pinToBottom: true,
                })
              : null,
            ...derived.shownWorking.map((thread) =>
              SlimRow(h, rows, thread, "working", jumpOf(thread.ref)),
            ),
            partition.snoozed.length > 0
              ? SectionHeader(h, rows, {
                  section: "snoozed",
                  label: m(msg({ context: "sidebar section" })`Snoozed`),
                  count: partition.snoozed.length,
                  expanded: h.reads.snoozedExpanded,
                  onToggle: SidebarMessage.ToggledSnoozed(),
                  pinToBottom: partition.working.length === 0,
                })
              : null,
            ...derived.entries.snoozed.map((entry) =>
              entry._tag === "heading"
                ? GroupHeading(h, rows, entry)
                : SlimRow(
                    h,
                    rows,
                    entry.thread,
                    "snoozed",
                    jumpOf(entry.thread.ref),
                    entry.outline,
                  ),
            ),
            // apps/web lists no sections at all while there is no thread to put in one.
            derived.folders === null && nothingActive && derived.settledCount === 0
              ? null
              : SectionHeader(h, rows, {
                  section: "settled",
                  label: m(msg({ context: "sidebar section" })`Settled`),
                  count: derived.settledCount,
                  expanded: h.reads.settledExpanded,
                  onToggle: SidebarMessage.ToggledSettled(),
                  pinToBottom: partition.working.length === 0 && partition.snoozed.length === 0,
                }),
            ...derived.entries.settled.map((entry) =>
              entry._tag === "heading"
                ? GroupHeading(h, rows, entry)
                : SlimRow(
                    h,
                    rows,
                    entry.thread,
                    "settled",
                    jumpOf(entry.thread.ref),
                    entry.outline,
                  ),
            ),
            h.reads.settledExpanded && (derived.hiddenSettledCount > 0 || derived.olderFailed)
              ? h.li
                  .key("settled-more")
                  .class("list-none")
                  // Electron's fallback edit menu would offer a document-wide Select All here.
                  .on("contextmenu", () => undefined, { preventDefault: "always" })
                  .children(
                    ListRow(h, {
                      tone: "sidebar",
                      disabled: derived.olderLoading,
                      onPress: SidebarMessage.PressedShowMoreSettled(),
                      decorate: (press) =>
                        press
                          .ref(TreeButtonRef.at("settled:more"))
                          .attr("data-sidebar-row", "settled:more")
                          .on("keydown", treeKeyOf("settled:more"), { preventDefault: true }),
                      icon: derived.olderLoading
                        ? Spinner(h, { size: 14 })
                        : Icons.chevronDown(h, 14),
                      title: derived.olderLoading
                        ? m(msg("Loading"))
                        : derived.olderFailed
                          ? m(msg("Could not load older threads. Retry"))
                          : m(
                              msg`${plural({ count: Math.min(derived.hiddenSettledCount, 25) }, { one: part`Show ${{ count: Math.min(derived.hiddenSettledCount, 25) }} more`, other: part`Show ${{ count: Math.min(derived.hiddenSettledCount, 25) }} more` })}`,
                            ),
                    }),
                  )
              : null,
          ];

    return (
      h.aside
        .attr("aria-label", m(msg("Sidebar")))
        .attr("data-app-sidebar", "")
        .onMount(
          PrefetchPressedThreads({
            selected: h.props.selectedThread === null ? null : threadKey(h.props.selectedThread),
          }),
        )
        // F6 stops here first, as apps/web's AppSidebarLayout marks it.
        .attrs(workspaceAreaAttrs("sidebar", 0))
        // The main column keeps its own minimum, as apps/web's maximum sidebar width leaves it.
        // A drag past the collapse threshold slides it out at once, as apps/web previews the
        // collapse, and back when the drag returns.
        .attr(
          "style",
          model.collapsePreview
            ? `width:${shownWidth};margin-left:calc(-1 * ${shownWidth})`
            : `width:${shownWidth}`,
        )
        .class(
          "relative flex h-full shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar text-sidebar-foreground",
          // At phone width the sidebar opens over the page, terminal drawer included, as apps/web's
          // sheet, instead of squeezing the main column.
          "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:shadow-xl",
        )
        .children(
          h.div
            .class(
              "relative flex h-[52px] shrink-0 flex-row items-center gap-2 pr-3",
              // The desktop window's title bar: drag it by the header, clear of the traffic lights.
              isElectron ? "drag-region" : "",
            )
            .children(
              stage !== null && StageBackdrop(h, stage),
              // apps/web's SidebarBrandWidthProbe: the title at its natural width, never shown.
              h.div
                .attr("aria-hidden", "true")
                .class(
                  "pointer-events-none invisible fixed top-0 left-0 flex w-max items-center gap-2 pr-3",
                )
                .onMount(
                  MeasureSidebarTitle().pipe(
                    Mount.map((width) => SidebarMessage.MeasuredSidebarTitle({ width })),
                  ),
                )
                .children(
                  h.span.class("ml-[var(--workspace-controls-left)] size-7 shrink-0"),
                  h.span
                    .class(
                      "ml-[3px] inline-flex items-baseline gap-1 text-sm font-medium tracking-tight",
                    )
                    .children(
                      Icons.wordmark(h, 10),
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- the second half of the "T3 Code" wordmark
                      h.span.children("Code"),
                    ),
                  isElectron && h.span.class("w-14 shrink-0 max-md:hidden"),
                ),
              h.div
                .class(
                  "relative z-10 ml-[var(--workspace-controls-left)] flex shrink-0 items-center",
                )
                .children(
                  sidebarTip(h, {
                    id: "toggle",
                    label: sidebarToggleTitle(m, keybindings),
                    side: "bottom",
                    element: SidebarToggle(h, {
                      label: m(msg("Toggle main sidebar")),
                      open: true,
                      onBackdrop: stage !== null,
                      onPress: SidebarMessage.PressedToggleSidebar(),
                    }),
                  }),
                ),
              h.div
                .class(
                  "relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5",
                )
                .children(
                  h.a
                    .attr("href", "/")
                    .attr("aria-label", m(msg("T3 Code home")))
                    .class(
                      "relative z-10 ml-[3px] flex h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
                      stage !== null ? "text-white" : "text-foreground",
                    )
                    .on("click", () => SidebarMessage.PressedHome(), {
                      preventDefault: true,
                    })
                    .children(
                      h.span
                        .class(
                          "inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight",
                        )
                        .children(
                          Icons.wordmark(h, 10),
                          h.span
                            .class(
                              "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
                              stage !== null ? "text-white/70" : "text-muted-foreground",
                            )
                            // oxlint-disable-next-line t3code/no-untranslated-copy -- the second half of the "T3 Code" wordmark
                            .children("Code"),
                        ),
                    ),
                  isElectron &&
                    h.div
                      .class("flex items-center max-md:hidden")
                      .children(
                        historyButton(h, stage !== null, "back", m(msg("Go back"))),
                        historyButton(h, stage !== null, "forward", m(msg("Go forward"))),
                      ),
                  pill !== null &&
                    h.div
                      .class("ml-1 flex h-7 items-center")
                      .children(
                        Badge(h, { size: "sm", variant: "secondary" })
                          .attr("data-environment-identification", "pill")
                          .children(pill),
                      ),
                ),
            ),

          h.div.class("relative z-10 shrink-0 px-2 pt-2").children(
            h.div.class("isolate flex items-center gap-1").children(
              h.div
                .class(
                  "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70",
                )
                .children(
                  LucideIcon(h, Search, { size: 16 }),
                  h.input
                    .ref(SearchInputRef)
                    // Native search inputs clear on Escape even during IME composition.
                    .attr("type", "text")
                    .attr("enterkeyhint", "search")
                    .attr("dir", textDirection(model.search) ?? "auto")
                    .attr("placeholder", m(msg({ context: "search field placeholder" })`Search`))
                    .attr("aria-label", m(msg("Search threads")))
                    .attr("role", "combobox")
                    .attr("aria-autocomplete", "list")
                    .attr("aria-expanded", derived.searching || recent ? "true" : "false")
                    .attr("aria-controls", "sidebar-thread-list")
                    .attr(
                      "aria-activedescendant",
                      recent
                        ? recentAt < 0
                          ? undefined
                          : recentSearchId(recentAt)
                        : highlighted === undefined
                          ? undefined
                          : threadPreviewTriggerId(highlighted),
                    )
                    .class(
                      "h-auto min-w-0 flex-1 bg-transparent p-0 text-base sm:text-sm font-medium leading-normal text-sidebar-foreground outline-none placeholder:text-sidebar-muted-foreground [&::-webkit-search-cancel-button]:hidden",
                    )
                    .value(model.search)
                    .on("input", ({ value }) => SidebarMessage.UpdatedSearch({ value }))
                    .on("click", () => SidebarMessage.ClickedSearch())
                    .on("blur", () => SidebarMessage.BlurredSearch())
                    .on(
                      "keydown",
                      ({ key, composing, repeat, meta, ctrl, alt, shift }) => {
                        if (composing) return undefined;
                        if (key === "Escape") {
                          const modified = meta || ctrl || alt || shift;
                          // After a held Escape clears the field, its repeats must not close the sheet or page behind it.
                          if (
                            !derived.searching &&
                            !recent &&
                            model.search.length === 0 &&
                            (modified || !repeat)
                          ) {
                            return undefined;
                          }
                          return SidebarMessage.PressedSearchKey({ key, held: modified || repeat });
                        }
                        return key === "ArrowDown" || key === "ArrowUp" || key === "Enter"
                          ? SidebarMessage.PressedSearchKey({ key, held: false })
                          : undefined;
                      },
                      { preventDefault: true },
                    ),
                  derived.searching &&
                    Button(h, {
                      variant: "ghost-muted",
                      size: "icon-micro",
                      onPress: SidebarMessage.PressedClearSearch(),
                    })
                      .attr("aria-label", m(msg("Clear thread search")))
                      .class("shrink-0")
                      .children(LucideIcon(h, X, { size: 12 })),
                ),
              h.div.class("relative flex shrink-0 items-center").children(
                hasProjects &&
                  Popover.Root(h, {
                    key: "project-scope",
                    props: {
                      open: model.projectFilterOpen,
                      side: "bottom",
                      align: "start",
                      sideOffset: 4,
                      collisionAvoidance: { side: "flip", align: "shift" },
                    },
                    onEmit: Popover.events(h, {
                      onOpen: () =>
                        model.projectFilterOpen ? undefined : SidebarMessage.ToggledProjectFilter(),
                      onClose: () => SidebarMessage.ClosedProjectFilter(),
                    }),
                    view: (popover) => {
                      const projectsLabel =
                        scoped.length > 0
                          ? m(
                              msg`Projects: ${{ projects: scoped.map((project) => project.title).join(", ") }}`,
                            )
                          : m(msg("Projects"));
                      const projectScopeLabel = environmentFilter.filtered
                        ? m(
                            msg`${{ projects: projectsLabel }} · ${{ environments: environmentFilter.label }}`,
                          )
                        : projectsLabel;
                      return h.div.class("contents").children(
                        sidebarTip(h, {
                          id: "project-scope",
                          label: projectScopeLabel,
                          element: SidebarIconButton(h, {
                            label: projectScopeLabel,
                            element: popover.trigger({
                              element: h.button.ref(ProjectScopeTriggerRef),
                            }),
                            size: 7,
                            active: model.projectFilterOpen,
                          }).children(
                            scoped.length > 1
                              ? h.span
                                  .class("flex shrink-0")
                                  .children(
                                    ProjectBadge(h, scoped[0], "sm"),
                                    h.span
                                      .class(
                                        "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar",
                                      )
                                      .children(ProjectBadge(h, scoped[1], "sm")),
                                  )
                              : scoped[0]
                                ? ProjectBadge(h, scoped[0])
                                : LucideIcon(h, ListFilter, { size: 16 }),
                            environmentFilter.filtered &&
                              h.span
                                .attr("aria-hidden", "true")
                                .class(
                                  "absolute top-1 right-1 size-1.5 rounded-full bg-warning ring-2 ring-sidebar",
                                ),
                          ),
                        }),
                        popover.mounted &&
                          ProjectScopePopover(
                            h,
                            m,
                            model,
                            derived.orderedProjects,
                            popover,
                            keybindings,
                            environmentFilter,
                            h.props.environmentMachines ?? {},
                            h.props.primaryEnvironmentId,
                          ),
                      );
                    },
                  }),
                sidebarTip(h, {
                  id: "new-thread",
                  label: shortcutLabelForCommand("chat.new", { keybindings })
                    ? m(
                        msg`New thread (${{ shortcut: shortcutLabelForCommand("chat.new", { keybindings }) }})`,
                      )
                    : m(msg("New thread")),
                  element: SidebarIconButton(h, {
                    label: m(msg("New thread")),
                    onPress: SidebarMessage.PressedNavigate({ target: "new" }),
                    // apps/web: a new thread needs a project to start in.
                    disabled: !hasProjects,
                    size: 7,
                  }).children(LucideIcon(h, SquarePen, { size: 16 })),
                }),
              ),
            ),
            scoped.length > 0 &&
              !emptyShown &&
              h.div.class("mt-1 flex px-2").children(
                sidebarTip(h, {
                  id: "project-scope-chip",
                  label: m(msg("Show all projects")),
                  element: Button(h, { variant: "outline", size: "xs" })
                    .class("max-w-full")
                    .on("click", ({ pointerType }) =>
                      SidebarMessage.PressedClearProjectScope({ keyboard: pointerType === "" }),
                    )
                    .children(
                      h.span.class("sr-only").children(m(msg("Show all projects"))),
                      LucideIcon(h, ListFilter, { size: 16 }).attr("aria-hidden", "true"),
                      h.span
                        .class("truncate")
                        .attr("dir", "auto")
                        .children(scoped.map((project) => project.title).join(", ")),
                      LucideIcon(h, X, { size: 16 }).attr("aria-hidden", "true"),
                    ),
                }),
              ),
          ),

          // Folders dropped from the OS file manager open as projects; rows take file drops first.
          h.div
            .class("relative z-10 flex min-h-0 flex-1 flex-col")
            .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
            // A row's popup, such as a badge's card, sits in this zone though it can show beside
            // the sidebar; only a drop over the sidebar itself counts, as apps/web.
            .on("drop", ({ files, x, y, width, height }) =>
              x < 0 || y < 0 || x > width || y > height
                ? SidebarMessage.LeftFolderDropZone()
                : files.length === 0
                  ? undefined
                  : SidebarMessage.DroppedOnThreadList({ files: [...files] }),
            )
            .on("dragenter", SidebarMessage.EnteredFolderDropZone())
            .on("dragleave", SidebarMessage.LeftFolderDropZone())
            .children(
              h.ul
                .attr("id", "sidebar-thread-list")
                .onMount(MountSidebarList())
                // apps/web: touching the results, even the highlighted row, holds their order.
                .on("pointermove", () => touchedSearchResults(model, h.queries))
                .on("pointerdown", () => touchedSearchResults(model, h.queries))
                .on("scroll", () => touchedSearchResults(model, h.queries))
                // Rows move without animating when the list changes shape, and not at all while
                // a drag or search results hold it.
                .attr(
                  "data-motion",
                  model.dragging !== null || derived.searching
                    ? "off"
                    : [
                        h.reads.workingExpanded,
                        h.reads.snoozedExpanded,
                        h.reads.settledExpanded,
                        nothingActive,
                      ].join(":"),
                )
                .attr("role", derived.searching || recent ? "listbox" : "presentation")
                .attr(
                  "aria-label",
                  recent
                    ? m(msg("Recent searches"))
                    : derived.searching
                      ? m(msg("Thread search results"))
                      : undefined,
                )
                .attr(Tooltip.scrollDismissArea, "")
                // overflow-x-hidden: touch hit areas (Button's 44px ::after) at the right edge
                // must not give the list a sideways scroll, as apps/web.
                .class(
                  "relative flex min-h-0 flex-1 flex-col gap-px overflow-x-hidden overflow-y-auto p-2",
                )
                .children(listChildren),
              model.folderDropActive === true &&
                FolderDropOverlay(
                  h,
                  isElectron
                    ? m(msg("Drop folders to add projects"))
                    : m(msg("Dropping folders needs the desktop app")),
                ),
            ),

          model.error !== null && ErrorNotice(h, m, model.error),

          h.div.class("relative z-10 flex shrink-0 flex-col gap-2 px-2 pt-1 pb-2").children(
            SidebarProviderUpdatePill(h, {
              key: "provider-update",
              props: {
                providers: Option.match(AsyncResult.value(h.queries.config), {
                  onNone: () => [],
                  onSome: (config) => config.providers,
                }),
              },
            }),
            SidebarUpdateArchitectureWarning(h, { key: "architecture-warning" }),
            // One tooltip group, so moving along the footer opens each tooltip at once.
            Tooltip.Provider(h, {
              key: "footer-tips",
              props: {},
              view: () =>
                h.div
                  // apps/web: the footer's empty space drags the desktop window.
                  .class(
                    "flex w-full min-w-0 flex-row items-center gap-1",
                    isElectron ? "drag-region" : "",
                  )
                  .children(
                    UTILITY_ROUTES.has(h.props.activeRouteTag)
                      ? Button(h, {
                          variant: "ghost",
                          size: "sm",
                          onPress: SidebarMessage.PressedBack(),
                        })
                          .class("min-w-0 flex-1 justify-start")
                          .children(LucideIcon(h, ArrowLeft, { size: 16 }), m(msg("Back")))
                      : [
                          sidebarTip(h, {
                            id: "settings",
                            label: m(msg("Settings")),
                            element: SidebarIconButton(h, {
                              shrinks: true,
                              label: m(msg("Settings")),
                              onPress: SidebarMessage.PressedOpenSettings(),
                              active:
                                h.props.activeRouteTag === "Settings" ||
                                h.props.activeRouteTag === "SettingsSection",
                            }).children(
                              LucideIcon(h, Settings, { size: 16 }),
                              // apps/web's SidebarChrome: an MCP server that failed to start.
                              hasMcpFailures &&
                                h.span
                                  .attr("aria-hidden", "true")
                                  .class(
                                    "absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar",
                                  ),
                            ),
                          }),
                          pullRequestsSupported &&
                            !model.hiddenNavigationEntries.includes("pullRequests") &&
                            sidebarTip(h, {
                              id: "pull-requests",
                              label: m(msg("Pull requests")),
                              element: SidebarIconButton(h, {
                                shrinks: true,
                                label: m(msg("Pull requests")),
                                onPress: SidebarMessage.PressedNavigate({
                                  target: "pull-requests",
                                }),
                              }).children(LucideIcon(h, GitPullRequestArrow, { size: 16 })),
                            }),
                          issuesSupported &&
                            !model.hiddenNavigationEntries.includes("issues") &&
                            sidebarTip(h, {
                              id: "issues",
                              label: m(
                                msg({ context: "sidebar link to the list of issues" })`Issues`,
                              ),
                              element: SidebarIconButton(h, {
                                shrinks: true,
                                label: m(
                                  msg({ context: "sidebar link to the list of issues" })`Issues`,
                                ),
                                onPress: SidebarMessage.PressedNavigate({ target: "issues" }),
                              }).children(LucideIcon(h, CircleDot, { size: 16 })),
                            }),
                          !model.hiddenNavigationEntries.includes("usage") &&
                            sidebarTip(h, {
                              id: "usage",
                              label: m(msg("Usage")),
                              element: SidebarIconButton(h, {
                                shrinks: true,
                                label: m(msg("Usage")),
                                onPress: SidebarMessage.PressedNavigate({ target: "usage" }),
                                active: h.props.activeRouteTag === "Usage",
                              }).children(LucideIcon(h, ChartNoAxesColumn, { size: 16 })),
                            }),
                          sidebarTip(h, {
                            id: "wrapped",
                            label: m(msg("Wrapped 2026")),
                            element: SidebarIconButton(h, {
                              shrinks: true,
                              label: m(msg("Wrapped 2026")),
                              onPress: SidebarMessage.PressedNavigate({ target: "wrapped" }),
                            }).children(
                              LucideIcon(h, Gift, { size: 16 }),
                              // apps/web's SidebarChrome: marks Wrapped until it is opened.
                              !h.reads.wrappedOpened &&
                                h.props.hasWrappedYear === true &&
                                h.span
                                  .attr("aria-hidden", "true")
                                  .attr("data-wrapped-unopened", "")
                                  .class(
                                    "absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar",
                                  ),
                            ),
                          }),
                        ],
                    shownUndoNotice !== null
                      ? UndoNotice(h, m, shownUndoNotice, undoShortcut)
                      : null,
                    model.hostPressures.length > 0 &&
                      SidebarHostPressureWarning(h, {
                        key: "host-pressure",
                        props: {
                          entries: model.hostPressures,
                          threadTitles: hostPressureThreadTitles(
                            model.hostPressures,
                            h.props.threads,
                          ),
                          movableThreads: hostPressureMovableThreads(
                            model.hostPressures,
                            h.props.threads,
                            ctx.linkEnvironments.filter(
                              (environmentId) =>
                                !model.readOnlyEnvironments.includes(environmentId),
                            ),
                          ),
                        },
                        onEmit: (event) =>
                          event._tag === "RequestedMove"
                            ? SidebarMessage.PressedHostPressureMove({ thread: event.thread })
                            : SidebarMessage.ClickedThread({
                                thread: event.thread,
                                meta: false,
                                ctrl: false,
                                shift: false,
                              }),
                      }),
                    // In a browser it shows only while connected machines or providers can update.
                    SidebarUpdatePill(h, {}),
                  ),
            }),
          ),

          h.div
            .attr("role", "separator")
            .attr("aria-orientation", "vertical")
            .attr("aria-label", m(msg("Resize Sidebar")))
            .attr("aria-valuenow", String(width))
            .attr("tabindex", "0")
            .class(
              "absolute inset-y-0 right-0 z-20 w-1 cursor-col-resize transition-colors hover:bg-sidebar-border focus-visible:bg-sidebar-border focus-visible:outline-none",
            )
            .on(
              "keydown",
              ({ key }) =>
                key === "ArrowLeft" || key === "ArrowRight"
                  ? SidebarMessage.PressedResizeKey({ key })
                  : undefined,
              { preventDefault: true },
            )
            .onMount(
              TrackSidebarResize({
                minWidth: minWidthOf(model.titleWidth, model.settings.interfaceFontSize),
              }).pipe(
                Mount.map((drag) =>
                  drag._tag === "Collapsed"
                    ? SidebarMessage.ReleasedSidebarCollapse()
                    : drag._tag === "CancelledCollapse"
                      ? SidebarMessage.CancelledSidebarCollapse()
                      : drag._tag === "DoubleClicked"
                        ? SidebarMessage.DoubleClickedResizeRail()
                        : drag._tag === "PassedCollapse"
                          ? SidebarMessage.DraggedSidebarPastCollapse()
                          : drag._tag === "Released"
                            ? SidebarMessage.ReleasedSidebarResize({ width: drag.width })
                            : SidebarMessage.ResizedSidebar({ width: drag.width }),
                ),
              ),
            ),

          model.menu !== null &&
            menuItems.length > 0 &&
            sidebarMenu(
              h,
              model.menu,
              menuItems,
              model.menu.target === "group"
                ? m(msg("Group actions"))
                : model.menu.target === "project"
                  ? m(msg("Project actions"))
                  : model.menu.target === "bulk"
                    ? m(msg("Selected threads"))
                    : model.menu.target === "draft"
                      ? m(msg("Unsent draft"))
                      : m(msg("Thread actions")),
            ),
          previewThread !== undefined || model.previewThread === null
            ? ThreadPreviewCard(
                h,
                m,
                previewCardOptions(h, m, model, derived, previewThread, previewAvatar),
              )
            : null,
          model.recentSwitcher?.shown === true &&
            RecentThreadsOverlay(h, rows, model.recentSwitcher),
          snoozeThread !== undefined &&
            SnoozePresetMenu(
              h,
              m,
              snoozeThread,
              currentSnoozePresets(new Date(derived.now), m),
              !sameThreadRef(h.props.selectedThread, snoozeThread.ref) &&
                wokeAtUnseen(snoozeThread, derived.now) !== null,
            ),
          model.guestShare !== null &&
            (model.guestShare.popout === undefined
              ? GuestShareDialog(h, m, model.guestShare)
              : popoutDialog(h, model.guestShare.popout, h.reads.i18n.locale, {
                  guestShare: model.guestShare,
                })),
          model.confirm !== null &&
            (model.confirm.popout === undefined
              ? ConfirmDialog(h, m, model.confirm)
              : popoutDialog(h, model.confirm.popout, h.reads.i18n.locale, {
                  confirm: model.confirm,
                })),
          model.groupDialog != null &&
            ((dialog) => {
              const groups = listedGroups(ctx);
              const memberCount = ctx.props.threads.filter(
                (thread) => thread.group?.id === dialog.group?.id,
              ).length;
              return dialog.popout === undefined
                ? ThreadGroupDialog(h, m, dialog, groups, memberCount)
                : popoutDialog(h, dialog.popout, h.reads.i18n.locale, {
                    group: { dialog, groups, memberCount },
                  });
            })(model.groupDialog),
          model.customSnooze?.popout !== undefined &&
            popoutDialog(h, model.customSnooze.popout, h.reads.i18n.locale, {
              customSnoozeOpenedAt: appClockMs(h.reads.now),
            }),
          model.customSnooze !== null &&
            model.customSnooze.popout === undefined &&
            CustomSnoozeDialog(h, {
              key: "custom-snooze",
              props: { openedAt: appClockMs(h.reads.now) },
              onEmit: (event) => {
                switch (event._tag) {
                  case "Snoozed":
                    return SidebarMessage.PickedCustomSnooze({ snoozedUntil: event.snoozedUntil });
                  case "Cancelled":
                    return SidebarMessage.CancelledDialog();
                  case "RequestedSnoozeOptions":
                    return SidebarMessage.PressedSnoozeOptions();
                }
              },
            }),
        )
    );
  },
});

export const Sidebar = SidebarNoDeps.pipe(
  Component.provide([
    ReturnToMainApp.layer,
    RunSidebarOperations.layer,
    SaveThreadGroups.layer,
    DiscardDraft.layer,
    RestoreDrafts.layer,
    SearchThreadMessages.layer,
    LivePullRequestSummary.layer,
    FinalPullRequestSummaries.layer,
    LiveServerConfig.layer,
    CreateGuestShare.layer,
    LoadOlderSettled.layer,
    AttachDroppedFiles.layer,
    AttachDroppedDraftFiles.layer,
    OpenDroppedFolders.layer,
    CopyReference.layer,
  ]),
);
