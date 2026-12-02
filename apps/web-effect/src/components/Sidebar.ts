import { Command, Component, Mount, Router, Subscription } from "@effect/ui";
import { Html, HtmlCommand, HtmlFiles, HtmlSubscription } from "@effect/ui/html";
import { parseProjectKey, projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  ProjectId,
  type ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import {
  ArrowLeft,
  ArrowRight,
  ChartNoAxesColumn,
  CircleDot,
  Folder,
  GitPullRequestArrow,
  Search,
  Settings,
  SquarePen,
  X,
} from "lucide";

import {
  isThreadJumpModifierHeld,
  resolveHandledCommand,
  SIDEBAR_SHORTCUT_COMMANDS,
  shortcutLabelForCommand,
} from "../lib/keybindings.ts";
import { FLOATING_LAYER } from "./composer/promptEditor/typeToFocus.ts";
import { I18n } from "../i18n/I18n.ts";
import { startWithoutProject } from "./sidebar/sidebarNavigation.ts";
import { AppRoute } from "../routes.ts";
import { draftIdOfComposerKey, listDraftSessions } from "./sidebar/draftSessions.ts";
import { messagesFor } from "../i18n/messages.ts";
import * as ProjectFavicons from "../services/ProjectFavicons.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as Environments from "../services/Environments.ts";
import * as SidebarApi from "../services/SidebarApi.ts";
import * as T3Server from "../services/T3Server.ts";
import { Badge, Button, ListRow, LucideIcon, Popover, Spinner, Tooltip } from "../ui/index.ts";
import { Icons } from "./Icons.ts";
import { SidebarUpdatePill } from "./desktop/updates/SidebarUpdatePill.ts";
import { isElectron } from "../lib/desktop.ts";
import { nativeSidebarMenu, ShowNativeSidebarMenu } from "./sidebar/sidebarNativeMenu.ts";
import { FolderDropOverlay } from "./desktop/drag/FolderDropOverlay.ts";
import { OpenDroppedFolders } from "./desktop/drag/folderDrop.ts";
import { makeOperationRunner, operationErrorText } from "./sidebar/sidebarOperations.ts";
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
import { currentSnoozePresets } from "./sidebar/sidebarMenus.ts";
import { isKeybindingCaptureFocused } from "./sidebar/KeybindingListener.ts";
import { sameProjectRef, sameThreadRef } from "../model.ts";
import { projectOf, threadOf } from "./sidebar/sidebarDerive.ts";
import {
  includesProject,
  includesThread,
  type SidebarProject,
  sidebarThreadOf,
} from "./sidebar/sidebarLogic.ts";
import {
  AddProjectInput,
  ConfirmDialog,
  DraftBlock,
  GuestShareDialog,
  SnoozePresetMenu,
  ThreadPreviewCard,
  CustomSnoozeDialog,
  CustomSnoozeInput,
  ErrorNotice,
  ProjectScopePopover,
  RenameProjectDialog,
  SidebarContextMenu,
  UndoNotice,
} from "./sidebar/SidebarOverlays.ts";
import {
  DragBoundary,
  FolderHeader,
  ProjectBadge,
  RenameInput,
  type RowContext,
  SectionHeader,
  SlimRow,
  ThreadCard,
  avatarProject,
} from "./sidebar/SidebarRows.ts";
import {
  SETTLED_INITIAL_COUNT,
  SIDEBAR_DEFAULT_WIDTH,
  SidebarEvents,
  SidebarMessage,
  SidebarModel,
  SidebarOperation,
  SidebarProps,
  type SidebarSettings,
  type UnsentDraft,
} from "./sidebar/sidebarSchema.ts";
import {
  clampWidth,
  clickedThread,
  commitRename,
  archiveThread,
  confirmDialog,
  ctxOf,
  pickedSnoozePreset,
  droppedOnSection,
  droppedOnThread,
  menuItemsFor,
  openThreadMenu,
  type Ctx,
  type Outcome,
  pressedEscape,
  pressedMenuItem,
  projectMenuAction,
  pressedSearchKey,
  pressedShortcut,
  resizeByKey,
  runUndo,
  settleThreads,
  storedShelves,
  storedWidth,
  showMoreSettled,
  snoozeDefault,
  startRename,
  submitAddProject,
  submitCustomSnooze,
  togglePin,
  toggledShelf,
} from "./sidebar/sidebarUpdate.ts";
import { workspaceMoveEnvironments } from "./thread/threadWorkspace.ts";

export { SidebarEvents, SidebarMessage, SidebarModel, SidebarProps };
export { KeybindingListener } from "./sidebar/KeybindingListener.ts";

export class RunSidebarOperations extends Command.Service<RunSidebarOperations>()(
  "sidebar/RunSidebarOperations",
  {
    args: { operations: Schema.Array(SidebarOperation) },
    success: Schema.Union([SidebarMessage, Component.Noop]),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const run = yield* makeOperationRunner;
      return ({ operations }) =>
        Effect.forEach(operations, run, { discard: true }).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              SidebarMessage.FailedSidebarOperation({ message: operationErrorText(error) }),
          }),
        );
    }),
  );
}

export class SearchThreadMessages extends Command.Service<SearchThreadMessages>()(
  "sidebar/SearchThreadMessages",
  {
    args: {
      query: Schema.String,
      olderSettledBefore: Schema.optional(Schema.String),
      projectIds: Schema.Array(ProjectId),
    },
    success: SidebarMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SidebarApi.SidebarApi;
      return ({ query, olderSettledBefore, projectIds }) =>
        api.searchThreadMessages(query, { olderSettledBefore, projectIds }).pipe(
          Effect.orElseSucceed(() => ({ matches: [], threads: [] })),
          Effect.map(({ matches, threads }) =>
            SidebarMessage.FoundThreadMessages({
              query,
              matches,
              threads: threads.map(sidebarThreadOf),
            }),
          ),
        );
    }),
  );
}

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

export class CreateGuestShare extends Command.Service<CreateGuestShare>()(
  "sidebar/CreateGuestShare",
  { args: { thread: ScopedThreadRef }, success: SidebarMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        EnvironmentServices.EnvironmentServiceSet | EnvironmentServices.EnvironmentServices
      >();
      // The thread's own environment mints the link, as only it serves the thread to guests.
      return ({ thread }) =>
        Effect.flatMap(SidebarApi.SidebarApi, (api) => api.createGuestShare(thread.threadId)).pipe(
          Effect.provide(EnvironmentServices.environmentLayer(thread.environmentId)),
          Effect.provideContext(context),
          Effect.match({
            onSuccess: (link) =>
              SidebarMessage.SucceededCreateGuestShare({
                thread,
                url: link.url,
                expiresAt: link.expiresAt,
              }),
            onFailure: (error) =>
              SidebarMessage.FailedCreateGuestShare({
                thread,
                message: SidebarApi.sidebarErrorText(error),
              }),
          }),
        );
    }),
  );
}

export class LoadOlderSettled extends Command.Service<LoadOlderSettled>()(
  "sidebar/LoadOlderSettled",
  {
    args: {
      settledAt: Schema.String,
      threadId: Schema.optional(ThreadId),
      projectIds: Schema.Array(ProjectId),
    },
    success: SidebarMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SidebarApi.SidebarApi;
      return ({ settledAt, threadId, projectIds }) =>
        api
          .loadOlderSettled({
            before: { settledAt, threadId },
            projectIds,
            limit: SETTLED_PAGE_LIMIT,
          })
          .pipe(
            Effect.match({
              onSuccess: (page) =>
                SidebarMessage.SucceededLoadOlderSettled({
                  threads: page.threads.map(sidebarThreadOf),
                  remaining: page.remaining,
                }),
              onFailure: (error) =>
                SidebarMessage.FailedLoadOlderSettled({
                  message: SidebarApi.sidebarErrorText(error),
                }),
            }),
          );
    }),
  );
}

/** Uploads dropped files and adds them to the thread's composer draft. */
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
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      const composer = yield* ComposerApi.ComposerApi;
      return ({ thread, files, locale }) => {
        // Composer drafts are stored under the thread's `threadKey`.
        const draftKey = threadKey(thread);
        return Effect.forEach(files, (file) =>
          HtmlFiles.readAsBytes(file).pipe(
            Effect.mapError(() =>
              file.name
                ? messagesFor(locale)(msg`Could not read ${{ name: file.name }}.`)
                : messagesFor(locale)(msg("Could not read this file.")),
            ),
            Effect.flatMap((bytes) =>
              server.uploadAttachment({
                name: file.name || "file",
                mimeType: file.type || "application/octet-stream",
                bytes,
              }),
            ),
          ),
        ).pipe(
          Effect.flatMap((uploaded) =>
            composer.loadDraft(draftKey).pipe(
              Effect.flatMap((draft) => {
                const current = Option.getOrElse(draft, () => ({ text: "", attachments: [] }));
                return composer.saveDraft(draftKey, {
                  text: current.text,
                  attachments: [...current.attachments, ...uploaded],
                });
              }),
            ),
          ),
          Effect.match({
            onSuccess: () => SidebarMessage.SucceededAttachFiles({ thread }),
            onFailure: (error) =>
              SidebarMessage.FailedAttachFiles({
                thread,
                message: typeof error === "string" ? error : T3Server.t3ServerErrorText(error),
              }),
          }),
        );
      };
    }),
  );
}

/**
 * Reads which threads, which projects' new threads and which new-thread draft sessions have an
 * unsent composer draft.
 */
const scanUnsentDrafts = (keys: ReadonlyArray<string>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      const sessions = yield* listDraftSessions;
      const candidates = [
        ...keys.map((key) => ({ key, projectKey: undefined })),
        ...sessions.map((session) => ({
          key: session.composerKey,
          projectKey: session.projectKey,
        })),
      ];
      const drafts = yield* Effect.forEach(candidates, ({ key, projectKey: ofProject }) =>
        composer.loadDraft(key).pipe(
          Effect.map(
            Option.flatMap((draft): Option.Option<UnsentDraft> => {
              const text = draft.text.trim();
              return text.length === 0 && draft.attachments.length === 0
                ? Option.none()
                : Option.some({
                    key,
                    preview: text.split("\n")[0]!.slice(0, 80),
                    attachments: draft.attachments.length,
                    ...(ofProject === undefined ? {} : { projectKey: ofProject }),
                  });
            }),
          ),
        ),
      );
      return Stream.make(
        SidebarMessage.FoundUnsentDrafts({ drafts: drafts.flatMap(Option.toArray) }),
      );
    }),
  );

/** The project an unsent new-thread draft is for: its session's pick, else its `new:` key. */
const unsentDraftProjectKey = (draft: UnsentDraft) =>
  draft.projectKey ?? (draft.key.startsWith("new:") ? draft.key.slice("new:".length) : undefined);

const THREAD_TRAVERSAL_COMMANDS: ReadonlySet<string> = new Set(["thread.previous", "thread.next"]);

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
  identificationMode: settings.environmentIdentificationMode,
});

const SETTLED_PAGE_LIMIT = 25;

/** Drags the sidebar's edge: reports each width while the pointer is held, saves it on release. */
const TrackSidebarResize = Mount.makeStream(
  "TrackSidebarResize",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<number>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let dragging = false;
          let last = 0;
          const onDown = (event: PointerEvent) => {
            if (event.button !== 0) return;
            dragging = true;
            event.preventDefault();
          };
          const onMove = (event: PointerEvent) => {
            if (!dragging) return;
            last = clampWidth(
              event.clientX - (node.parentElement?.getBoundingClientRect().left ?? 0),
            );
            Queue.offerUnsafe(queue, last);
          };
          const onUp = () => {
            if (!dragging) return;
            dragging = false;
            if (last > 0) storedWidth.write(last);
          };
          node.addEventListener("pointerdown", onDown);
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onUp);
          return () => {
            node.removeEventListener("pointerdown", onDown);
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

/** `refs` with `project` added, or taken out when it is there. */
const toggledProject = (refs: ReadonlyArray<ScopedProjectRef>, project: ScopedProjectRef) =>
  includesProject(refs, project)
    ? refs.filter((ref) => !sameProjectRef(ref, project))
    : [...refs, project];

/** The listed thread a draft's storage key names. */
const draftThreadOf = (props: SidebarProps, key: string) =>
  props.threads.find((thread) => threadKey(thread.ref) === key)?.ref;

const SidebarDef = Html.component({
  name: "Sidebar",
  props: SidebarProps,
  model: SidebarModel,
  message: SidebarMessage,
  events: SidebarEvents,
  reads: { i18n: I18n },
  restore: (model) => ({
    ...model,
    menu: null,
    intentThread: null,
    renaming: null,
    confirm: null,
    customSnooze: null,
    dragging: null,
    jumpHints: false,
    error: null,
  }),
});

/** Applies an `Outcome`: Model fields, then events, then the Commands it asks for. */
/** The desktop title bar's back or forward button, beside the wordmark as in apps/web. */
const historyButton = (
  h: Html.H<SidebarMessage>,
  model: { readonly tooltip: string | null },
  onBackdrop: boolean,
  direction: "back" | "forward",
  label: string,
) =>
  sidebarTip(h, model, {
    id: `history-${direction}`,
    label,
    side: "bottom",
    element: Button(h, {
      variant: "ghost",
      size: "icon-sm",
      onPress: SidebarMessage.PressedHistory({ direction }),
    })
      .attr("aria-label", label)
      .class(
        onBackdrop
          ? "border-transparent text-white/90 [:hover,[data-pressed]]:bg-white/10 [:hover,[data-pressed]]:text-white"
          : "",
      )
      .children(LucideIcon(h, direction === "back" ? ArrowLeft : ArrowRight, { size: 14 })),
  });

/** The desktop's native menu for a menu the outcome opens. */
const nativeMenuFor = (ctx: Ctx, outcome: Outcome) => {
  const menu = outcome.patch?.menu;
  return menu === undefined || menu === null || typeof menu === "function"
    ? []
    : nativeSidebarMenu(menuItemsFor(ctx, menu), menu);
};

const apply = (outcome: Outcome) =>
  SidebarDef.update(($) => {
    const olderCut = $.props.olderSettled ?? null;
    const operations = outcome.operations ?? [];
    const persist = outcome.persist ?? [];
    const step = $.evolve(outcome.patch ?? {}).emit(...(outcome.events ?? []));
    const withOps =
      operations.length > 0 ? step.run(RunSidebarOperations.make({ operations })) : step;
    const withPersist = persist.length > 0 ? withOps.run(...persist) : withOps;
    const withQuery =
      outcome.searchMessages !== undefined
        ? withPersist.run(
            // Older settled threads search on the primary, as they page in from it.
            SearchThreadMessages.make({
              query: outcome.searchMessages,
              ...(olderCut === null ? {} : { olderSettledBefore: olderCut.before }),
              projectIds: $.model.projectScope.map((ref) => ref.projectId),
            }),
          )
        : withPersist;
    const withShare =
      outcome.createGuestShare !== undefined
        ? withQuery.run(CreateGuestShare.make({ thread: outcome.createGuestShare }))
        : withQuery;
    const older = outcome.loadOlderSettled;
    const withSearch =
      older !== undefined
        ? withShare.run(
            // Older settled threads load from the primary, whose server takes bare ids.
            LoadOlderSettled.make({
              settledAt: older.before.settledAt,
              ...(older.before.thread ? { threadId: older.before.thread.threadId } : {}),
              projectIds: older.projects.map((ref) => ref.projectId),
            }),
          )
        : withShare;
    switch (outcome.focus) {
      case "rename":
        return withSearch.run(
          HtmlCommand.focus(RenameInput, () => Component.noop),
          HtmlCommand.select(RenameInput, () => Component.noop),
        );
      case "add-project":
        return withSearch.run(HtmlCommand.focus(AddProjectInput, () => Component.noop));
      case "custom-snooze":
        return withSearch.run(HtmlCommand.focus(CustomSnoozeInput, () => Component.noop));
      default:
        return withSearch;
    }
  });

// Two letters reach the server only for titles below the older-settled cut.
const MESSAGE_SEARCH_MIN_LENGTH = 2;

const nav = (target: Parameters<typeof SidebarEvents.RequestedNavigate>[0]["target"]) =>
  SidebarEvents.RequestedNavigate({ target });

export const SidebarNoDeps = SidebarDef.make({
  init: () => {
    const width = storedWidth.readOr(0);
    return {
      search: "",
      searchHighlight: 0,
      messageMatches: [],
      searchedOlderThreads: [],
      messageMatchQuery: "",
      snoozedExpanded: storedShelves.snoozed.readOr(false),
      settledExpanded: storedShelves.settled.readOr(false),
      workingExpanded: storedShelves.working.readOr(false),
      settledVisibleCount: SETTLED_INITIAL_COUNT,
      projectFilterOpen: false,
      projectQuery: "",
      projectScope: [],
      addProjectPath: null,
      collapsedFolders: [],
      menu: null,
      renaming: null,
      selection: [],
      selectionAnchor: null,
      confirm: null,
      customSnooze: null,
      undo: null,
      dragging: null,
      jumpHints: false,
      width: Number.isFinite(width) && width > 0 ? clampWidth(width) : SIDEBAR_DEFAULT_WIDTH,
      error: null,
      // Like apps/web, no stage artwork or pill until the stored settings arrive.
      settings: { ...settingsOf(DEFAULT_CLIENT_SETTINGS), identificationMode: "none" },
      environment: SidebarApi.DEFAULT_ENVIRONMENT_INFO,
      guestSharingEnvironments: [],
      workspaceMoveEnvironments: [],
      drafts: [],
      previewThread: null,
      intentThread: null,
      tooltip: null,
      snoozeMenuThread: null,
      attaching: [],
      guestShare: null,
      olderSettled: { threads: [], remaining: null, loading: false, failed: false },
      favicons: {},
    };
  },
  update: {
    UpdatedSearch: ($, { value }) => {
      const query = value.trim();
      return $.combine(
        apply({
          patch: { search: value, searchHighlight: 0 },
          ...(query.length >= MESSAGE_SEARCH_MIN_LENGTH ? { searchMessages: query } : {}),
        }),
      );
    },
    PressedClearSearch: ($) =>
      $.evolve({
        search: "",
        searchHighlight: 0,
        messageMatches: [],
        searchedOlderThreads: [],
        messageMatchQuery: "",
      }),
    PressedSearchKey: ($, { key }) =>
      $.combine(apply(pressedSearchKey(ctxOf($.props, $.model, $.reads.i18n), key))),
    FoundThreadMessages: ($, { query, matches, threads }) =>
      query === $.model.search.trim()
        ? $.evolve({
            messageMatches: matches,
            searchedOlderThreads: threads,
            messageMatchQuery: query,
          })
        : $.model,
    ToggledSnoozed: ($) => $.combine(apply(toggledShelf($.model, "snoozed"))),
    ToggledSettled: ($) => $.combine(apply(toggledShelf($.model, "settled"))),
    ToggledWorking: ($) => $.combine(apply(toggledShelf($.model, "working"))),
    PressedShowMoreSettled: ($) =>
      $.combine(apply(showMoreSettled(ctxOf($.props, $.model, $.reads.i18n)))),
    ToggledProjectFilter: ($) =>
      $.evolve({ projectFilterOpen: (open) => !open, projectQuery: "", addProjectPath: null }),
    ClosedProjectFilter: ($) =>
      $.model.projectFilterOpen
        ? $.evolve({ projectFilterOpen: false, projectQuery: "", addProjectPath: null })
        : $.model,
    PressedProjectRowAction: ($, { project, menuItemId }) =>
      $.combine(
        apply(projectMenuAction(ctxOf($.props, $.model, $.reads.i18n), project, menuItemId)),
      ),
    UpdatedProjectQuery: ($, { value }) => $.evolve({ projectQuery: value }),
    SelectedProjectFilter: ($, { project }) =>
      $.evolve({
        projectScope: project === null ? [] : [project],
        projectFilterOpen: false,
        projectQuery: "",
      }),
    ToggledProjectInFilter: ($, { project }) =>
      $.evolve({ projectScope: (scope) => toggledProject(scope, project) }),
    PressedProjectQueryKey: ($, { key, shift }) => {
      if (key === "Escape") return $.evolve({ projectFilterOpen: false, projectQuery: "" });
      const q = $.model.projectQuery.trim().toLowerCase();
      const first = $.props.projects.find(
        (project) =>
          project.archived !== true && (q === "" || project.title.toLowerCase().includes(q)),
      );
      if (!first) return $.model;
      return shift
        ? $.evolve({ projectScope: (scope) => toggledProject(scope, first.ref) })
        : $.evolve({ projectScope: [first.ref], projectFilterOpen: false, projectQuery: "" });
    },
    // apps/web adds projects in the palette: the machine first, then the source.
    PressedAddProject: ($) =>
      $.evolve({ projectFilterOpen: false, projectQuery: "", addProjectPath: null }).emit(
        SidebarEvents.RequestedAddProject(),
      ),
    UpdatedAddProjectPath: ($, { value }) => $.evolve({ addProjectPath: value }),
    SubmittedAddProject: ($) =>
      $.combine(apply(submitAddProject(ctxOf($.props, $.model, $.reads.i18n)))),
    CancelledAddProject: ($) => $.evolve({ addProjectPath: null }),
    ToggledProjectFolder: ($, { project }) =>
      $.evolve({ collapsedFolders: (folders) => toggledProject(folders, project) }),
    ClickedThread: ($, input) =>
      $.combine(apply(clickedThread(ctxOf($.props, $.model, $.reads.i18n), input))),
    PressedThreadKey: ($, { thread, key, shift }) => {
      const ctx = ctxOf($.props, $.model, $.reads.i18n);
      if (key === "F2") return $.combine(apply(startRename(ctx, thread)));
      if (key === "ContextMenu" || (key === "F10" && shift)) {
        const outcome = openThreadMenu(ctx, thread, $.model.width - 24, 120);
        return $.combine(apply(outcome)).run(...nativeMenuFor(ctx, outcome));
      }
      if (key === "Enter" || key === " ") {
        return $.emit(SidebarEvents.SelectedThread({ thread }));
      }
      return $.model;
    },
    RestedOnThread: ($, { thread }) => $.evolve({ intentThread: thread }),
    DoubleClickedThread: ($, { thread }) =>
      $.combine(apply(startRename(ctxOf($.props, $.model, $.reads.i18n), thread))),
    RightClickedThread: ($, { thread, x, y }) => {
      const ctx = ctxOf($.props, $.model, $.reads.i18n);
      const outcome = openThreadMenu(ctx, thread, x, y);
      return $.combine(apply(outcome)).run(...nativeMenuFor(ctx, outcome));
    },
    RightClickedProject: ($, { project, x, y }) => {
      const menu = { target: "project" as const, project, x, y, submenu: null };
      return $.evolve({ menu }).run(
        ...nativeSidebarMenu(menuItemsFor(ctxOf($.props, $.model, $.reads.i18n), menu), menu),
      );
    },
    // The native menu answers with a leaf, so the in-page menu's submenu step never runs.
    PickedNativeMenuItem: ($, { menuItemId }) =>
      menuItemId === null
        ? $.evolve({ menu: null })
        : $.combine(
            apply(pressedMenuItem(ctxOf($.props, $.model, $.reads.i18n), menuItemId)),
          ).evolve({ menu: null }),
    PressedMenuItem: ($, { menuItemId }) =>
      $.combine(apply(pressedMenuItem(ctxOf($.props, $.model, $.reads.i18n), menuItemId))),
    DismissedMenu: ($) => $.evolve({ menu: null }),
    PickedSubmenuItem: ($, { menuItemId, menu }) =>
      $.combine(
        apply(pressedMenuItem(ctxOf($.props, { ...$.model, menu }, $.reads.i18n), menuItemId)),
      ),
    OpenedSubmenu: ($, { menuItemId }) =>
      $.evolve({ menu: (menu) => (menu === null ? null : { ...menu, submenu: menuItemId }) }),
    ClosedSubmenu: ($) =>
      $.evolve({ menu: (menu) => (menu === null ? null : { ...menu, submenu: null }) }),
    UpdatedRenameTitle: ($, { value }) =>
      $.evolve({
        renaming: (renaming) => (renaming === null ? null : { ...renaming, title: value }),
      }),
    PressedRenameKey: ($, { key }) =>
      key === "Escape"
        ? $.evolve({ renaming: null })
        : $.combine(apply(commitRename(ctxOf($.props, $.model, $.reads.i18n)))),
    BlurredRenameInput: ($) =>
      $.model.renaming?.target === "thread"
        ? $.combine(apply(commitRename(ctxOf($.props, $.model, $.reads.i18n))))
        : $.model,
    PressedNewThread: ($, { project }) =>
      $.evolve({ projectFilterOpen: false }).emit(SidebarEvents.RequestedCreateThread({ project })),
    PressedTogglePinThread: ($, { thread, pinned }) =>
      $.combine(apply(togglePin(ctxOf($.props, $.model, $.reads.i18n), thread, pinned))),
    PressedSettleThread: ($, { thread }) =>
      $.combine(apply(settleThreads(ctxOf($.props, $.model, $.reads.i18n), [thread]))),
    PressedUnsettleThread: ($, { thread }) =>
      $.emit(SidebarEvents.RequestedUnsettleThread({ thread })),
    PressedArchiveThread: ($, { thread }) =>
      $.combine(apply(archiveThread(ctxOf($.props, $.model, $.reads.i18n), thread))),
    PressedUnarchiveThread: ($, { thread }) =>
      $.emit(SidebarEvents.RequestedUnarchiveThread({ thread })),
    PressedSnoozeThread: ($, { thread }) =>
      $.combine(apply(snoozeDefault(ctxOf($.props, $.model, $.reads.i18n), thread))),
    PressedUnsnoozeThread: ($, { thread }) =>
      $.emit(SidebarEvents.RequestedUnsnoozeThread({ thread })),
    PressedDeleteThread: ($, { thread }) => $.emit(SidebarEvents.RequestedDeleteThread({ thread })),
    PressedUndo: ($) => $.combine(apply(runUndo(ctxOf($.props, $.model, $.reads.i18n)))),
    ExpiredUndo: ($, { token }) =>
      $.model.undo?.token === token ? $.evolve({ undo: null }) : $.model,
    ConfirmedDialog: ($) => $.combine(apply(confirmDialog(ctxOf($.props, $.model, $.reads.i18n)))),
    CancelledDialog: ($) =>
      $.evolve({ confirm: null, customSnooze: null, renaming: null, guestShare: null }),
    UpdatedCustomSnoozeAmount: ($, { value }) =>
      $.evolve({
        customSnooze: (custom) => (custom === null ? null : { ...custom, amount: value }),
      }),
    SelectedCustomSnoozeUnit: ($, { value }) =>
      value === "minutes" || value === "hours" || value === "days"
        ? $.evolve({
            customSnooze: (custom) => (custom === null ? null : { ...custom, unit: value }),
          })
        : $.model,
    SubmittedCustomSnooze: ($) =>
      $.combine(apply(submitCustomSnooze(ctxOf($.props, $.model, $.reads.i18n)))),
    PressedShortcut: ($, { command }) =>
      command === "chat.newWithoutProject"
        ? $.run(startWithoutProject($.props.selectedThread?.environmentId))
        : $.combine(apply(pressedShortcut(ctxOf($.props, $.model, $.reads.i18n), command))),
    PressedEscape: ($) => $.combine(apply(pressedEscape(ctxOf($.props, $.model, $.reads.i18n)))),
    HeldJumpModifier: ($) => ($.model.jumpHints ? $.model : $.evolve({ jumpHints: true })),
    ReleasedJumpModifier: ($) => ($.model.jumpHints ? $.evolve({ jumpHints: false }) : $.model),
    StartedThreadDrag: ($, { thread, section }) =>
      $.evolve({ dragging: { thread, section }, menu: null }),
    EndedThreadDrag: ($) => $.evolve({ dragging: null }),
    DroppedOnThread: ($, input) =>
      $.combine(apply(droppedOnThread(ctxOf($.props, $.model, $.reads.i18n), input))),
    DroppedOnSection: ($, { section, dragged }) =>
      $.combine(apply(droppedOnSection(ctxOf($.props, $.model, $.reads.i18n), section, dragged))),
    ResizedSidebar: ($, { width }) => $.evolve({ width: clampWidth(width) }),
    PressedResizeKey: ($, { key }) => $.combine(apply(resizeByKey($.model, key))),
    FailedSidebarOperation: ($, { message }) => $.evolve({ error: message }),
    DismissedError: ($) => $.evolve({ error: null }),
    PressedToggleTheme: ($) => $.emit(SidebarEvents.RequestedToggleTheme()),
    PressedToggleSidebar: ($) => $.emit(SidebarEvents.RequestedToggleSidebar()),
    PressedOpenCommandPalette: ($) => $.emit(SidebarEvents.RequestedOpenCommandPalette()),
    PressedOpenSettings: ($) => $.emit(SidebarEvents.RequestedOpenSettings()),
    PressedNavigate: ($, { target }) => $.emit(nav(target)),
    PressedHome: ($) => $.emit(SidebarEvents.RequestedGoHome()),
    PressedHistory: ($, { direction }) => $.emit(SidebarEvents.RequestedHistory({ direction })),
    ChangedClientSettings: ($, { settings }) => $.evolve({ settings }),
    ChangedEnvironment: ($, { environment }) => $.evolve({ environment }),
    ChangedGuestSharingEnvironments: ($, { environmentIds }) =>
      $.evolve({ guestSharingEnvironments: environmentIds }),
    ChangedWorkspaceMoveEnvironments: ($, { environmentIds }) =>
      $.evolve({ workspaceMoveEnvironments: environmentIds }),
    FoundUnsentDrafts: ($, { drafts }) => $.evolve({ drafts }),
    PressedDiscardDraft: ($, { key }) =>
      $.combine(
        apply({
          patch: { drafts: (drafts) => drafts.filter((draft) => draft.key !== key) },
          operations: [SidebarOperation.DiscardDraft({ key })],
        }),
      ),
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
    RequestedOpenThreadPreview: ($, { thread }) =>
      $.model.dragging !== null || $.model.menu !== null || $.model.renaming !== null
        ? $.model
        : $.evolve({ previewThread: thread }),
    RequestedCloseThreadPreview: ($) => $.evolve({ previewThread: null }),
    RequestedTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    DismissedTooltip: ($, { id }) =>
      $.model.tooltip === id ? $.evolve({ tooltip: null }) : $.model,
    PressedSnoozeMenu: ($, { thread }) =>
      $.evolve({
        snoozeMenuThread: (open) => (sameThreadRef(open, thread) ? null : thread),
        previewThread: null,
      }),
    ClosedSnoozeMenu: ($) => $.evolve({ snoozeMenuThread: null }),
    PickedSnoozePreset: ($, { thread, presetId }) =>
      $.combine(apply(pickedSnoozePreset(ctxOf($.props, $.model, $.reads.i18n), thread, presetId))),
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
    DroppedFilesOnThread: ($, { thread, files }) =>
      files.length === 0
        ? $.model
        : $.evolve({
            attaching: (refs) => (includesThread(refs, thread) ? refs : [...refs, thread]),
          }).run(AttachDroppedFiles.make({ thread, files, locale: $.reads.i18n.locale })),
    SucceededAttachFiles: ($, { thread }) =>
      $.evolve({ attaching: (refs) => refs.filter((ref) => !sameThreadRef(ref, thread)) }).emit(
        SidebarEvents.SelectedThread({ thread }),
      ),
    FailedAttachFiles: ($, { thread, message }) =>
      $.evolve({
        attaching: (refs) => refs.filter((ref) => !sameThreadRef(ref, thread)),
        error: message,
      }),
    SucceededCreateGuestShare: ($, { thread, url, expiresAt }) =>
      sameThreadRef($.model.guestShare?.thread ?? null, thread)
        ? $.evolve({ guestShare: { thread, url, expiresAt, error: null, creating: false } })
        : $.model,
    FailedCreateGuestShare: ($, { thread, message }) =>
      sameThreadRef($.model.guestShare?.thread ?? null, thread)
        ? $.evolve({
            guestShare: { thread, url: null, expiresAt: null, error: message, creating: false },
          })
        : $.model,
    PressedCreateGuestShare: ($) => {
      const share = $.model.guestShare;
      return share === null || share.creating || share.url !== null
        ? $.model
        : $.combine(
            apply({
              patch: { guestShare: { ...share, error: null, creating: true } },
              createGuestShare: share.thread,
            }),
          );
    },
    PressedCopyGuestLink: ($) => {
      const url = $.model.guestShare?.url;
      return url
        ? $.combine(apply({ operations: [SidebarOperation.CopyText({ text: url })] }))
        : $.model;
    },
    PressedStopGuestShare: ($) => {
      const share = $.model.guestShare;
      return share === null
        ? $.model
        : $.combine(
            apply({
              patch: { guestShare: null },
              operations: [SidebarOperation.CloseGuestShare({ thread: share.thread })],
            }),
          );
    },
    SucceededLoadOlderSettled: ($, { threads, remaining }) =>
      $.evolve({
        olderSettled: (older) => ({
          threads: [...older.threads, ...threads],
          remaining,
          loading: false,
          failed: false,
        }),
      }),
    FoundProjectFavicons: ($, { favicons }) => $.evolve({ favicons }),
    FailedLoadOlderSettled: ($) =>
      $.evolve({ olderSettled: (older) => ({ ...older, loading: false, failed: true }) }),
  },
  subscriptions: ({ model, props }) => {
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
    const intentRef = model.intentThread;
    const intent =
      intentRef === null || sameThreadRef(intentRef, props.selectedThread)
        ? null
        : (props.threads.find((thread) => sameThreadRef(thread.ref, intentRef)) ?? null);
    return [
      intent !== null &&
        Subscription.make("threadIntent", threadKey(intent.ref), () => prefetchThread(intent.ref)),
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
        "environment",
        Stream.unwrap(
          Effect.gen(function* () {
            const api = yield* SidebarApi.SidebarApi;
            return api.environmentInfo.pipe(
              Stream.map((environment) => SidebarMessage.ChangedEnvironment({ environment })),
            );
          }),
        ),
      ),
      // Guest links are a per-environment setting, so each environment's config says.
      Subscription.make("guestSharingEnvironments", guestSharingEnvironments),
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
      // apps/web: thread traversal runs before a focused editor can consume its key. Jumps and
      // the rest wait for the bubble phase, because focused widgets claim them.
      props.shortcutsDisabled !== true &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (press.composing || press.defaultPrevented || press.repeat) return undefined;
            if (overlayOpen && model.selection.length === 0) return undefined;
            if (isKeybindingCaptureFocused()) return undefined;
            const command = resolveHandledCommand(press, THREAD_TRAVERSAL_COMMANDS);
            return command === null ? undefined : SidebarMessage.PressedShortcut({ command });
          },
          { preventDefault: true, capture: true },
        ),
      props.shortcutsDisabled !== true &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (press.composing) return undefined;
            if (press.key === "Escape" && overlayOpen) return SidebarMessage.PressedEscape();
            if (press.defaultPrevented || press.repeat) return undefined;
            if (overlayOpen && model.selection.length === 0) return undefined;
            const command = resolveHandledCommand(press, SIDEBAR_SHORTCUT_COMMANDS);
            if (command !== null && THREAD_TRAVERSAL_COMMANDS.has(command)) return undefined;
            if (
              (command === "thread.settle" || command === "thread.pin") &&
              document.querySelector(FLOATING_LAYER) !== null
            ) {
              return undefined;
            }
            if (command !== null) return SidebarMessage.PressedShortcut({ command });
            return (press.key === "Meta" || press.key === "Control") &&
              !model.jumpHints &&
              isThreadJumpModifierHeld(press)
              ? SidebarMessage.HeldJumpModifier()
              : undefined;
          },
          { preventDefault: true },
        ),
      model.jumpHints &&
        HtmlSubscription.onDocument("keyup", (press) =>
          press.key === "Meta" || press.key === "Control"
            ? SidebarMessage.ReleasedJumpModifier()
            : undefined,
        ),
      model.jumpHints &&
        HtmlSubscription.onWindow("blur", () => SidebarMessage.ReleasedJumpModifier()),
    ];
  },
  view: (h, model) => {
    const ctx = ctxOf(h.props, model, h.reads.i18n);
    const { derived, m } = ctx;
    const rows: RowContext = {
      props: ctx.props,
      model,
      derived,
      nowMs: Date.parse(derived.now),
      m,
    };
    const { partition } = derived;
    // Visible rows are the rows' own refs, so identity finds each row's place.
    const jumpIndex = new Map(derived.visibleThreads.map((ref, index) => [ref, index]));
    const jumpOf = (ref: ScopedThreadRef) => jumpIndex.get(ref) ?? -1;
    const isCollapsed = (project: SidebarProject) =>
      includesProject(model.collapsedFolders, project.ref);
    const scoped = derived.scopedProjects;
    const nothingActive =
      partition.pinned.length +
        partition.active.length +
        partition.working.length +
        partition.snoozed.length ===
      0;
    const undoShortcut = shortcutLabelForCommand("thread.undo");
    const stageLabel = resolveStageLabel(model.environment.serverVersion);
    const stage = resolveStageVariant(stageLabel, model.settings.identificationMode);
    const pill =
      model.settings.identificationMode === "pill" ? resolveStagePillLabel(stageLabel) : null;
    const menuItems = model.menu === null ? [] : menuItemsFor(ctx, model.menu);
    const previewThread =
      model.previewThread === null ? undefined : threadOf(derived, model.previewThread);
    const snoozeThread =
      model.snoozeMenuThread === null ? undefined : threadOf(derived, model.snoozeMenuThread);

    const previewProvider = model.environment.providers.find(
      (provider) => provider.instanceId === previewThread?.provider,
    );

    const listChildren = derived.searching
      ? [
          derived.searchResults.length + derived.messageResults.length === 0
            ? h.li
                .key("search-empty")
                .attr("role", "status")
                .class("list-none px-2 py-6 text-center text-xs text-sidebar-muted-foreground")
                .children(m(msg("No threads found")))
            : null,
          ...derived.searchResults.map((thread) =>
            SlimRow(h, rows, thread, "search", jumpOf(thread.ref)),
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
            SlimRow(h, rows, thread, "search", jumpOf(thread.ref), {
              snippet,
              source,
              query: model.search.trim(),
            }),
          ),
        ]
      : [
          ...DraftBlock(
            h,
            model.drafts.filter((draft) => {
              const ofProject = unsentDraftProjectKey(draft);
              return (
                (draft.key.startsWith("new:") || draft.key.startsWith("draft:")) &&
                (model.projectScope.length === 0 ||
                  model.projectScope.some((ref) => projectKey(ref) === ofProject))
              );
            }),
            derived.projectByKey,
            m,
          ),
          nothingActive &&
          !model.drafts.some(
            (draft) => draft.key.startsWith("new:") || draft.key.startsWith("draft:"),
          ) &&
          (derived.settledCount === 0 || scoped.length > 0)
            ? h.li
                .key("empty")
                .class(
                  "flex list-none flex-col items-center gap-2 px-2 py-6 text-center text-xs text-sidebar-muted-foreground",
                )
                .children(
                  h.props.projects.length === 0
                    ? [
                        h.span.key("t").children(m(msg("No projects yet"))),
                        Button(h, {
                          variant: "outline",
                          size: "micro",
                          onPress: SidebarMessage.PressedAddProject(),
                        })
                          .key("b")
                          .children(Icons.plus(h, 11), m(msg("Add project"))),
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
                          Button(h, {
                            variant: "outline",
                            size: "micro",
                            onPress: SidebarMessage.SelectedProjectFilter({ project: null }),
                          })
                            .key("b")
                            .children(m(msg("Show all projects"))),
                        ]
                      : [
                          h.span.key("t").children(m(msg("No active threads"))),
                          ...h.props.projects.slice(0, 4).map((project) =>
                            Button(h, {
                              variant: "outline",
                              size: "micro",
                              onPress: SidebarMessage.PressedNewThread({ project: project.ref }),
                            })
                              .key(projectKey(project.ref))
                              .children(m(msg`New in ${{ project: project.title }}`)),
                          ),
                        ],
                )
            : null,
          partition.pinned.length > 0
            ? DragBoundary(h, rows, "pinned", m(msg({ context: "sidebar section" })`Pinned`))
            : null,
          ...partition.pinned.map((thread) => ThreadCard(h, rows, thread, jumpOf(thread.ref))),
          partition.pinned.length > 0 || model.dragging !== null
            ? DragBoundary(h, rows, "active", m(msg({ context: "sidebar section" })`Active`))
            : null,
          ...(derived.folders === null
            ? partition.active.map((thread) => ThreadCard(h, rows, thread, jumpOf(thread.ref)))
            : derived.folders.flatMap((folder) => {
                const collapsed = isCollapsed(folder.project);
                // A closed folder still shows the open thread, and counts the rest.
                const shown = collapsed
                  ? folder.threads.filter((thread) =>
                      sameThreadRef(thread.ref, h.props.selectedThread),
                    )
                  : folder.threads;
                return [
                  FolderHeader(
                    h,
                    m,
                    folder.project,
                    folder.threads.length,
                    folder.threads.length - shown.length,
                    collapsed,
                  ),
                  ...shown.map((thread) => SlimRow(h, rows, thread, "active", jumpOf(thread.ref))),
                ];
              })),
          partition.working.length > 0
            ? SectionHeader(h, rows, {
                section: "working",
                label: m(msg({ context: "sidebar section" })`Working`),
                count: partition.working.length,
                expanded: model.workingExpanded,
                onToggle: SidebarMessage.ToggledWorking(),
                pinToBottom: true,
              })
            : null,
          ...derived.shownWorking.map((thread) =>
            SlimRow(h, rows, thread, "working", jumpOf(thread.ref)),
          ),
          partition.snoozed.length > 0 || model.dragging !== null
            ? SectionHeader(h, rows, {
                section: "snoozed",
                label: m(msg({ context: "sidebar section" })`Snoozed`),
                count: partition.snoozed.length,
                expanded: model.snoozedExpanded,
                onToggle: SidebarMessage.ToggledSnoozed(),
                pinToBottom: partition.working.length === 0,
              })
            : null,
          ...derived.shownSnoozed.map((thread) =>
            SlimRow(h, rows, thread, "snoozed", jumpOf(thread.ref)),
          ),
          SectionHeader(h, rows, {
            section: "settled",
            label: m(msg({ context: "sidebar section" })`Settled`),
            count: derived.settledCount,
            expanded: model.settledExpanded,
            onToggle: SidebarMessage.ToggledSettled(),
            pinToBottom:
              partition.working.length === 0 &&
              partition.snoozed.length === 0 &&
              model.dragging === null,
          }),
          ...derived.shownSettled.map((thread) =>
            SlimRow(h, rows, thread, "settled", jumpOf(thread.ref)),
          ),
          model.settledExpanded && (derived.hiddenSettledCount > 0 || model.olderSettled.failed)
            ? h.li
                .key("settled-more")
                .class("list-none")
                .children(
                  ListRow(h, {
                    tone: "sidebar",
                    disabled: model.olderSettled.loading,
                    onPress: SidebarMessage.PressedShowMoreSettled(),
                    icon: model.olderSettled.loading
                      ? Spinner(h, { size: 14 })
                      : Icons.chevronDown(h, 14),
                    title: model.olderSettled.loading
                      ? m(msg("Loading"))
                      : model.olderSettled.failed
                        ? m(msg("Could not load older threads. Retry"))
                        : m(
                            msg`${plural({ count: Math.min(derived.hiddenSettledCount, 25) }, { one: part`Show ${{ count: Math.min(derived.hiddenSettledCount, 25) }} more`, other: part`Show ${{ count: Math.min(derived.hiddenSettledCount, 25) }} more` })}`,
                          ),
                  }),
                )
            : null,
        ];

    return h.aside
      .attr("aria-label", m(msg("Sidebar")))
      .attr("data-app-sidebar", "")
      .attr("style", `width:min(${model.width}px, 85vw)`)
      .class(
        "relative flex h-full shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar text-sidebar-foreground",
        // At phone width the sidebar opens over the page, as apps/web's sheet, instead of
        // squeezing the main column.
        "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-xl",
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
            h.div
              .class(
                "relative z-10 ml-[calc(var(--workspace-controls-left)+1px)] flex shrink-0 items-center",
              )
              .children(
                sidebarTip(h, model, {
                  id: "toggle",
                  label: sidebarToggleTitle(m),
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
                      historyButton(h, model, stage !== null, "back", m(msg("Go back"))),
                      historyButton(h, model, stage !== null, "forward", m(msg("Go forward"))),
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
          h.div.class("flex items-center gap-1").children(
            h.div
              .class(
                "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70",
              )
              .children(
                LucideIcon(h, Search, { size: 16 }),
                h.input
                  .attr("type", "search")
                  .attr("placeholder", m(msg({ context: "search field placeholder" })`Search`))
                  .attr("aria-label", m(msg("Search threads")))
                  .attr("role", "combobox")
                  .attr("aria-autocomplete", "list")
                  .attr("aria-expanded", derived.searching ? "true" : "false")
                  .attr("aria-controls", "sidebar-thread-list")
                  .class(
                    "h-auto min-w-0 flex-1 bg-transparent p-0 text-sm font-medium leading-normal text-sidebar-foreground outline-none placeholder:text-sidebar-muted-foreground [&::-webkit-search-cancel-button]:hidden",
                  )
                  .value(model.search)
                  .on("input", ({ value }) => SidebarMessage.UpdatedSearch({ value }))
                  .on(
                    "keydown",
                    ({ key, composing }) =>
                      !composing &&
                      (key === "ArrowDown" ||
                        key === "ArrowUp" ||
                        key === "Enter" ||
                        key === "Escape")
                        ? SidebarMessage.PressedSearchKey({ key })
                        : undefined,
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
              h.props.projects.length > 0 &&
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
                    const projectScopeLabel =
                      scoped.length > 0
                        ? m(
                            msg`Projects: ${{ projects: scoped.map((project) => project.title).join(", ") }}`,
                          )
                        : m(msg("Projects"));
                    return h.div.class("contents").children(
                      sidebarTip(h, model, {
                        id: "project-scope",
                        label: projectScopeLabel,
                        element: SidebarIconButton(h, {
                          label: projectScopeLabel,
                          element: popover.trigger({ element: h.button }),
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
                              : LucideIcon(h, Folder, { size: 16 }),
                        ),
                      }),
                      popover.mounted &&
                        ProjectScopePopover(h, m, model, derived.orderedProjects, popover),
                    );
                  },
                }),
              sidebarTip(h, model, {
                id: "new-thread",
                label: shortcutLabelForCommand("chat.new")
                  ? m(msg`New thread (${{ shortcut: shortcutLabelForCommand("chat.new") }})`)
                  : m(msg("New thread")),
                element: SidebarIconButton(h, {
                  label: m(msg("New thread")),
                  onPress: SidebarMessage.PressedNavigate({ target: "new" }),
                  size: 7,
                }).children(LucideIcon(h, SquarePen, { size: 16 })),
              }),
            ),
          ),
        ),

        // Folders dropped from the OS file manager open as projects; rows take file drops first.
        h.div
          .class("relative z-10 flex min-h-0 flex-1 flex-col")
          .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
          .on("drop", ({ files }) =>
            files.length === 0
              ? undefined
              : SidebarMessage.DroppedOnThreadList({ files: [...files] }),
          )
          .on("dragenter", SidebarMessage.EnteredFolderDropZone())
          .on("dragleave", SidebarMessage.LeftFolderDropZone())
          .children(
            h.ul
              .attr("id", "sidebar-thread-list")
              .attr("role", derived.searching ? "listbox" : "presentation")
              .attr("aria-label", derived.searching ? m(msg("Thread search results")) : undefined)
              .class("relative flex min-h-0 flex-1 flex-col gap-px overflow-y-auto p-2")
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
          // One tooltip group, so moving along the footer opens each tooltip at once.
          Tooltip.Provider(h, {
            key: "footer-tips",
            props: {},
            view: () =>
              h.div.class("flex w-full min-w-0 flex-row items-center gap-1").children(
                sidebarTip(h, model, {
                  id: "settings",
                  label: m(msg("Settings")),
                  element: SidebarIconButton(h, {
                    label: m(msg("Settings")),
                    onPress: SidebarMessage.PressedOpenSettings(),
                    active:
                      h.props.activeRouteTag === "Settings" ||
                      h.props.activeRouteTag === "SettingsSection",
                  }).children(LucideIcon(h, Settings, { size: 16 })),
                }),
                sidebarTip(h, model, {
                  id: "pull-requests",
                  label: m(msg("Pull requests")),
                  element: SidebarIconButton(h, {
                    label: m(msg("Pull requests")),
                    onPress: SidebarMessage.PressedNavigate({ target: "pull-requests" }),
                    active: h.props.activeRouteTag === "PullRequests",
                  }).children(LucideIcon(h, GitPullRequestArrow, { size: 16 })),
                }),
                sidebarTip(h, model, {
                  id: "issues",
                  label: m(msg({ context: "sidebar link to the list of issues" })`Issues`),
                  element: SidebarIconButton(h, {
                    label: m(msg({ context: "sidebar link to the list of issues" })`Issues`),
                    onPress: SidebarMessage.PressedNavigate({ target: "issues" }),
                    active: h.props.activeRouteTag === "Issues",
                  }).children(LucideIcon(h, CircleDot, { size: 16 })),
                }),
                sidebarTip(h, model, {
                  id: "usage",
                  label: m(msg("Usage")),
                  element: SidebarIconButton(h, {
                    label: m(msg("Usage")),
                    onPress: SidebarMessage.PressedNavigate({ target: "usage" }),
                    active: h.props.activeRouteTag === "Usage",
                  }).children(LucideIcon(h, ChartNoAxesColumn, { size: 16 })),
                }),
                model.undo !== null ? UndoNotice(h, m, model.undo, undoShortcut) : null,
                // In a browser it shows only while connected machines or providers can update.
                SidebarUpdatePill(h, {}),
              ),
          }),
        ),

        h.div
          .attr("role", "separator")
          .attr("aria-orientation", "vertical")
          .attr("aria-label", m(msg("Resize Sidebar")))
          .attr("aria-valuenow", String(model.width))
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
            TrackSidebarResize().pipe(
              Mount.map((width) => SidebarMessage.ResizedSidebar({ width })),
            ),
          ),

        model.menu !== null &&
          menuItems.length > 0 &&
          // The desktop shows it as a native menu.
          !isElectron &&
          SidebarContextMenu(
            h,
            model.menu,
            menuItems,
            model.menu.target === "project"
              ? m(msg("Project actions"))
              : model.menu.target === "bulk"
                ? m(msg("Selected threads"))
                : m(msg("Thread actions")),
          ),
        previewThread !== undefined || model.previewThread === null
          ? ThreadPreviewCard(h, m, {
              thread: previewThread,
              project: previewThread
                ? avatarProject(
                    { model },
                    previewThread,
                    projectOf(derived, previewThread.groupProject),
                  )
                : undefined,
              projectLabel: previewThread
                ? (projectOf(derived, previewThread.groupProject)?.repoName ??
                  projectOf(derived, previewThread.groupProject)?.title ??
                  null)
                : null,
              environmentLabel: previewThread?.environmentLabel ?? h.props.environmentLabel ?? null,
              driver: previewProvider?.driver,
              modelLabel: previewThread
                ? (previewProvider?.models.find((entry) => entry.slug === previewThread.model)
                    ?.name ?? previewThread.model)
                : "",
              dark: h.props.theme === "dark",
              titleOffset:
                previewThread !== undefined &&
                previewThread.settled !== true &&
                !previewThread.snoozedUntil
                  ? 32
                  : 0,
            })
          : null,
        snoozeThread !== undefined &&
          SnoozePresetMenu(h, m, snoozeThread, currentSnoozePresets(new Date(derived.now), m)),
        model.guestShare !== null && GuestShareDialog(h, m, model.guestShare),
        model.confirm !== null && ConfirmDialog(h, m, model.confirm),
        model.customSnooze !== null && CustomSnoozeDialog(h, m, model.customSnooze),
        model.renaming?.target === "project" && RenameProjectDialog(h, m, model.renaming.title),
      );
  },
});

export const Sidebar = SidebarNoDeps.pipe(
  Component.provide(ShowNativeSidebarMenu.layer),
  Component.provide(RunSidebarOperations.layer),
  Component.provide(SearchThreadMessages.layer),
  Component.provide(CreateGuestShare.layer),
  Component.provide(LoadOlderSettled.layer),
  Component.provide(AttachDroppedFiles.layer),
  Component.provide(OpenDroppedFolders.layer),
);
