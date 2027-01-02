import * as Schema from "effect/Schema";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Story from "effect/ui/testing/Story";
import * as Locator from "effect/ui/testing/Locator";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import type * as View from "effect/ui/View";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { I18n } from "../i18n/I18n.ts";
import { declinedNavigations } from "../lib/navigationBlocks.ts";
import { UpdateUiState } from "../lib/appsWebUiState.ts";
import { groupProjects } from "../lib/projectGroups.ts";
import type { ProjectItem, ThreadItem } from "../model.ts";
import { SidebarRequestError } from "../services/SidebarApi.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import {
  AttachDroppedDraftFiles,
  AttachDroppedFiles,
  heldFileDropOutcome,
  SidebarEvents,
  SidebarMessage,
  SidebarNoDeps,
} from "./Sidebar.ts";
import { AppRoute, DraftId, threadRoute } from "../routes.ts";
import { SidebarOperation } from "./sidebar/sidebarSchema.ts";
import { AppClock } from "../lib/appClock.ts";
import {
  searchHistoryFile,
  StoredSearchHistory,
  StoredSettledShelf,
  StoredSidebarWidth,
  StoredSnoozedShelf,
  StoredWorkingShelf,
  StoredCollapsedGroups,
} from "./sidebar/sidebarStored.ts";
import { findForMessageMatch } from "./sidebar/messageFind.ts";
import { sidebarProjectOf, sidebarThreadOf } from "./sidebar/sidebarLogic.ts";
import {
  answered,
  ctxOf,
  messageSearchFailed,
  messageSearchOf,
  LoadOlderSettled,
  DiscardDraft,
  menuItemsFor,
  RestoreDrafts,
  RunSidebarOperations,
  SaveThreadGroups,
} from "./sidebar/sidebarUpdate.ts";

const saved = SidebarMessage.SavedGroupDialog({ failed: [], message: null });
import { Toast } from "../ui/index.ts";
import { StoredWrappedOpened } from "./wrapped/wrappedNotice.ts";
import type { SidebarProps } from "./sidebar/sidebarSchema.ts";

const NOW = "2026-11-26T04:00:00.000Z";
const SHELVES = { settledExpanded: false, snoozedExpanded: false, workingExpanded: false };

const project = (id: string, title: string): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId: LOCAL_ENVIRONMENT_ID,
  title,
  workspaceRoot: `/workspace/${title}`,
  defaultProvider: ProviderInstanceId.make("devReplay"),
  defaultModel: "showcase",
});

const thread = (id: string, title: string, updatedAt: string): ThreadItem => ({
  id: ThreadId.make(id),
  environmentId: LOCAL_ENVIRONMENT_ID,
  projectId: ProjectId.make("proj-1"),
  title,
  status: "idle",
  provider: ProviderInstanceId.make("devReplay"),
  model: "showcase",
  interactionMode: "default",
  runtimeMode: "full-access",
  branch: "main",
  updatedAt,
  latestMessagePreview: null,
  hasPendingApproval: false,
  lastError: null,
});

const projects = [
  project("proj-1", "codething-mvp"),
  project("proj-2", "effect"),
  project("proj-3", "website"),
].map(sidebarProjectOf);
const threads = [
  thread("thread-1", "Try Effect UI", "2026-11-26T03:00:00.000Z"),
  thread("thread-2", "Port the sidebar", "2026-11-26T02:00:00.000Z"),
].map(sidebarThreadOf);
const [first, second] = threads;

const props: SidebarProps = {
  projects,
  threads,
  selectedThread: first!.ref,
  primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
  activeRouteTag: "EnvironmentThread",
  connectionStatus: "live",
  theme: "dark",
  confirmThreadDelete: true,
};

const isOperations = Schema.is(Schema.Struct({ operations: Schema.Array(SidebarOperation) }));

const settled = (
  current: SidebarProps["threads"],
  done: ReadonlyArray<SidebarProps["threads"][number]>,
): SidebarProps["threads"] =>
  current.map((row) =>
    done.some((thread) => threadKey(thread.ref) === threadKey(row.ref))
      ? { ...row, settled: true }
      : row,
  );

const story = (start: SidebarProps = props) =>
  Story.start(SidebarNoDeps, start)
    .shared(I18n, { locale: "en" })
    .shared(AppClock, NOW)
    .shared(StoredSidebarWidth, 256)
    .shared(StoredSettledShelf, false)
    .shared(StoredSnoozedShelf, false)
    .shared(StoredWorkingShelf, false)
    .shared(StoredCollapsedGroups, [])
    .shared(StoredSearchHistory, searchHistoryFile([]))
    .keepPending("config")
    .keepPending("configs")
    .keepPending("finalPullRequests");

type SearchArgs = {
  readonly environmentId: EnvironmentId;
  readonly query: string;
  readonly projectIds: ReadonlyArray<ProjectId>;
  readonly olderSettledBefore?: string;
  readonly environmentLabel?: string;
};

/** The message search's args, one per machine it asks, for the search as typed now. */
const searchArgs = (cursor: {
  readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>;
}) =>
  ["messageSearch", "messageSearchAcross"].flatMap(
    (name) =>
      (cursor.queryInfo.find((info) => info.name === name)?.args ??
        []) as ReadonlyArray<SearchArgs>,
  );

describe("Sidebar", () => {
  it("attaches files dropped on another row only once its own navigation commits, as apps/web", () => {
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    const id = "sidebar-file-drop-1";
    const drop = () =>
      story()
        .send(SidebarMessage.DroppedFilesOnThread({ thread: second!.ref, files: [file] }))
        .expectExact(Router.Push.make({ route: threadRoute(second!.ref) }))
        // An unsaved-changes prompt stopped the navigation: the drop waits for its answer.
        .resolve(Router.Push, "blocked");
    const key = (s: ReturnType<typeof drop>) =>
      s.current.subscriptions().find((entry) => entry.includes("held-file-drop"));

    // Stay, or another navigation first, cancels the drop.
    const stayed = drop();
    stayed.subscription(key(stayed)!, SidebarMessage.LeftHeldFileDrop({ id }));
    assert.deepStrictEqual(stayed.current.pending, []);
    assert.isUndefined(key(stayed));

    // Leave anyway: the drop's own navigation commits, and its files are attached.
    const left = drop();
    left
      .subscription(key(left)!, SidebarMessage.ArrivedForFileDrop({ id }))
      .expectExact(AttachDroppedFiles.make({ thread: second!.ref, files: [file], locale: "en" }))
      .resolve(AttachDroppedFiles, SidebarMessage.SucceededAttachFiles({ thread: second!.ref }));
    assert.isUndefined(key(left));
  });

  it("attaches files dropped on an unsent draft's row to its composer, as apps/web", () => {
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    const key = "draft:draft-1";
    const attach = AttachDroppedDraftFiles.make({ key, files: [file] });
    // The draft on screen takes them at once.
    story({ ...props, activeDraftKey: key })
      .send(SidebarMessage.DroppedFilesOnDraft({ key, files: [file] }))
      .expectExact(attach)
      .resolve(AttachDroppedDraftFiles, Component.noop);
    // Another draft's take them once the navigation to it commits.
    const away = story()
      .send(SidebarMessage.DroppedFilesOnDraft({ key, files: [file] }))
      .expectExact(
        Router.Push.make({
          route: AppRoute.Draft({ params: { draftId: DraftId.make("draft-1") } }),
        }),
      )
      .resolve(Router.Push, "blocked");
    const held = away.current.subscriptions().find((entry) => entry.includes("held-file-drop"))!;
    away
      .subscription(held, SidebarMessage.ArrivedForFileDrop({ id: "sidebar-file-drop-1" }))
      .expectExact(attach)
      .resolve(AttachDroppedDraftFiles, Component.noop);
  });

  it.effect(
    "a held file drop waits for the navigation to its thread, which a prompt may let through",
    () =>
      Effect.gen(function* () {
        const router = yield* Router.Router;
        const registry = yield* AtomRegistry.AtomRegistry;
        const route = threadRoute(second!.ref);
        const outcome = (id: string, run: Effect.Effect<unknown>) =>
          Effect.gen(function* () {
            const fiber = yield* heldFileDropOutcome(id, second!.ref).pipe(
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* run;
            return yield* Fiber.join(fiber);
          });
        const blocked = Effect.scoped(
          Effect.gen(function* () {
            yield* router.block("unsaved");
            assert.strictEqual(yield* router.push(route), "blocked");
          }),
        );
        yield* blocked;
        // Leave anyway: the stopped navigation runs again, and nothing goes into the address.
        const left = yield* outcome(
          "drop-1",
          router.retry({ _tag: "Navigate", href: AppRoute.print(route), replace: false }),
        );
        assert.deepStrictEqual(
          left,
          Option.some(SidebarMessage.ArrivedForFileDrop({ id: "drop-1" })),
        );
        assert.strictEqual(router.location().hash, "");
        // Stay: the prompt's answer cancels the drop, even if the thread opens later.
        yield* router.push(threadRoute(first!.ref));
        const stayed = yield* outcome(
          "drop-2",
          Effect.sync(() => registry.update(declinedNavigations, (n) => n + 1)),
        );
        assert.deepStrictEqual(
          stayed,
          Option.some(SidebarMessage.LeftHeldFileDrop({ id: "drop-2" })),
        );
        // Another navigation first cancels it too.
        const elsewhere = yield* outcome("drop-3", router.push(AppRoute.Usage()));
        assert.deepStrictEqual(
          elsewhere,
          Option.some(SidebarMessage.LeftHeldFileDrop({ id: "drop-3" })),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Router.memory({ routes: AppRoute, url: "/workflows" }),
            AtomRegistry.layer,
          ),
        ),
      ),
  );

  it("a thread dropped on another project's folder opens Move to project with it chosen, as apps/web (#53170)", () => {
    const moving = { ...first!, projectId: ProjectId.make("proj-1") };
    const effect = projects[1]!;
    const s = story({
      ...props,
      projectFolders: true,
      threads: [moving, { ...second!, projectId: effect.id, groupProject: effect.ref }],
    })
      .send(
        SidebarMessage.ChangedWorkspaceMoveEnvironments({ environmentIds: [LOCAL_ENVIRONMENT_ID] }),
      )
      .send(SidebarMessage.StartedThreadDrag({ thread: moving.ref, section: "active" }));
    // Its own folder takes no drop.
    s.send(SidebarMessage.DraggedOverProjectFolder({ project: projects[0]!.ref }));
    assert.isNull(s.model.threadMoveOver ?? null);
    s.send(SidebarMessage.DraggedOverProjectFolder({ project: effect.ref }));
    assert.strictEqual(s.model.threadMoveOver, projectKey(effect.ref));
    s.send(
      SidebarMessage.DroppedOnProjectFolder({ project: effect.ref, dragged: moving.ref }),
    ).emitted(
      SidebarEvents.RequestedMoveThreadWorkspace({ thread: moving.ref, projectId: effect.id }),
    );
    assert.isNull(s.model.dragging);
  });

  it("Ctrl+Tab flips back to the previous thread, and held, picks from the recent list, as apps/web", () => {
    const third = sidebarThreadOf(
      thread("thread-3", "Wire keybindings", "2026-11-26T01:00:00.000Z"),
    );
    const s = story({ ...props, threads: [...threads, third] })
      .send(SidebarMessage.VisitedThread({ key: threadKey(second!.ref) }))
      .send(SidebarMessage.VisitedThread({ key: threadKey(first!.ref) }));
    // A tap goes straight back to the thread visited before this one.
    s.send(SidebarMessage.PressedRecentThreads({ backwards: false, ctrl: false })).emitted(
      SidebarEvents.SelectedThread({ thread: second!.ref }),
    );
    // Held, the list opens on the previous thread and shows once the tap delay passes.
    s.send(SidebarMessage.PressedRecentThreads({ backwards: false, ctrl: true }));
    assert.deepStrictEqual(s.model.recentSwitcher?.order, [
      threadKey(first!.ref),
      threadKey(second!.ref),
      threadKey(third.ref),
    ]);
    assert.strictEqual(s.model.recentSwitcher?.highlight, 1);
    s.send(SidebarMessage.ElapsedRecentSwitcherDelay());
    assert.isTrue(s.model.recentSwitcher?.shown);
    s.send(
      SidebarMessage.PressedRecentSwitcherKey({
        key: "Tab",
        ctrl: true,
        shift: false,
        command: "thread.recent.next",
      }),
    );
    s.send(SidebarMessage.ReleasedRecentSwitcherControl()).emitted(
      SidebarEvents.SelectedThread({ thread: third.ref }),
    );
    assert.isNull(s.model.recentSwitcher);
  });

  it("Ctrl+Tab returns to an unsent draft this window visited, until it is emptied, as apps/web", () => {
    const key = "draft:draft-unsent";
    const draftRoute = AppRoute.Draft({ params: { draftId: DraftId.make("draft-unsent") } });
    const s = story()
      .send(
        SidebarMessage.FoundUnsentDrafts({
          drafts: [{ key, preview: "Check the retry loop", attachments: 0 }],
        }),
      )
      .send(SidebarMessage.VisitedThread({ key: threadKey(second!.ref) }))
      .send(SidebarMessage.VisitedThread({ key }))
      .send(SidebarMessage.VisitedThread({ key: threadKey(first!.ref) }));
    s.send(SidebarMessage.PressedRecentThreads({ backwards: false, ctrl: false }))
      .expectExact(Router.Push.make({ route: draftRoute }))
      .resolve(Router.Push, "blocked");
    s.send(SidebarMessage.PressedRecentThreads({ backwards: false, ctrl: true }));
    assert.deepStrictEqual(s.model.recentSwitcher?.order, [
      threadKey(first!.ref),
      key,
      threadKey(second!.ref),
    ]);
    s.send(SidebarMessage.CancelledRecentSwitcher());
    // Emptied, it leaves the sidebar and the switcher.
    s.send(SidebarMessage.FoundUnsentDrafts({ drafts: [] }));
    s.send(SidebarMessage.PressedRecentThreads({ backwards: false, ctrl: false })).emitted(
      SidebarEvents.SelectedThread({ thread: second!.ref }),
    );
  });

  it("keeps a renamed row where its rename began, and ends the rename once the row leaves, as apps/web", () => {
    const s = story({ ...props, workingShelf: true })
      .send(SidebarMessage.PressedThreadKey({ thread: first!.ref, key: "F2", shift: false }))
      .resolve(HtmlCommand.Focus, { found: true })
      .resolve(HtmlCommand.Select, { found: true });
    const sectionsOf = () =>
      ctxOf(s.current.props, s.model, {
        reads: { ...SHELVES, i18n: { locale: "en" }, now: NOW },
        queries: s.queries,
      }).derived.partition;
    assert.include(sectionsOf().active, first);
    // The thread starts working: the Working shelf would take its row, and the typed title.
    s.props((current) => ({
      ...current,
      threads: current.threads.map((row) =>
        row.ref === first!.ref ? { ...row, status: "running" as const } : row,
      ),
    }));
    assert.isNotNull(s.model.renaming);
    assert.deepStrictEqual(
      sectionsOf().active.map((row) => row.ref.threadId),
      [first!.ref.threadId, second!.ref.threadId],
    );
    assert.lengthOf(sectionsOf().working, 0);
    // Archived, the row leaves and its rename ends.
    s.props((current) => ({
      ...current,
      threads: current.threads.filter((row) => row.ref !== first!.ref),
    }));
    const left = s.current.subscriptions().find((entry) => entry.includes("renaming-row-left"));
    assert.isDefined(left);
    s.subscription(left!, SidebarMessage.PressedRenameKey({ key: "Escape" }));
    assert.isNull(s.model.renaming);
  });

  it("opens the thread on its running terminal from the row's terminal badge", () => {
    story()
      .send(SidebarMessage.PressedTerminalBadge({ thread: second!.ref, terminalId: "term-2" }))
      .emitted(
        SidebarEvents.RequestedRevealTerminal({ thread: second!.ref, terminalId: "term-2" }),
      );
  });

  it("settles the open thread, opens the next one and undoes it", () => {
    const s = story().send(SidebarMessage.PressedSettleThread({ thread: first!.ref }));
    s.emitted(SidebarEvents.RequestedSettleThread({ thread: first!.ref, nextThread: second!.ref }));
    // As apps/web, the notice waits for the settle to go through: nothing to undo yet.
    assert.notInclude(s.subscriptions.join(), "undoExpiry");
    s.send(SidebarMessage.PressedUndo());
    assert.strictEqual(s.current.pending.length, 0);
    s.props((current) => ({ ...current, threads: settled(current.threads, [first!]) }));
    assert.strictEqual(s.model.undo?.action, "Settled");
    // A thread that was never un-settled goes back without a restored time.
    s.send(SidebarMessage.PressedUndo()).expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [
        SidebarOperation.RestoreUnsettled({ thread: first!.ref, restoreUnsettledAt: null }),
      ],
    });
    assert.isNull(s.model.undo);
    s.resolve(RunSidebarOperations, Component.noop);
  });

  it("answers a send-and-next with the next open row, and none past the last (#49032)", () => {
    story()
      .props((current) => ({ ...current, advanceRequest: { seq: 1, from: first!.ref } }))
      .send(SidebarMessage.ReceivedAdvanceRequest({ seq: 1, from: first!.ref }))
      .emitted(SidebarEvents.AdvancedFromThread({ seq: 1, from: first!.ref, next: second!.ref }))
      .send(SidebarMessage.ReceivedAdvanceRequest({ seq: 2, from: second!.ref }))
      .emitted(SidebarEvents.AdvancedFromThread({ seq: 2, from: second!.ref, next: null }));
    story()
      .props((current) => ({ ...current, threads: settled(current.threads, [second!]) }))
      .send(SidebarMessage.ReceivedAdvanceRequest({ seq: 1, from: first!.ref }))
      .emitted(SidebarEvents.AdvancedFromThread({ seq: 1, from: first!.ref, next: null }));
  });

  it("moves on from the open thread it snoozes, wrapping as a snooze from elsewhere does (#52810)", () => {
    story()
      .send(SidebarMessage.PickedSnoozePreset({ thread: first!.ref, presetId: "custom" }))
      .send(SidebarMessage.PickedCustomSnooze({ snoozedUntil: "2099-01-01T09:00:00.000Z" }))
      .emitted(SidebarEvents.ParkedOpenThread({ from: first!.ref, next: second!.ref }));
    story()
      .send(SidebarMessage.ReceivedAdvanceRequest({ seq: 1, from: second!.ref, wrap: true }))
      .emitted(SidebarEvents.AdvancedFromThread({ seq: 1, from: second!.ref, next: first!.ref }));
  });

  // Story.explore can't give a component its shared reads in effect 4.2.0, and the Sidebar reads
  // AppClock, so these are the orders it would search, written out.
  it("grows one notice for repeated settles and undoes them together", () => {
    const s = story()
      .send(SidebarMessage.PressedSettleThread({ thread: first!.ref }))
      .emitted(SidebarEvents.RequestedSettleThread({ thread: first!.ref, nextThread: second!.ref }))
      .send(SidebarMessage.PressedSettleThread({ thread: second!.ref }))
      .emitted(SidebarEvents.RequestedSettleThread({ thread: second!.ref, nextThread: undefined }))
      .props((current) => ({ ...current, threads: settled(current.threads, [first!, second!]) }));
    const latest = s.model.undo;
    assert.strictEqual(latest?.count, 2);
    // A grown notice restarts its timer: the expiry follows the latest token.
    assert.include(s.subscriptions, `undoExpiry:${latest!.token}`);
    s.send(SidebarMessage.ExpiredUndo({ token: latest!.token - 1 }));
    assert.strictEqual(s.model.undo, latest);

    s.send(SidebarMessage.PressedUndo()).expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [first!, second!].map((thread) =>
        SidebarOperation.RestoreUnsettled({ thread: thread.ref, restoreUnsettledAt: null }),
      ),
    });
    // A second press, or the notice's own timer, has nothing left to undo.
    s.send(SidebarMessage.PressedUndo()).send(SidebarMessage.ExpiredUndo({ token: latest!.token }));
    assert.isNull(s.model.undo);
    assert.strictEqual(s.current.pending.length, 1);
    assert.notInclude(s.subscriptions.join(), "undoExpiry");
    s.resolve(RunSidebarOperations, Component.noop);
  });

  it("archives with an undo that unarchives, reopening only the open thread", () => {
    const s = story()
      .send(SidebarMessage.PressedArchiveThread({ thread: first!.ref }))
      .emitted(SidebarEvents.RequestedArchiveThread({ thread: first!.ref }))
      .send(SidebarMessage.PressedArchiveThread({ thread: second!.ref }))
      .emitted(SidebarEvents.RequestedArchiveThread({ thread: second!.ref }))
      .props((current) => ({ ...current, threads: [] }));
    assert.strictEqual(s.model.undo?.action, "Archived");
    s.send(SidebarMessage.PressedUndo()).emitted(
      SidebarEvents.RequestedUnarchiveThread({ thread: first!.ref, reopen: true }),
      SidebarEvents.RequestedUnarchiveThread({ thread: second!.ref }),
    );
  });

  it("asks before unpinning while the confirm-unpin setting is on, as apps/web", () => {
    const pinned = { ...first!, pinned: true };
    const s = story({ ...props, threads: [pinned, second!], confirmThreadUnpin: true })
      .send(SidebarMessage.PressedTogglePinThread({ thread: pinned.ref, pinned: false }))
      .expectNone();
    assert.strictEqual(s.model.confirm?.kind, "unpin-threads");
    s.send(SidebarMessage.ConfirmedDialog()).emitted(
      SidebarEvents.RequestedTogglePinThread({ thread: pinned.ref, pinned: false }),
    );
    assert.strictEqual(s.model.undo?.action, "Unpinned");
  });

  it("undoing a snooze puts an earlier wake time back, and wakes the thread once it passed, as apps/web (#63233)", () => {
    const earlierWake = "2026-11-26T05:00:00.000Z";
    const newWake = "2026-11-26T09:00:00.000Z";
    const asleep = sidebarThreadOf({
      ...thread("thread-2", "Port the sidebar", "2026-11-26T02:00:00.000Z"),
      snoozedAt: "2026-11-26T03:00:00.000Z",
      snoozedUntil: earlierWake,
    });
    const snoozedAgain = { ...asleep, snoozedUntil: newWake };
    const snooze = () =>
      story({ ...props, threads: [first!, asleep] })
        .send(SidebarMessage.PickedSnoozePreset({ thread: asleep.ref, presetId: "custom" }))
        .send(SidebarMessage.PickedCustomSnooze({ snoozedUntil: newWake }))
        .resolve(RunSidebarOperations, Component.noop)
        .props((current) => ({ ...current, threads: [first!, snoozedAgain] }));

    const s = snooze();
    s.send(SidebarMessage.PressedUndo()).expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [SidebarOperation.SnoozeUntil({ thread: asleep.ref, snoozedUntil: earlierWake })],
    });
    s.resolve(RunSidebarOperations, Component.noop);

    // The earlier time passed while the notice showed: the thread is due, so Undo wakes it.
    snooze()
      .shared(AppClock, "2026-11-26T06:00:00.000Z")
      .send(SidebarMessage.PressedUndo())
      .emitted(SidebarEvents.RequestedUnsnoozeThread({ thread: asleep.ref }))
      .expectNone();
  });

  it("dismisses a woken thread's Woke status as seen at its wake", () => {
    const wokeAt = "2026-11-26T03:30:00.000Z";
    const woken = sidebarThreadOf({
      ...thread("thread-2", "Port the sidebar", "2026-11-26T02:00:00.000Z"),
      snoozedAt: "2026-11-26T02:30:00.000Z",
      snoozedUntil: wokeAt,
      lastVisitedAt: "2026-11-26T02:00:00.000Z",
    });
    const s = story()
      .props((current) => ({ ...current, threads: [first!, woken] }))
      .send(SidebarMessage.PressedDismissWoke({ thread: woken.ref }))
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [SidebarOperation.VisitThread({ thread: woken.ref, visitedAt: wokeAt })],
    });
    s.resolve(RunSidebarOperations, Component.noop);
  });

  it("toggles the selected thread's latest result between read and unread", () => {
    const completedAt = "2026-11-26T02:30:00.000Z";
    const updatedAt = "2026-11-26T02:45:00.000Z";
    const unseen = sidebarThreadOf({
      ...thread("thread-1", "Try Effect UI", updatedAt),
      latestRunCompletedAt: completedAt,
      lastVisitedAt: "2026-11-26T02:00:00.000Z",
    });
    const s = story()
      .props((current) => ({ ...current, threads: [unseen, second!] }))
      .send(SidebarMessage.PressedShortcut({ command: "thread.toggleRead" }))
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [SidebarOperation.VisitThread({ thread: unseen.ref, visitedAt: updatedAt })],
    });
    s.resolve(RunSidebarOperations, Component.noop)
      .props((current) => ({
        ...current,
        threads: [{ ...unseen, lastVisitedAt: updatedAt }, second!],
      }))
      .send(SidebarMessage.PressedShortcut({ command: "thread.toggleRead" }))
      .emitted(SidebarEvents.RequestedMarkThreadUnread({ thread: unseen.ref }));
    // A thread with no finished run has nothing to mark.
    s.props((current) => ({ ...current, selectedThread: second!.ref })).send(
      SidebarMessage.PressedShortcut({ command: "thread.toggleRead" }),
    );
    assert.strictEqual(s.current.pending.length, 0);
  });

  it("takes no drop on the Snoozed shelf, as apps/web", () => {
    const s = story()
      .send(SidebarMessage.StartedThreadDrag({ thread: second!.ref, section: "active" }))
      .send(SidebarMessage.DroppedOnSection({ section: "snoozed", dragged: second!.ref }));
    assert.isNull(s.model.dragging);
    assert.strictEqual(s.current.pending.length, 0);
    assert.isNull(s.model.undo);
  });

  it("a row dropped between a group's members joins it, and one dropped outside leaves, as apps/web (#51000)", () => {
    const group = { id: "g1", name: "Launch" };
    const third = sidebarThreadOf(thread("thread-3", "Draft docs", "2026-11-26T01:00:00.000Z"));
    const grouped = threads.map((row) => ({ ...row, group }));
    const s = story({ ...props, threads: [...grouped, third] }).loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    const groupOps = () => {
      const args = s.current.pending[0]?.command.args;
      return isOperations(args)
        ? args.operations.filter((operation) => operation._tag === "SetThreadGroup")
        : [];
    };
    // Just above a member, under the heading or the member before it: inside the group.
    s.send(SidebarMessage.StartedThreadDrag({ thread: third.ref, section: "active" }))
      .send(
        SidebarMessage.DroppedOnThread({
          thread: grouped[0]!.ref,
          dragged: third.ref,
          y: 5,
          height: 40,
        }),
      )
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(groupOps(), [
      SidebarOperation.SetThreadGroup({ thread: third.ref, group, expectedGroup: null }),
    ]);
    s.resolve(RunSidebarOperations, Component.noop);
    // A member dropped below a non-member leaves its group.
    s.send(SidebarMessage.StartedThreadDrag({ thread: grouped[0]!.ref, section: "active" }))
      .send(
        SidebarMessage.DroppedOnThread({
          thread: third.ref,
          dragged: grouped[0]!.ref,
          y: 30,
          height: 40,
        }),
      )
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(groupOps(), [
      SidebarOperation.SetThreadGroup({
        thread: grouped[0]!.ref,
        group: null,
        expectedGroup: group,
      }),
    ]);
    s.resolve(RunSidebarOperations, Component.noop);
  });

  it("a dragged group heading moves its members together past the row it lands on, as apps/web (#51000)", () => {
    const group = { id: "g1", name: "Launch" };
    const other = { id: "g2", name: "Docs" };
    const row = (id: string, key: string) => ({
      ...sidebarThreadOf(thread(id, id, "2026-11-26T01:00:00.000Z")),
      activeOrderKey: key,
    });
    const [lone, a, b, c] = [row("lone", "b0"), row("a", "c0"), row("b", "c1"), row("c", "d0")];
    const s = story({
      ...props,
      threads: [lone!, { ...a!, group }, { ...b!, group }, { ...c!, group: other }],
    }).send(SidebarMessage.DroppedGroup({ groupId: "g1", section: "active", onThread: c!.ref }));
    s.expectExact(RunSidebarOperations);
    const args = s.current.pending[0]?.command.args;
    const ops = isOperations(args) ? args.operations : [];
    assert.deepStrictEqual(
      ops.map((op) => (op._tag === "ReorderActive" ? op.thread.threadId : op._tag)),
      ["a", "b"],
    );
    const keys = ops.flatMap((op) => (op._tag === "ReorderActive" ? [op.orderKey] : []));
    assert.isTrue(keys[0]! < keys[1]!);
    s.resolve(RunSidebarOperations, Component.noop);
    // Its own members are no target.
    s.send(SidebarMessage.DroppedGroup({ groupId: "g1", section: "active", onThread: b!.ref }));
    assert.strictEqual(s.current.pending.length, 0);
  });

  it("Active lists thread groups above ungrouped threads, and a drop across that line does nothing, as apps/web (#51400)", () => {
    const group = { id: "g1", name: "Launch" };
    const other = { id: "g2", name: "Docs" };
    const row = (id: string, key: string) => ({
      ...sidebarThreadOf(thread(id, id, "2026-11-26T01:00:00.000Z")),
      activeOrderKey: key,
    });
    const [lone, a, b, c] = [row("lone", "b0"), row("a", "c0"), row("b", "c1"), row("c", "d0")];
    const s = story({
      ...props,
      threads: [lone!, { ...a!, group }, { ...b!, group }, { ...c!, group: other }],
    }).loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    // A heading can't land among the ungrouped threads.
    s.send(SidebarMessage.DroppedGroup({ groupId: "g1", section: "active", onThread: lone!.ref }));
    assert.strictEqual(s.current.pending.length, 0);
    // An ungrouped thread dropped between two groups would sit above one.
    s.send(SidebarMessage.StartedThreadDrag({ thread: lone!.ref, section: "active" })).send(
      SidebarMessage.DroppedOnThread({ thread: b!.ref, dragged: lone!.ref, y: 30, height: 40 }),
    );
    assert.isNull(s.model.dragging);
    assert.strictEqual(s.current.pending.length, 0);
  });

  it("the drop line shows only where apps/web's resolveSidebarDropTarget takes the drop", () => {
    const group = { id: "g1", name: "Launch" };
    const other = { id: "g2", name: "Docs" };
    const row = (id: string, key: string) => ({
      ...sidebarThreadOf(thread(id, id, "2026-11-26T01:00:00.000Z")),
      activeOrderKey: key,
    });
    const [lone, a, b, c] = [row("lone", "b0"), row("a", "c0"), row("b", "c1"), row("c", "d0")];
    const s = story({
      ...props,
      threads: [lone!, { ...a!, group }, { ...b!, group }, { ...c!, group: other }],
    }).loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    // A heading among the ungrouped threads lands nowhere; past the next group it lands below it.
    s.send(SidebarMessage.StartedGroupDrag({ groupId: "g1", section: "active" }));
    s.send(SidebarMessage.DraggedOverThread({ thread: lone!.ref, y: 10, height: 40 }));
    assert.isNull(s.model.dropSlot);
    s.send(SidebarMessage.DraggedOverThread({ thread: c!.ref, y: 10, height: 40 }));
    assert.deepStrictEqual(s.model.dropSlot, { row: threadKey(c!.ref), edge: "bottom" });
    s.send(SidebarMessage.EndedGroupDrag());
    assert.isNull(s.model.dropSlot);
    // An ungrouped thread between two groups lands nowhere; under a heading it joins the group.
    s.send(SidebarMessage.StartedThreadDrag({ thread: lone!.ref, section: "active" }));
    s.send(SidebarMessage.DraggedOverThread({ thread: b!.ref, y: 30, height: 40 }));
    assert.isNull(s.model.dropSlot);
    s.send(SidebarMessage.DraggedOverThread({ thread: a!.ref, y: 10, height: 40 }));
    assert.deepStrictEqual(s.model.dropSlot, { row: threadKey(a!.ref), edge: "top" });
    s.send(SidebarMessage.LeftDropRow({ row: threadKey(a!.ref) }));
    assert.isNull(s.model.dropSlot);
    s.send(SidebarMessage.DraggedOverGroupHeading({ groupId: "g2", section: "active" }));
    assert.deepStrictEqual(s.model.dropSlot, { row: "group:active:g2", edge: "bottom" });
  });

  it("an unpinned member dragged inside a pinned group is pinned where it lands, as apps/web (#51687)", () => {
    const group = { id: "g1", name: "Launch" };
    const keyed = { ...first!, group, pinned: true, pinOrderKey: "m" };
    const loose = { ...second!, group };
    const s = story({ ...props, threads: [keyed, loose] });
    const drop = (y: number) =>
      SidebarMessage.DroppedOnThread({ thread: keyed.ref, dragged: loose.ref, y, height: 40 });
    // Back on its own place: nothing changes, so nothing pins it.
    s.send(SidebarMessage.StartedThreadDrag({ thread: loose.ref, section: "pinned" })).send(
      drop(30),
    );
    assert.strictEqual(s.current.pending.length, 0);
    s.send(SidebarMessage.StartedThreadDrag({ thread: loose.ref, section: "pinned" }))
      .send(drop(5))
      .expectExact(RunSidebarOperations);
    const args = s.current.pending[0]?.command.args;
    const ops = isOperations(args) ? args.operations : [];
    assert.deepStrictEqual(
      ops.map((op) => `${op._tag}:${"thread" in op ? op.thread.threadId : ""}`),
      ["PinAt:thread-2"],
    );
    s.resolve(RunSidebarOperations, Component.noop);
  });

  it("pinned threads reorder in the boring sidebar, and an active row there stays put, as apps/web (#68251)", () => {
    const top = { ...first!, pinned: true, pinOrderKey: "a" };
    const below = { ...second!, pinned: true, pinOrderKey: "b" };
    const third = sidebarThreadOf(
      thread("thread-3", "Wire keybindings", "2026-11-26T01:00:00.000Z"),
    );
    const s = story({ ...props, projectFolders: true, threads: [top, below, third] });
    s.send(SidebarMessage.StartedThreadDrag({ thread: below.ref, section: "pinned" }))
      .send(
        SidebarMessage.DroppedOnThread({ thread: top.ref, dragged: below.ref, y: 5, height: 40 }),
      )
      .expectExact(RunSidebarOperations);
    const args = s.current.pending[0]?.command.args;
    const ops = isOperations(args) ? args.operations : [];
    assert.includeMembers(
      ops.map((op) => op._tag),
      ["ReorderPinned"],
    );
    s.resolve(RunSidebarOperations, Component.noop);
    // The folders below Pinned own their order: an active row dropped on another stays put.
    s.props((current) => ({
      ...current,
      threads: [top, { ...below, pinned: false, pinOrderKey: undefined }, third],
    }));
    s.send(SidebarMessage.StartedThreadDrag({ thread: third.ref, section: "active" })).send(
      SidebarMessage.DroppedOnThread({ thread: below.ref, dragged: third.ref, y: 5, height: 40 }),
    );
    assert.strictEqual(s.current.pending.length, 0);
    assert.isNull(s.model.dragging);
  });

  it("settles a row dropped among the settled ones, as apps/web", () => {
    const s = story()
      .props((current) => ({ ...current, threads: settled(current.threads, [first!]) }))
      .send(SidebarMessage.StartedThreadDrag({ thread: second!.ref, section: "active" }))
      .send(
        SidebarMessage.DroppedOnThread({
          thread: first!.ref,
          dragged: second!.ref,
          y: 30,
          height: 40,
        }),
      );
    assert.isNull(s.model.dragging);
    assert.strictEqual(s.model.undo?.action, "Settled");
  });

  it("widens the project filter when the open thread is outside it", () => {
    const outside = projects[1]!.ref;
    const s = story()
      .send(SidebarMessage.SelectedProjectFilter({ project: outside }))
      .emitted(SidebarEvents.ChangedProjectScope({ keys: [] }))
      .resolve(UpdateUiState, Component.noop);
    assert.deepStrictEqual(s.model.projectScope, [outside]);
    assert.include(
      s.subscriptions,
      `revealSelectedThread:${JSON.stringify(threadKey(first!.ref))}`,
    );
    s.send(SidebarMessage.ChangedSelectedThread({ thread: first!.ref }))
      .emitted(SidebarEvents.ChangedProjectScope({ keys: [] }))
      .resolve(UpdateUiState, Component.noop);
    assert.deepStrictEqual(s.model.projectScope, []);
  });

  it("copies an unsent draft's path and discards it from its menu", () => {
    const key = `new:${projectKey(projects[0]!.ref)}`;
    const s = story()
      .send(SidebarMessage.FoundUnsentDrafts({ drafts: [{ key, preview: "hi", attachments: 0 }] }))
      .send(SidebarMessage.RightClickedDraft({ key, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "copy-path" }))
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [SidebarOperation.CopyText({ text: projects[0]!.workspaceRoot })],
    });
    s.resolve(RunSidebarOperations, Component.noop)
      .send(SidebarMessage.RightClickedDraft({ key, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "discard" }))
      .expectExact(DiscardDraft);
    assert.deepStrictEqual(s.model.drafts, []);
    assert.isNull(s.model.menu);
    // As apps/web, the notice follows the clear, and undo puts the kept draft back.
    assert.strictEqual(s.model.undo, null);
    const row = { key, preview: "hi", attachments: 0 };
    const discarded = { row, draft: { text: "hi", attachments: [] }, session: null };
    s.resolve(DiscardDraft, SidebarMessage.DiscardedDraft({ discarded }));
    assert.strictEqual(s.model.undo?.action, "Discarded");
    assert.strictEqual(s.model.undo?.count, 1);
    s.send(SidebarMessage.PressedUndo()).expectExact(RestoreDrafts);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, { drafts: [discarded] });
    assert.isNull(s.model.undo);
    s.resolve(RestoreDrafts, SidebarMessage.RestoredDrafts({ rows: [row], refused: [] }));
    assert.deepStrictEqual(s.model.drafts, [row]);
  });

  it("keeps a draft written to since its discard, says why, and keeps offering Undo", () => {
    const key = `new:${projectKey(projects[0]!.ref)}`;
    const row = { key, preview: "hi", attachments: 0 };
    const discarded = { row, draft: { text: "hi", attachments: [] }, session: null };
    const s = story()
      .send(SidebarMessage.RestoredDrafts({ rows: [], refused: [discarded] }))
      .sent(
        Toast.Owner,
        Toast.add({
          id: "sidebar:restore-draft",
          variant: "error",
          title: "Failed to restore draft",
          description: "The draft has new content.",
        }),
      );
    assert.strictEqual(s.model.undo?.action, "Discarded");
    assert.deepStrictEqual(s.model.undo?.drafts, [discarded]);
    s.send(SidebarMessage.PressedUndo()).expectExact(RestoreDrafts);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, { drafts: [discarded] });
  });

  it("offers Continue on another machine… where links are offered, and opens App's dialog", () => {
    const offered = (s: ReturnType<typeof story>) =>
      menuItemsFor(
        ctxOf(s.current.props, s.model, {
          reads: { ...SHELVES, i18n: { locale: "en" }, now: NOW },
          queries: s.queries,
        }),
        { target: "thread", thread: first!.ref, x: 10, y: 10, submenu: null },
      ).some((item) => item.id === "continue-elsewhere");
    assert.isFalse(offered(story()));
    const s = story().loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({
        environment: { capabilities: { peerLinks: true } },
      }),
    );
    assert.isTrue(offered(s));
    // A session without the operate scope may not move the thread.
    s.send(SidebarMessage.ChangedReadOnlyEnvironments({ environmentIds: [LOCAL_ENVIRONMENT_ID] }));
    assert.isFalse(offered(s));
    s.send(SidebarMessage.ChangedReadOnlyEnvironments({ environmentIds: [] }))
      .send(SidebarMessage.RightClickedThread({ thread: first!.ref, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "continue-elsewhere" }))
      .emitted(SidebarEvents.RequestedThreadHandoff({ thread: first!.ref }));
    assert.isNull(s.model.menu);
  });

  it("copies a folded thread's own project folder, not its group's, as apps/web (#65888)", () => {
    const own = projects[1]!;
    const folded = {
      ...first!,
      projectId: own.id,
      worktreePath: null,
      memberProject: { ref: own.ref, title: own.title, workspaceRoot: own.workspaceRoot },
    };
    const s = story({ ...props, threads: [folded, second!] })
      .send(SidebarMessage.RightClickedThread({ thread: folded.ref, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "copy-path" }))
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [SidebarOperation.CopyText({ text: own.workspaceRoot })],
    });
    s.resolve(RunSidebarOperations, Component.noop);
  });

  it("pops a thread out into its own window, and returns it, while pop-outs are on", () => {
    const s = story();
    s.props((props) => ({ ...props, threadPopouts: { poppedOut: [] } }))
      .send(SidebarMessage.RightClickedThread({ thread: first!.ref, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "popout" }))
      .emitted(SidebarEvents.RequestedThreadPopout({ thread: first!.ref, open: true }));
    s.props((props) => ({ ...props, threadPopouts: { poppedOut: [threadKey(first!.ref)] } }))
      .send(SidebarMessage.RightClickedThread({ thread: first!.ref, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "popout" }))
      .emitted(SidebarEvents.RequestedThreadPopout({ thread: first!.ref, open: false }));
  });

  it("adds a thread to a group named in the dialog, and takes it out again, as apps/web (#51000)", () => {
    const s = story().loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    s.send(SidebarMessage.RightClickedThread({ thread: first!.ref, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "group" }))
      .send(SidebarMessage.UpdatedGroupName({ value: " Launch " }))
      .send(SidebarMessage.SubmittedGroupDialog({}))
      .expectExact(SaveThreadGroups);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [
        SidebarOperation.JoinNewThreadGroup({
          threads: [{ thread: first!.ref, expectedGroup: null }],
          name: "Launch",
        }),
      ],
    });
    // apps/web: the dialog stays open until every thread moved.
    assert.isTrue(s.model.groupDialog?.saving);
    const group = { id: "g1", name: "Launch" };
    s.resolve(SaveThreadGroups, saved).props((current) => ({
      ...current,
      threads: current.threads.map((row) =>
        threadKey(row.ref) === threadKey(first!.ref) ? { ...row, group } : row,
      ),
    }));
    s.send(SidebarMessage.RightClickedThread({ thread: first!.ref, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "ungroup" }))
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [
        SidebarOperation.SetThreadGroup({ thread: first!.ref, group: null, expectedGroup: group }),
      ],
    });
    s.resolve(RunSidebarOperations, Component.noop);
  });

  it("keeps the group dialog open for the threads that failed to move, as apps/web (#58559)", () => {
    const s = story().loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    const second = threads[1]!;
    s.send(SidebarMessage.ReceivedGroupRequest({ threads: [first!.ref, second.ref] }))
      .send(SidebarMessage.UpdatedGroupName({ value: "Launch" }))
      .send(SidebarMessage.SubmittedGroupDialog({}))
      .expectExact(SaveThreadGroups);
    // Neither Cancel nor a second submit acts while the changes save.
    s.send(SidebarMessage.ClosedGroupDialog()).send(SidebarMessage.SubmittedGroupDialog({}));
    assert.strictEqual(s.current.pending.length, 1);
    const group = { id: "g1", name: "Launch" };
    s.resolve(
      SaveThreadGroups,
      SidebarMessage.SavedGroupDialog({ failed: [second.ref], message: "Offline" }),
    ).props((current) => ({
      ...current,
      threads: current.threads.map((row) =>
        threadKey(row.ref) === threadKey(first!.ref) ? { ...row, group } : row,
      ),
    }));
    assert.deepStrictEqual(s.model.groupDialog?.threads, [second.ref]);
    assert.notStrictEqual(s.model.groupDialog?.saving, true);
    assert.strictEqual(s.model.error, "Offline");
    // The retry joins the group the moved thread is now in, and resends only the other thread.
    s.send(SidebarMessage.SubmittedGroupDialog({})).expectExact(SaveThreadGroups);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [
        SidebarOperation.SetThreadGroup({ thread: second.ref, group, expectedGroup: null }),
      ],
    });
    s.resolve(SaveThreadGroups, saved);
    assert.isNull(s.model.groupDialog);
  });

  it("typing a settled group's name starts a new group, as apps/web (#54720)", () => {
    const group = { id: "g1", name: "Launch" };
    const settledMembers = threads.slice(1, 3).map((row) => ({ ...row, group, settled: true }));
    const s = story({
      ...props,
      threads: [threads[0]!, ...settledMembers, ...threads.slice(3)],
    }).loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    s.send(SidebarMessage.RightClickedThread({ thread: first!.ref, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "group" }))
      .send(SidebarMessage.UpdatedGroupName({ value: "launch" }))
      .send(SidebarMessage.SubmittedGroupDialog({}))
      .expectExact(SaveThreadGroups);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: [
        SidebarOperation.JoinNewThreadGroup({
          threads: [{ thread: first!.ref, expectedGroup: null }],
          name: "launch",
        }),
      ],
    });
    s.resolve(SaveThreadGroups, saved);
  });

  it("a group heading's menu settles, renames and ungroups its threads, as apps/web (#51000, #51169)", () => {
    const group = { id: "g1", name: "Launch" };
    const grouped = threads.slice(0, 2).map((row) => ({ ...row, group }));
    const s = story({ ...props, threads: [...grouped, ...threads.slice(2)] }).loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    const section = "active";
    s.send(SidebarMessage.OpenedGroupMenu({ groupId: "g1", section, x: 10, y: 10 }))
      .send(SidebarMessage.PressedMenuItem({ menuItemId: "settle-group" }))
      // In the order the group lists them.
      .emitted(
        SidebarEvents.RequestedSettleThread({ thread: grouped[1]!.ref }),
        SidebarEvents.RequestedSettleThread({ thread: grouped[0]!.ref }),
      );
    s.send(SidebarMessage.OpenedGroupMenu({ groupId: "g1", section, x: 10, y: 10 })).send(
      SidebarMessage.PressedMenuItem({ menuItemId: "rename-group" }),
    );
    assert.deepStrictEqual(s.model.groupDialog, {
      kind: "rename",
      threads: [],
      group,
      name: "Launch",
    });
    s.send(SidebarMessage.UpdatedGroupName({ value: "Ship" }))
      .send(SidebarMessage.SubmittedGroupDialog({}))
      .expectExact(SaveThreadGroups);
    assert.deepStrictEqual(s.current.pending[0]?.command.args, {
      operations: grouped.map((row) =>
        SidebarOperation.SetThreadGroup({
          thread: row.ref,
          group: { id: "g1", name: "Ship" },
          expectedGroup: group,
        }),
      ),
    });
    s.resolve(SaveThreadGroups, saved);
  });

  it("Edit group keeps a group's icon on rename, and picks or removes it, as apps/web (#51385)", () => {
    const icon = { kind: "lucide", name: "rocket", color: "blue" } as const;
    const group = { id: "g1", name: "Launch", icon };
    const grouped = threads.slice(0, 2).map((row) => ({ ...row, group }));
    const s = story({ ...props, threads: [...grouped, ...threads.slice(2)] }).loaded(
      "configs",
      { environmentId: LOCAL_ENVIRONMENT_ID },
      serverConfig({ settings: { threadGroupsEnabled: true } }),
    );
    const edit = () =>
      s
        .send(SidebarMessage.OpenedGroupMenu({ groupId: "g1", section: "active", x: 10, y: 10 }))
        .send(SidebarMessage.PressedMenuItem({ menuItemId: "rename-group" }));
    const submitted = () => {
      s.send(SidebarMessage.SubmittedGroupDialog({})).expectExact(SaveThreadGroups);
      const operations = s.current.pending[0]?.command.args;
      s.resolve(SaveThreadGroups, saved);
      return operations;
    };
    edit().send(SidebarMessage.UpdatedGroupName({ value: "Ship" }));
    assert.deepStrictEqual(submitted(), {
      operations: grouped.map((row) =>
        SidebarOperation.SetThreadGroup({
          thread: row.ref,
          group: { id: "g1", name: "Ship", icon },
          expectedGroup: group,
        }),
      ),
    });
    const picked = { kind: "emoji", emoji: "🚀" } as const;
    edit().send(SidebarMessage.ChangedGroupIcon({ icon: picked }));
    assert.deepStrictEqual(
      (submitted() as { operations: ReadonlyArray<{ group: unknown }> }).operations[0]?.group,
      { id: "g1", name: "Launch", icon: picked },
    );
    // An icon draft that makes no icon, such as an empty monogram, holds back Save.
    edit()
      .send(SidebarMessage.ChangedGroupIcon({ icon: null }))
      .send(SidebarMessage.SubmittedGroupDialog({}));
    assert.strictEqual(s.current.pending.length, 0);
    assert.isNotNull(s.current.model.groupDialog);
    s.send(SidebarMessage.ClosedGroupDialog());
    edit().send(SidebarMessage.PressedRemoveGroupIcon());
    assert.deepStrictEqual(
      (submitted() as { operations: ReadonlyArray<{ group: unknown }> }).operations[0]?.group,
      { id: "g1", name: "Launch" },
    );
  });

  it("a row listed for a message match opens find on it, as apps/web", () => {
    const results = {
      matches: [
        {
          thread: first!.ref,
          snippet: "Then the Sidebars move",
          source: "user" as const,
          messageId: "msg-7",
        },
      ],
      threads: [],
    };
    const s = story().send(SidebarMessage.UpdatedSearch({ value: "sidebars" }));
    s.loaded("messageSearch", searchArgs(s)[0]!, results)
      .send(
        SidebarMessage.ClickedThread({
          thread: first!.ref,
          meta: false,
          ctrl: false,
          shift: false,
        }),
      )
      .emitted(
        SidebarEvents.SelectedThread({
          thread: first!.ref,
          find: {
            query: "Sidebars",
            entryId: "msg-7",
            near: { before: "Then the ", after: " move" },
          },
        }),
      );
  });

  it("pages older settled threads from every environment, in settled order, as apps/web (#71166)", () => {
    const remote = EnvironmentId.make("remote");
    const far = EnvironmentId.make("far");
    const settledRow = (id: string, environmentId: EnvironmentId, settledAt: string) =>
      sidebarThreadOf({
        ...thread(id, id, settledAt),
        environmentId,
        settled: true,
        settledAt,
      });
    // The primary's shell holds settled rows down to the 20th, the remote's only to the 25th.
    const primaryRow = settledRow("thread-old", LOCAL_ENVIRONMENT_ID, "2026-11-22T00:00:00.000Z");
    const s = story().props((current) => ({
      ...current,
      threads: [...current.threads, primaryRow],
      olderSettledCuts: [
        {
          environmentId: LOCAL_ENVIRONMENT_ID,
          // Its count includes tasks a machine this client lacks delegated, which its pages list.
          cut: { before: "2026-11-20T00:00:00.000Z", count: 3, delegatedFrom: [far] },
        },
        { environmentId: remote, cut: { before: "2026-11-25T00:00:00.000Z", count: 1 } },
      ],
    }));
    const derived = () =>
      ctxOf(s.current.props, s.model, {
        reads: { ...SHELVES, settledExpanded: true, i18n: { locale: "en" }, now: NOW },
        queries: s.queries,
      }).derived;
    // The 22nd waits under the remote's unread page, which may hold the 23rd.
    assert.notInclude(
      derived().visibleThreads.map((ref) => ref.threadId),
      primaryRow.ref.threadId,
    );
    assert.strictEqual(derived().settledCount, 5);

    s.send(SidebarMessage.PressedShowMoreSettled()).expectExact(LoadOlderSettled);
    assert.deepInclude(s.current.pending[0]?.command.args, {
      environmentId: remote,
      settledAt: "2026-11-25T00:00:00.000Z",
    });
    const remoteRow = settledRow("thread-remote", remote, "2026-11-23T00:00:00.000Z");
    // The remote has nothing older: the primary reads below its own cut next.
    s.resolve(
      LoadOlderSettled,
      SidebarMessage.SucceededLoadOlderSettled({
        environmentId: remote,
        generation: 0,
        threads: [remoteRow],
        remaining: 0,
      }),
    ).expectExact(LoadOlderSettled);
    assert.deepInclude(s.current.pending[0]?.command.args, {
      environmentId: LOCAL_ENVIRONMENT_ID,
      settledAt: "2026-11-20T00:00:00.000Z",
      delegatedFrom: [far],
    });
    assert.deepStrictEqual(
      derived()
        .visibleThreads.map((ref) => ref.threadId)
        .slice(-2),
      [remoteRow.ref.threadId, primaryRow.ref.threadId],
    );
    s.resolve(
      LoadOlderSettled,
      SidebarMessage.SucceededLoadOlderSettled({
        environmentId: LOCAL_ENVIRONMENT_ID,
        generation: 0,
        threads: [],
        remaining: 0,
      }),
    );
    assert.strictEqual(s.current.pending.length, 0);
  });

  it("a thread whose message names the searched project goes above the project's threads, as apps/web (#62632)", () => {
    const mention = sidebarThreadOf({
      ...thread("thread-3", "Tune the cache", "2026-11-26T01:00:00.000Z"),
      projectId: ProjectId.make("proj-2"),
    });
    const start = { ...props, threads: [...threads, mention] };
    const s = story(start).send(SidebarMessage.UpdatedSearch({ value: "codething" }));
    s.loaded("messageSearch", searchArgs(s)[0]!, {
      matches: [
        { thread: mention.ref, snippet: "deploy codething today", source: "user", quality: 1 },
      ],
      threads: [],
    });
    const derived = ctxOf(start, s.model, {
      reads: { ...SHELVES, i18n: { locale: "en" }, now: NOW },
      queries: s.queries,
    }).derived;
    // Both of codething-mvp's threads match only by its name; the message says more.
    assert.deepStrictEqual(
      derived.searchResults.map((row) => row.ref),
      [mention.ref, first!.ref, second!.ref],
    );
    assert.strictEqual(derived.leadMatch?.snippet, "deploy codething today");
    assert.deepStrictEqual(derived.messageResults, []);
  });

  it("searches messages from two letters on, and keeps a failed search's error", () => {
    const results = {
      matches: [
        { thread: first!.ref, snippet: "port the sidebar next", source: "user" as const },
        { thread: second!.ref, snippet: "the sidebar port", source: "user" as const },
      ],
      threads: [],
    };
    const derived = (cursor: ReturnType<typeof story>) =>
      ctxOf(props, cursor.model, {
        reads: { ...SHELVES, i18n: { locale: "en" }, now: NOW },
        queries: cursor.queries,
      }).derived;
    // One letter searches titles only: the query is disabled.
    assert.deepStrictEqual(
      searchArgs(story().send(SidebarMessage.UpdatedSearch({ value: "s" }))),
      [],
    );
    const s = story().send(SidebarMessage.UpdatedSearch({ value: "sidebar" }));
    s.loaded("messageSearch", searchArgs(s)[0]!, results);
    assert.deepStrictEqual(
      derived(s).messageResults.map((result) => result.thread.ref),
      [first!.ref],
      "a thread whose title already matched is listed once",
    );
    s.send(SidebarMessage.UpdatedSearch({ value: "sidebar port" }));
    s.loadFailed(
      "messageSearch",
      searchArgs(s)[0]!,
      new SidebarRequestError({ operation: "searchThreadMessages", cause: "offline" }),
    );
    assert.isTrue(messageSearchFailed(s.queries.messageSearch));
  });

  it("searches every machine with projects and shows what answered, as apps/web", () => {
    const remote = EnvironmentId.make("remote");
    const remoteProject: ProjectItem = {
      ...projects[0]!,
      id: ProjectId.make("remote-project"),
      environmentId: remote,
    };
    const remoteThread = {
      ...threads[0]!,
      ref: { environmentId: remote, threadId: ThreadId.make("remote-thread") },
    };
    const s = Story.start(SidebarNoDeps, {
      ...props,
      projects: [...projects, sidebarProjectOf(remoteProject)],
      threads: [...threads, remoteThread],
    })
      .shared(I18n, { locale: "en" })
      .shared(AppClock, NOW)
      .shared(StoredSidebarWidth, 256)
      .shared(StoredSettledShelf, false)
      .shared(StoredSnoozedShelf, false)
      .shared(StoredWorkingShelf, false)
      .shared(StoredCollapsedGroups, [])
      .shared(StoredSearchHistory, searchHistoryFile([]))
      .shared(StoredSearchHistory, searchHistoryFile([]))
      .keepPending("config")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .send(SidebarMessage.UpdatedSearch({ value: "zebra" }));
    const asked = searchArgs(s);
    assert.deepStrictEqual(
      asked.map((args) => args.environmentId).toSorted(),
      [LOCAL_ENVIRONMENT_ID, remote].toSorted(),
    );
    const own = asked.find((args) => args.environmentId === LOCAL_ENVIRONMENT_ID)!;
    const theirs = asked.find((args) => args.environmentId === remote)!;
    s.loaded("messageSearchAcross", theirs, {
      matches: [{ thread: remoteThread.ref, snippet: "a zebra", source: "user" as const }],
      threads: [],
    });
    // The remote machine answered while the other is still searching.
    assert.deepStrictEqual(answered(messageSearchOf(s.queries))?.matches.length, 1);
    s.loadFailed(
      "messageSearchAcross",
      own,
      new SidebarRequestError({ operation: "searchThreadMessages", cause: "offline" }),
    );
    assert.isFalse(messageSearchFailed(messageSearchOf(s.queries)), "one machine still answered");
  });

  it("holds message results in place once the arrow keys move, every machine answered or the settle window passed, as apps/web", () => {
    const remote = EnvironmentId.make("remote");
    const remoteThread = {
      ...threads[1]!,
      ref: { environmentId: remote, threadId: ThreadId.make("remote-thread") },
    };
    const start = () => {
      const s = Story.start(SidebarNoDeps, {
        ...props,
        projects: [
          ...projects,
          sidebarProjectOf({ ...project("remote-project", "infra"), environmentId: remote }),
        ],
        threads: [...threads, remoteThread],
      })
        .shared(I18n, { locale: "en" })
        .shared(AppClock, NOW)
        .shared(StoredSidebarWidth, 256)
        .shared(StoredSettledShelf, false)
        .shared(StoredSnoozedShelf, false)
        .shared(StoredWorkingShelf, false)
        .shared(StoredCollapsedGroups, [])
        .shared(StoredSearchHistory, searchHistoryFile([]))
        .keepPending("config")
        .keepPending("configs")
        .keepPending("finalPullRequests")
        .send(SidebarMessage.UpdatedSearch({ value: "zebra" }))
        // This machine is still answering while the user moves through the results.
        .keepPending("messageSearchAcross");
      const asked = searchArgs(s);
      // The remote answers first, with a match inside a word.
      s.loaded(
        "messageSearchAcross",
        asked.find((args) => args.environmentId === remote)!,
        {
          matches: [
            { thread: remoteThread.ref, snippet: "zebras", source: "user" as const, quality: 0.3 },
          ],
          threads: [],
        },
      );
      return { s, own: asked.find((args) => args.environmentId === LOCAL_ENVIRONMENT_ID)! };
    };
    // This machine's whole-word match is better, and an older settled thread's title matches.
    const older = {
      ...thread("older", "Zebra crossing", "2026-11-01T00:00:00.000Z"),
      settled: true,
    };
    const better = {
      matches: [{ thread: first!.ref, snippet: "a zebra", source: "user" as const, quality: 1 }],
      threads: [older],
    };
    const shown = (s: ReturnType<typeof start>["s"]) =>
      ctxOf(s.current.props, s.model, {
        reads: { ...SHELVES, i18n: { locale: "en" }, now: NOW },
        queries: s.queries,
      }).derived.messageResults.map((result) => result.thread.ref.threadId);

    // Untouched, the late better match ranks first.
    const free = start();
    free.s.loaded("messageSearchAcross", free.own, better);
    assert.deepStrictEqual(shown(free.s), [first!.ref.threadId, remoteThread.ref.threadId]);

    // Once the arrow keys move, the rows already shown keep their places.
    const held = start();
    held.s
      .send(SidebarMessage.PressedSearchKey({ key: "ArrowDown", held: false }))
      .resolve(HtmlCommand.ScrollIntoView, { found: true });
    held.s.loaded("messageSearchAcross", held.own, better);
    assert.deepStrictEqual(shown(held.s), [remoteThread.ref.threadId, first!.ref.threadId]);

    // Every machine answered: the order is held from then on.
    assert.isTrue(free.s.model.messageOrder?.locked);
    // apps/web's settle window: with a machine still answering, the order holds once it passes.
    const settling = start();
    const settleWindow = (s: typeof settling.s) =>
      s.subscriptions.some((key) => key.includes("messageOrderSettle"));
    assert.isTrue(settleWindow(settling.s));
    settling.s.send(SidebarMessage.SettledMessageOrder({ query: "zebra" }));
    assert.isTrue(settling.s.model.messageOrder?.locked);
    assert.isFalse(settleWindow(settling.s));
    settling.s.loaded("messageSearchAcross", settling.own, better);
    assert.deepStrictEqual(shown(settling.s), [remoteThread.ref.threadId, first!.ref.threadId]);

    // The older title match lands above the highlighted row; Enter still opens the highlighted one.
    held.s.send(SidebarMessage.PressedSearchKey({ key: "Enter", held: false })).emitted(
      SidebarEvents.SelectedThread({
        thread: remoteThread.ref,
        find: findForMessageMatch({ snippet: "zebras" }, "zebra"),
      }),
    );
  });

  it.effect(
    "the pointer on the results holds their order while a slower machine answers, as apps/web (#63734)",
    () =>
      Effect.gen(function* () {
        const remote = EnvironmentId.make("remote");
        const remoteThread = {
          ...threads[1]!,
          ref: { environmentId: remote, threadId: ThreadId.make("remote-thread") },
        };
        const s = yield* HtmlScene.make(SidebarNoDeps, {
          ...props,
          projects: [
            ...projects,
            sidebarProjectOf({ ...project("remote-project", "infra"), environmentId: remote }),
          ],
          threads: [...threads, remoteThread],
        });
        // The list's measuring mounts run in the browser; this scene only checks what it renders.
        const nodesOf = (
          node: View.Node<unknown, unknown>,
        ): ReadonlyArray<View.Node<unknown, unknown>> =>
          node._tag === "Element" ? [node, ...node.children.flatMap(nodesOf)] : [node];
        const acknowledgeMounts = () => {
          for (const node of nodesOf(s.view)) {
            if (node._tag !== "Element" || node.mount === undefined) continue;
            const id = node.attrs["id"];
            if (id === undefined) s.expectMount(node.mount);
            else s.expectMount(Locator.attr("id", id), node.mount);
          }
        };
        s.shared(I18n, { locale: "en" })
          .shared(AppClock, NOW)
          .shared(StoredSidebarWidth, 256)
          .shared(StoredSettledShelf, false)
          .shared(StoredSnoozedShelf, false)
          .shared(StoredWorkingShelf, false)
          .shared(StoredCollapsedGroups, [])
          .shared(StoredSearchHistory, searchHistoryFile([]))
          .shared(StoredWrappedOpened, true)
          .keepPending("config")
          .keepPending("configs")
          .keepPending("finalPullRequests");
        acknowledgeMounts();
        s.fire(HtmlLocator.label("Search threads"), "input", { value: "zebra" }).keepPending(
          "messageSearchAcross",
        );
        acknowledgeMounts();
        const asked = searchArgs(s);
        s.loaded(
          "messageSearchAcross",
          asked.find((args) => args.environmentId === remote)!,
          {
            matches: [
              {
                thread: remoteThread.ref,
                snippet: "zebras",
                source: "user" as const,
                quality: 0.3,
              },
            ],
            threads: [],
          },
        );
        acknowledgeMounts();
        // The pointer moves over the only result, which the search already highlighted.
        const highlighted = Locator.attr("aria-selected", "true");
        s.fire(highlighted, "pointermove", {
          button: 0,
          x: 4,
          y: 4,
          shift: false,
          ctrl: false,
          alt: false,
          meta: false,
        });
        s.loaded(
          "messageSearchAcross",
          asked.find((args) => args.environmentId === LOCAL_ENVIRONMENT_ID)!,
          {
            matches: [
              { thread: first!.ref, snippet: "a zebra", source: "user" as const, quality: 1 },
            ],
            threads: [],
          },
        );
        // The better match arrived after the pointer touched the list, so it stays below.
        const shown = s
          .all(HtmlLocator.role("option"))
          .map((option) => (Locator.textOf(option).includes(first!.title) ? "own" : "remote"));
        assert.deepStrictEqual(shown, ["remote", "own"]);
        acknowledgeMounts();
      }),
  );

  it("search skips every machine's No project name and sends machine names, as apps/web", () => {
    const remote = EnvironmentId.make("remote");
    const scratch = {
      ...project("remote-scratch", "Scratch pad"),
      environmentId: remote,
      workspaceRoot: "/srv/scratch",
    };
    const quick = sidebarThreadOf({
      ...thread("quick", "Quick question", "2026-11-26T01:00:00.000Z"),
      environmentId: remote,
      projectId: scratch.id,
    });
    const s = Story.start(SidebarNoDeps, {
      ...props,
      projects: [...projects, sidebarProjectOf(scratch)],
      threads: [...threads, quick],
      olderSettledCuts: [
        { environmentId: remote, cut: { before: "2026-11-20T00:00:00.000Z", count: 1 } },
      ],
    })
      .shared(I18n, { locale: "en" })
      .shared(AppClock, NOW)
      .shared(StoredSidebarWidth, 256)
      .shared(StoredSettledShelf, false)
      .shared(StoredSnoozedShelf, false)
      .shared(StoredWorkingShelf, false)
      .shared(StoredCollapsedGroups, [])
      .shared(StoredSearchHistory, searchHistoryFile([]))
      .keepPending("config")
      .loaded(
        "configs",
        { environmentId: remote },
        serverConfig({ scratchWorkspaceRoot: "/srv/scratch" }),
      )
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .send(
        SidebarMessage.ChangedEnvironmentLabels({
          labels: { [LOCAL_ENVIRONMENT_ID]: "Studio", [remote]: "Build box" },
        }),
      )
      .send(SidebarMessage.UpdatedSearch({ value: "scratch" }))
      .keepPending("messageSearchAcross");
    const derived = () =>
      ctxOf(s.current.props, s.model, {
        reads: { ...SHELVES, i18n: { locale: "en" }, now: NOW },
        queries: s.queries,
      }).derived;
    // The other machine's scratch home is "No project" there too: its name matches nothing.
    assert.notInclude(
      derived().searchResults.map((row) => row.ref.threadId),
      quick.ref.threadId,
    );
    // The machine's name matches, and reaches the server with its older settled search.
    s.send(SidebarMessage.UpdatedSearch({ value: "build box" })).keepPending("messageSearchAcross");
    assert.include(
      derived().searchResults.map((row) => row.ref.threadId),
      quick.ref.threadId,
    );
    assert.deepInclude(
      searchArgs(s).find((args) => args.environmentId === remote),
      { olderSettledBefore: "2026-11-20T00:00:00.000Z", environmentLabel: "Build box" },
    );
  });
});

it("folders, the filter and the manual order live in apps/web's UI state, under its keys", () => {
  // As appShells groups them, each row carries the keys apps/web keeps its choices under.
  const keyed = groupProjects(
    projects,
    [],
    { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    null,
  ).projects.map(sidebarProjectOf);
  const [codething, effect, website] = keyed;
  const groupKey = (row: (typeof keyed)[number]) => row.layoutKeys!.project;
  const physical = (row: (typeof keyed)[number]) => `${row.environmentId}:${row.workspaceRoot}`;
  // As apps/web's uiStateStore saves it.
  const values = new Map([
    [
      "t3code:ui-state:v1",
      JSON.stringify({
        projectExpandedById: { [groupKey(effect!)]: false },
        projectOrder: [physical(website!), physical(codething!)],
        threadLastVisitedAtById: {},
        defaultAdvertisedEndpointKey: null,
        sidebarProjectScopeKeys: [groupKey(codething!)],
        sidebarProjectScopeKey: groupKey(codething!),
        pullRequestMergeMethod: "merge",
      }),
    ],
  ]);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  const s = (() => {
    try {
      return story({ ...props, projects: keyed });
    } finally {
      vi.unstubAllGlobals();
    }
  })();
  assert.deepStrictEqual(s.model.projectOrder, [physical(website!), physical(codething!)]);
  assert.deepStrictEqual(s.model.projectExpandedById, { [groupKey(effect!)]: false });
  // The filter's rows are found once the projects its keys name are listed.
  const key = s.current.subscriptions().find((entry) => entry.includes("projectScope"));
  assert.isDefined(key);
  s.subscription(key!, SidebarMessage.ResolvedProjectScope());
  assert.deepStrictEqual(s.model.projectScope, [codething!.ref]);

  // Opening the folder saves it under every key apps/web reads for it.
  s.send(SidebarMessage.ToggledProjectFolder({ project: effect!.ref }));
  assert.deepStrictEqual(s.current.pending.at(-1)?.command.args, {
    change: { _tag: "SetProjectExpanded", ids: effect!.layoutKeys!.expansion, expanded: true },
  });
  s.resolve(UpdateUiState, Component.noop);
  s.send(SidebarMessage.ToggledProjectInFilter({ project: website!.ref }));
  assert.deepStrictEqual(s.current.pending.at(-1)?.command.args, {
    change: { _tag: "SetProjectScopeKeys", keys: [groupKey(codething!), groupKey(website!)] },
  });
  s.emitted(
    SidebarEvents.ChangedProjectScope({ keys: [groupKey(codething!), groupKey(website!)] }),
  ).resolve(UpdateUiState, Component.noop);
});

it("a project heading drags onto another to move its folder in the manual order, as apps/web (#55365)", () => {
  const keyed = groupProjects(
    projects,
    [],
    { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    null,
  ).projects.map(sidebarProjectOf);
  const [codething, effect, website] = keyed;
  const physical = (row: (typeof keyed)[number]) => `${row.environmentId}:${row.workspaceRoot}`;
  const inProject = (row: (typeof threads)[number], project: (typeof keyed)[number]) => ({
    ...row,
    projectId: project.id,
    groupProject: project.ref,
  });
  const s = story({
    ...props,
    projects: keyed,
    projectFolders: true,
    threads: [inProject(first!, codething!), inProject(second!, website!)],
  });
  s.send(
    SidebarMessage.ChangedClientSettings({
      settings: { ...s.model.settings, projectSortOrder: "manual" },
    }),
  ).send(SidebarMessage.StartedProjectDrag({ project: website!.ref }));
  // Its own folder takes no drop.
  s.send(SidebarMessage.DraggedOverProjectFolder({ project: website!.ref }));
  assert.isNull(s.model.threadMoveOver ?? null);
  s.send(SidebarMessage.DraggedOverProjectFolder({ project: codething!.ref }));
  assert.strictEqual(s.model.threadMoveOver, projectKey(codething!.ref));
  s.send(SidebarMessage.DroppedProjectOnFolder({ project: codething!.ref }));
  const order = [physical(website!), physical(codething!), physical(effect!)];
  assert.deepStrictEqual(s.current.pending.at(-1)?.command.args, {
    change: { _tag: "SetProjectOrder", order },
  });
  s.resolve(UpdateUiState, Component.noop);
  assert.deepStrictEqual(s.model.projectOrder, order);
  assert.isNull(s.model.projectDrag ?? null);
});
