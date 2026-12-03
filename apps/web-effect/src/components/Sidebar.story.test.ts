import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { AsyncResult } from "effect/reactivity";

import { I18n } from "../i18n/I18n.ts";
import { PersistStoredValue } from "../lib/storage.ts";
import type { ProjectItem, ThreadItem } from "../model.ts";
import { SidebarRequestError } from "../services/SidebarApi.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { SidebarEvents, SidebarMessage, SidebarNoDeps } from "./Sidebar.ts";
import { SidebarOperation } from "./sidebar/sidebarSchema.ts";
import { SidebarClock } from "./sidebar/sidebarClock.ts";
import {
  StoredSettledShelf,
  StoredSidebarWidth,
  StoredSnoozedShelf,
  StoredWorkingShelf,
} from "./sidebar/sidebarStored.ts";
import { sidebarProjectOf, sidebarThreadOf } from "./sidebar/sidebarLogic.ts";
import { ThreadRowRef, TreeButtonRef } from "./sidebar/sidebarTree.ts";
import { ctxOf, RunSidebarOperations } from "./sidebar/sidebarUpdate.ts";
import type { SidebarProps } from "./sidebar/sidebarSchema.ts";

const NOW = "2026-11-26T04:00:00.000Z";
const SHELVES = { settledExpanded: false, snoozedExpanded: false, workingExpanded: false };

const project = (id: string, title: string): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId: memoryEnvironmentId,
  title,
  workspaceRoot: `/workspace/${title}`,
  defaultProvider: ProviderInstanceId.make("devReplay"),
  defaultModel: "showcase",
});

const thread = (id: string, title: string, updatedAt: string): ThreadItem => ({
  id: ThreadId.make(id),
  environmentId: memoryEnvironmentId,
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
  primaryEnvironmentId: memoryEnvironmentId,
  activeRouteTag: "EnvironmentThread",
  connectionStatus: "live",
  theme: "dark",
  confirmThreadDelete: true,
};

const story = () =>
  Story.start(SidebarNoDeps, props)
    .shared(I18n, { locale: "en" })
    .shared(SidebarClock, NOW)
    .shared(StoredSidebarWidth, 256)
    .shared(StoredSettledShelf, false)
    .shared(StoredSnoozedShelf, false)
    .shared(StoredWorkingShelf, false)
    .keepPending("config")
    .keepPending("configs");

describe("Sidebar", () => {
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

  // Story.explore can't give a component its shared reads in effect 4.2.0, and the Sidebar reads
  // SidebarClock, so these are the orders it would search, written out.
  it("grows one notice for repeated settles and undoes them together", () => {
    const s = story()
      .send(SidebarMessage.PressedSettleThread({ thread: first!.ref }))
      .emitted(SidebarEvents.RequestedSettleThread({ thread: first!.ref, nextThread: second!.ref }))
      .send(SidebarMessage.PressedSettleThread({ thread: second!.ref }))
      .emitted(SidebarEvents.RequestedSettleThread({ thread: second!.ref, nextThread: undefined }));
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

  it("archives with an undo that unarchives", () => {
    const s = story()
      .send(SidebarMessage.PressedArchiveThread({ thread: first!.ref }))
      .emitted(SidebarEvents.RequestedArchiveThread({ thread: first!.ref }));
    assert.strictEqual(s.model.undo?.action, "Archived");
    s.send(SidebarMessage.PressedUndo()).emitted(
      SidebarEvents.RequestedUnarchiveThread({ thread: first!.ref }),
    );
  });

  it("moves through the project filter with the arrow keys and keeps the row in view", () => {
    const s = story()
      .send(SidebarMessage.ToggledProjectFilter())
      .send(SidebarMessage.UpdatedProjectQuery({ value: "e" }))
      .send(SidebarMessage.PressedProjectQueryKey({ key: "ArrowDown", shift: false }))
      .expectExact(HtmlCommand.ScrollIntoView);
    const active = s.model.projectActive;
    assert.isNotNull(active);
    // Down from the last row wraps to the first.
    s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      .send(SidebarMessage.PressedProjectQueryKey({ key: "ArrowUp", shift: false }))
      .expectExact(HtmlCommand.ScrollIntoView)
      .resolve(HtmlCommand.ScrollIntoView, { found: true })
      .send(SidebarMessage.PressedProjectQueryKey({ key: "ArrowDown", shift: false }))
      .expectExact(HtmlCommand.ScrollIntoView)
      .resolve(HtmlCommand.ScrollIntoView, { found: true });
    assert.strictEqual(s.model.projectActive, active);
    // Enter picks the active row, not the first match.
    s.send(SidebarMessage.PressedProjectQueryKey({ key: "Enter", shift: false }));
    assert.isFalse(s.model.projectFilterOpen);
    assert.strictEqual(s.model.projectScope.length, 1);
  });

  it("moves between rows with the arrow keys", () => {
    // Refs compare by identity, so the focused row is read from the command's ref key.
    const s = story()
      .send(SidebarMessage.PressedTreeKey({ row: threadKey(first!.ref), key: "ArrowDown" }))
      .expectExact(HtmlCommand.Focus);
    assert.nestedPropertyVal(
      s.current.pending[0]?.command.args,
      "ref.key",
      ThreadRowRef.at(threadKey(second!.ref)).key,
    );
    s.resolve(HtmlCommand.Focus, { found: true })
      .send(SidebarMessage.PressedTreeKey({ row: threadKey(first!.ref), key: "End" }))
      .expectExact(HtmlCommand.Focus);
    assert.nestedPropertyVal(
      s.current.pending[0]?.command.args,
      "ref.key",
      TreeButtonRef.at("shelf:settled").key,
    );
    // A top-level row has no parent to go back to.
    s.resolve(HtmlCommand.Focus, { found: true }).send(
      SidebarMessage.PressedTreeKey({ row: threadKey(first!.ref), key: "ArrowLeft" }),
    );
    assert.strictEqual(s.current.pending.length, 0);
  });

  it("widens the project filter when the open thread is outside it", () => {
    const outside = projects[1]!.ref;
    const s = story()
      .send(SidebarMessage.SelectedProjectFilter({ project: outside }))
      .resolve(PersistStoredValue, Component.noop);
    assert.deepStrictEqual(s.model.projectScope, [outside]);
    assert.include(
      s.subscriptions,
      `revealSelectedThread:${JSON.stringify(threadKey(first!.ref))}`,
    );
    s.send(SidebarMessage.ChangedSelectedThread({ thread: first!.ref })).resolve(
      PersistStoredValue,
      Component.noop,
    );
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
      .expectExact(RunSidebarOperations);
    assert.deepStrictEqual(s.model.drafts, []);
    assert.isNull(s.model.menu);
    s.resolve(RunSidebarOperations, Component.noop);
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
    assert.throws(() =>
      story()
        .send(SidebarMessage.UpdatedSearch({ value: "s" }))
        .loaded("messageSearch", results),
    );
    const s = story()
      .send(SidebarMessage.UpdatedSearch({ value: "sidebar" }))
      .loaded("messageSearch", results);
    assert.deepStrictEqual(
      derived(s).messageResults.map((result) => result.thread.ref),
      [first!.ref],
      "a thread whose title already matched is listed once",
    );
    s.send(SidebarMessage.UpdatedSearch({ value: "sidebar port" })).loadFailed(
      "messageSearch",
      new SidebarRequestError({ operation: "searchThreadMessages", cause: "offline" }),
    );
    assert.isTrue(AsyncResult.isFailure(s.queries.messageSearch));
  });
});
