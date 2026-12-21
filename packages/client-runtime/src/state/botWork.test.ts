import {
  botThreadId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type BotPeerWorkSnapshot,
  type BotSyncedCodingAgent,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  BOT_ANSWERS_MARKER,
  BOT_CODING_UNGROUPED_REPO_KEY,
  BOT_DELETED_TODOS_MARKER,
  BOT_SETTLED_AGENT_LIMIT,
  BOT_SETTLED_AGENT_MAX_AGE_MS,
  BOT_TODOS_MARKER,
  BOT_TODO_MAX_REVIEW_GROUP_DEPTH,
  BOT_TODO_SUMMARY_ORDER,
  applyPendingBotTodoCloses,
  applyPendingBotTodoDeletes,
  areAllReviewBotTodosStaged,
  botAgentGroup,
  botQuestionAnswer,
  botQuestionMessageStep,
  botQuestionsByMessage,
  botTaskAgent,
  botThreadAgent,
  botTodoCloseDraftsAtom,
  botTodoCloseSendingAtom,
  botTodoOpenDescendantCount,
  botTodoPendingClosesAtom,
  botTodoPendingDeletesAtom,
  canCloseBotTodo,
  canDeleteBotTodo,
  collectBotTodosToClose,
  collectBotTodosToDelete,
  collectReviewSectionBotTodoIds,
  collectReopenedRemoteTaskIds,
  collectStagedBotTodoCloseIds,
  countBotTodos,
  countBotTodoSummary,
  countClosedBotTodosInTrees,
  countReviewBotTodos,
  countReviewBotTodosInTrees,
  countStagedBotTodosToClose,
  createBotTodoCloser,
  createBotTodoDeleteBatcher,
  formatBotDeletedTodos,
  formatBotQuestionAnswers,
  formatBotTodoCloseMessage,
  groupBotAgentsByRepository,
  isBotAnswersMessage,
  isBotDeletedTodosMessage,
  isBotHookMessage,
  isBotLaunchedThread,
  isBotRemoteDelegatedThread,
  isBotTodoCollapsed,
  isBotTodoCollapsedByDefault,
  isBotTodosMessage,
  openBotTodoCount,
  parseBotDeletedTodosMessage,
  parseBotQuestionGroups,
  parseBotTodoCloseMessage,
  selectOfflineSyncedAgents,
  parseBotTodoRuns,
  parseBotTodoTree,
  partitionBotSettledAgents,
  partitionBotTodoChildren,
  resolveBotTodoRowPresentation,
  resolveClosedTodoGroupRowPresentation,
  reviewBotTodoCount,
  reviewBotTodoIds,
  reviewGroupItemCount,
  stagedBotTodoCloseDisplayIds,
  toggleBotTodoCloseDraft,
  toggleCollapsedBotCodingRepo,
  totalBotTodoCount,
  visibleBotTodoRows,
  type BotCodingRepoProject,
  type BotTodoRow,
  type BotQueuedRunCandidate,
  type BotQuestion,
  type BotTodo,
  withBotAnswersSent,
  withoutBotAnswersSent,
} from "./botWork.ts";
import { threadKey } from "./entities.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import type { AtomCommandResult } from "./runtime.ts";
import { deriveThreadSubagentsOverview } from "./threadSubagents.ts";
import { deriveThreadQueueWorkflowState } from "./threadWorkflows.ts";

const todo = (
  id: string,
  status: string,
  parentId: string | null = null,
  extra: {
    readonly title?: string;
    readonly text?: string;
    readonly closedAt?: string | null;
    readonly statusAt?: string | null;
    readonly autoClosed?: boolean | null;
    readonly autoCloseReason?: string | null;
    readonly reviewGroup?: boolean | null;
  } = {},
) => ({ id, parentId, text: `text of ${id}`, status, dueAt: null, ...extra });

const ids = (trees: ReadonlyArray<BotTodo>) => trees.map((tree) => tree.id);

describe("parseBotTodoTree", () => {
  it("nests to-dos at any depth and keeps a family with work left out of the closed trees", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("a", "doing"),
        todo("a-done", "done", "a"),
        todo("a-wait", "waiting", "a"),
        todo("a-wait-1", "open", "a-wait"),
        todo("a-wait-1-1", "doing", "a-wait-1"),
        todo("b", "done"),
        todo("b-left", "open", "b"),
        todo("c", "done"),
        todo("c-dropped", "cancelled", "c"),
        todo("d", "cancelled"),
      ]),
    );
    expect(ids(tree?.open ?? [])).toEqual(["a", "b"]);
    expect(ids(tree?.closed ?? [])).toEqual(["d", "c"]);
    const rowShape = (row: BotTodoRow) =>
      row.kind === "todo"
        ? [row.todo.id, row.depth]
        : [`closed:${row.parent.id}:${row.count}:${row.expanded ? "open" : "folded"}`, row.depth];
    expect(visibleBotTodoRows(tree?.open ?? [], new Set(["a-wait-1"])).map(rowShape)).toEqual([
      ["a", 0],
      ["a-wait", 1],
      ["a-wait-1", 2],
      ["closed:a:1:folded", 1],
      ["b", 0],
      ["b-left", 1],
    ]);
    expect(
      visibleBotTodoRows(tree?.open ?? [], new Set(["a-wait-1"]), new Set(["a"])).map(rowShape),
    ).toEqual([
      ["a", 0],
      ["a-wait", 1],
      ["a-wait-1", 2],
      ["closed:a:1:open", 1],
      ["a-done", 1],
      ["b", 0],
      ["b-left", 1],
    ]);
    expect(visibleBotTodoRows(tree?.closed ?? [], new Set()).map(rowShape)).toEqual([
      ["d", 0],
      ["c", 0],
      ["c-dropped", 1],
    ]);
    expect(countBotTodos(tree?.open[0]?.children ?? [])).toEqual({
      open: 1,
      doing: 1,
      waiting: 1,
      review: 0,
      done: 1,
      cancelled: 0,
      unknown: 0,
    });
  });

  it("folds finished subtrees under an open parent, counts nested closed descendants, and avoids double-folding closed trees", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("bundle", "open"),
        todo("done-parent", "done", "bundle"),
        todo("done-grand", "done", "done-parent"),
        todo("done-leaf", "done", "bundle"),
        todo("mixed", "done", "bundle"),
        todo("mixed-open", "open", "mixed"),
        todo("mixed-done", "done", "mixed"),
        todo("all-done-children", "open"),
        todo("only-done-1", "done", "all-done-children"),
        todo("only-done-2", "done", "all-done-children"),
      ]),
    );
    const [bundle, allDoneChildren] = tree?.open ?? [];
    expect(bundle).toBeDefined();
    expect(allDoneChildren).toBeDefined();
    expect(partitionBotTodoChildren(bundle!)).toMatchObject({
      active: [{ id: "mixed" }],
      closed: [{ id: "done-parent" }, { id: "done-leaf" }],
      closedCount: 3,
    });
    expect(partitionBotTodoChildren(allDoneChildren!)).toMatchObject({
      active: [],
      closed: [{ id: "only-done-1" }, { id: "only-done-2" }],
      closedCount: 2,
    });
    const rowShape = (row: BotTodoRow) =>
      row.kind === "todo"
        ? [row.todo.id, row.depth]
        : [`closed:${row.parent.id}:${row.count}:${row.expanded ? "open" : "folded"}`, row.depth];
    expect(
      visibleBotTodoRows(tree?.open ?? [], new Set(), new Set(["bundle"])).map(rowShape),
    ).toEqual([
      ["bundle", 0],
      ["mixed", 1],
      ["mixed-open", 2],
      ["closed:mixed:1:folded", 2],
      ["closed:bundle:3:open", 1],
      ["done-parent", 1],
      ["done-grand", 2],
      ["done-leaf", 1],
      ["all-done-children", 0],
      ["closed:all-done-children:2:folded", 1],
    ]);
  });

  it("shows a to-do whose parent left as a root, and a cycle or a self parent once", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("orphan", "open", "removed"),
        todo("x", "doing", "y"),
        todo("y", "open", "x"),
        todo("self", "open", "self"),
      ]),
    );
    expect(ids(tree?.open ?? [])).toEqual(["orphan", "x", "self"]);
    expect(ids(tree?.open[1]?.children ?? [])).toEqual(["y"]);
    expect(tree?.open[2]?.children).toEqual([]);
  });

  it("titles a to-do with its title over its text, or with its text when it has no title", () => {
    const heading = (extra: Parameters<typeof todo>[3]) => {
      const first = parseBotTodoTree(JSON.stringify([todo("a", "open", null, extra)]))?.open[0];
      return { title: first?.title, content: first?.content };
    };
    expect(heading({ title: "Ship it", text: "The whole plan" })).toEqual({
      title: "Ship it",
      content: "The whole plan",
    });
    expect(heading({ title: "Same", text: "Same" })).toEqual({ title: "Same", content: null });
    expect(heading({ text: "First\nsecond" })).toEqual({ title: "First\nsecond", content: null });
  });

  it("reads closedAt on closed to-dos, falls back to statusAt, and leaves legacy or open items empty", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("open-with-times", "open", null, {
          closedAt: "2026-12-21T03:00:00.000Z",
          statusAt: "2026-12-21T02:00:00.000Z",
        }),
        todo("review-with-times", "review", null, {
          closedAt: "2026-12-21T03:30:00.000Z",
          statusAt: "2026-12-21T03:15:00.000Z",
        }),
        todo("done-explicit", "done", null, {
          closedAt: "2026-12-21T04:15:00.000Z",
          statusAt: "2026-12-20T09:00:00.000Z",
        }),
        todo("cancelled-status-at", "cancelled", null, {
          statusAt: "2026-12-20T09:30:00.000Z",
        }),
        todo("done-legacy", "done"),
        todo("done-null", "done", null, { closedAt: null, statusAt: null }),
        todo("done-invalid", "done", null, { closedAt: "not-a-date", statusAt: "" }),
      ]),
    );
    expect(tree?.open.map((item) => [item.id, item.closedAt])).toEqual([["open-with-times", null]]);
    expect(tree?.review.map((item) => [item.id, item.closedAt])).toEqual([
      ["review-with-times", null],
    ]);
    expect(tree?.closed.map((item) => [item.id, item.closedAt])).toEqual([
      ["done-invalid", null],
      ["done-null", null],
      ["done-legacy", null],
      ["cancelled-status-at", "2026-12-20T09:30:00.000Z"],
      ["done-explicit", "2026-12-21T04:15:00.000Z"],
    ]);
  });

  it("reports unreadable JSON structure as null and keeps unknown status strings in open without breaking", () => {
    expect(parseBotTodoTree("")).toBeNull();
    expect(parseBotTodoTree('{"items":[]}')).toBeNull();
    expect(parseBotTodoTree(JSON.stringify([{ id: "todo-a", status: 123 }]))).toBeNull();
    expect(parseBotTodoTree("[]")).toEqual({ open: [], review: [], closed: [] });

    const withUnknown = parseBotTodoTree(
      JSON.stringify([
        todo("todo-a", "blocked", null, { title: "Blocked item" }),
        todo("todo-b", "review", null, { title: "Check me" }),
        todo("todo-c", "done", null, { title: "Finished" }),
      ]),
    );
    expect(withUnknown).not.toBeNull();
    expect(ids(withUnknown!.open)).toEqual(["todo-a"]);
    expect(withUnknown!.open[0]?.status).toBe("blocked");
    expect(ids(withUnknown!.review)).toEqual(["todo-b"]);
    expect(ids(withUnknown!.closed)).toEqual(["todo-c"]);
    const counts = countBotTodos([
      ...withUnknown!.open,
      ...withUnknown!.review,
      ...withUnknown!.closed,
    ]);
    expect(counts).toEqual({
      open: 0,
      doing: 0,
      waiting: 0,
      review: 1,
      done: 1,
      cancelled: 0,
      unknown: 1,
    });
    expect(openBotTodoCount(counts)).toBe(1);
    expect(reviewBotTodoCount(counts)).toBe(1);
    expect(totalBotTodoCount(counts)).toBe(3);
  });

  it("places review to-dos in the review section, detaches review subtrees with parent title, and orders summary statuses", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("open-root", "doing", null, { title: "Release prep" }),
        todo("open-child", "open", "open-root", { title: "Run smoke test" }),
        todo("detached-review", "review", "open-root", { title: "Update docs" }),
        todo("detached-review-done", "done", "detached-review", { title: "Draft outline" }),
        todo("review-root", "review", null, { title: "Review PR" }),
        todo("review-child", "review", "review-root", { title: "Check mobile" }),
        todo("review-done-child", "done", "review-root", { title: "Run lint" }),
        todo("done-parent", "done", null, { title: "Cleanup" }),
        todo("done-parent-review", "review", "done-parent", { title: "Confirm delete" }),
        todo("closed-root", "done", null, { title: "Old task" }),
      ]),
    )!;

    expect(ids(tree.open)).toEqual(["open-root"]);
    expect(ids(tree.open[0]!.children)).toEqual(["open-child"]);
    expect(ids(tree.review)).toEqual(["detached-review", "review-root", "done-parent-review"]);
    expect(tree.review[0]?.detachedParentTitle).toBe("Release prep");
    expect(ids(tree.review[0]?.children ?? [])).toEqual(["detached-review-done"]);
    expect(tree.review[1]?.detachedParentTitle).toBeUndefined();
    expect(ids(tree.review[1]?.children ?? [])).toEqual(["review-child", "review-done-child"]);
    expect(tree.review[2]?.detachedParentTitle).toBe("Cleanup");
    expect(ids(tree.closed)).toEqual(["closed-root", "done-parent"]);
    expect(countReviewBotTodos(tree)).toBe(4);
    expect(collectReviewSectionBotTodoIds(tree)).toEqual([
      "detached-review",
      "review-root",
      "review-child",
      "done-parent-review",
    ]);
    expect(collectBotTodosToClose(tree.review[1]!)).toEqual(["review-root", "review-child"]);
    expect(canCloseBotTodo(tree.review[1]!)).toBe(true);
    expect(canCloseBotTodo(tree.open[0]!)).toBe(false);
    expect(BOT_TODO_SUMMARY_ORDER).toEqual([
      "waiting",
      "doing",
      "open",
      "review",
      "done",
      "cancelled",
    ]);
  });

  it("parses autoClosed and autoCloseReason only on closed to-dos and keeps legacy defaults", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("open-auto", "open", null, {
          autoClosed: true,
          autoCloseReason: "ignored on open",
        }),
        todo("review-auto", "review", null, {
          autoClosed: true,
          autoCloseReason: "ignored on review",
        }),
        todo("done-auto-with-reason", "done", null, {
          autoClosed: true,
          autoCloseReason: "  대화에서 확인 완료  ",
        }),
        todo("done-auto-blank-reason", "done", null, {
          autoClosed: true,
          autoCloseReason: "   ",
        }),
        todo("cancelled-auto", "cancelled", null, {
          autoClosed: true,
          autoCloseReason: "중복 요청 정리",
        }),
        todo("done-manual-with-reason", "done", null, {
          autoClosed: false,
          autoCloseReason: "ignored when autoClosed is false",
        }),
        todo("done-null-fields", "done", null, {
          autoClosed: null,
          autoCloseReason: null,
        }),
        todo("done-legacy", "done"),
      ]),
    )!;

    expect(tree.open[0]).toMatchObject({ autoClosed: false, autoCloseReason: null });
    expect(tree.review[0]).toMatchObject({ autoClosed: false, autoCloseReason: null });
    expect(tree.closed.map((item) => [item.id, item.autoClosed, item.autoCloseReason])).toEqual([
      ["done-legacy", false, null],
      ["done-null-fields", false, null],
      ["done-manual-with-reason", false, null],
      ["cancelled-auto", true, "중복 요청 정리"],
      ["done-auto-blank-reason", true, null],
      ["done-auto-with-reason", true, "대화에서 확인 완료"],
    ]);
  });

  it("collapses reviewGroup parents by default, avoids double-counting, and closes the whole group from the parent id", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("rg-1", "review", null, {
          text: "PR 머지 및 포크 빌드 배포 완료",
          reviewGroup: true,
        }),
        todo("rg-1-a", "review", "rg-1", { title: "PR #135 머지" }),
        todo("rg-1-b", "review", "rg-1", { title: "PR #136 머지" }),
        todo("rg-1-c", "review", "rg-1", { title: "포크 빌드 게시" }),
        todo("standalone-review", "review", null, { title: "문서 검토" }),
        todo("normal-review-parent", "review", null, { title: "일반 확인 부모" }),
        todo("normal-review-child", "review", "normal-review-parent", { title: "일반 확인 자식" }),
        todo("empty-rg", "review", null, { text: "빈 묶음", reviewGroup: true }),
        todo("closed-rg", "done", null, {
          text: "어제 묶음",
          reviewGroup: true,
          autoClosed: true,
          autoCloseReason: "대화에서 일괄 확인",
        }),
        todo("closed-rg-1", "done", "closed-rg", { title: "항목 1" }),
        todo("closed-rg-2", "done", "closed-rg", { title: "항목 2" }),
      ]),
    )!;

    const group = tree.review[0]!;
    const normalParent = tree.review[2]!;
    const emptyGroup = tree.review[3]!;
    const closedGroup = tree.closed[0]!;

    expect(group.reviewGroup).toBe(true);
    expect(group.title).toBe("PR 머지 및 포크 빌드 배포 완료");
    expect(group.content).toBeNull();
    expect(normalParent.reviewGroup).toBe(false);

    // reviewGroup with children starts collapsed by default; normal parents stay expanded by default.
    expect(isBotTodoCollapsedByDefault(group)).toBe(true);
    expect(isBotTodoCollapsedByDefault(normalParent)).toBe(false);
    expect(isBotTodoCollapsedByDefault(emptyGroup)).toBe(false);
    expect(isBotTodoCollapsedByDefault(closedGroup)).toBe(true);

    expect(isBotTodoCollapsed(group, new Set())).toBe(true);
    expect(isBotTodoCollapsed(group, new Set(), new Set(["rg-1"]))).toBe(false);
    expect(isBotTodoCollapsed(normalParent, new Set())).toBe(false);
    expect(isBotTodoCollapsed(normalParent, new Set(["normal-review-parent"]))).toBe(true);

    const rowIds = (rows: ReadonlyArray<BotTodoRow>) =>
      rows.map((row) =>
        row.kind === "todo" ? `${row.todo.id}@${row.depth}` : `closed:${row.parent.id}`,
      );

    // Collapsed by default: rg-1 children hidden, normal-review-parent child visible.
    expect(rowIds(visibleBotTodoRows(tree.review, new Set()))).toEqual([
      "rg-1@0",
      "standalone-review@0",
      "normal-review-parent@0",
      "normal-review-child@1",
      "empty-rg@0",
    ]);
    // Expanded: rg-1 children appear indented underneath.
    expect(
      rowIds(visibleBotTodoRows(tree.review, new Set(), new Set(), new Set(["rg-1"]))),
    ).toEqual([
      "rg-1@0",
      "rg-1-a@1",
      "rg-1-b@1",
      "rg-1-c@1",
      "standalone-review@0",
      "normal-review-parent@0",
      "normal-review-child@1",
      "empty-rg@0",
    ]);
    // Closed reviewGroup also starts collapsed by default.
    expect(rowIds(visibleBotTodoRows(tree.closed, new Set()))).toEqual(["closed-rg@0"]);
    expect(
      rowIds(visibleBotTodoRows(tree.closed, new Set(), new Set(), new Set(["closed-rg"]))),
    ).toEqual(["closed-rg@0", "closed-rg-1@1", "closed-rg-2@1"]);

    // Counts do not double-count synthetic reviewGroup headers over their children.
    expect(reviewGroupItemCount(group)).toBe(3);
    expect(countReviewBotTodosInTrees(tree.review)).toBe(7); // 3 (rg-1) + 1 (standalone) + 2 (normal parent+child) + 1 (empty-rg)
    expect(countReviewBotTodos(tree)).toBe(7);
    expect(countClosedBotTodosInTrees(tree.closed)).toBe(2); // 2 children of closed-rg

    // Closing a reviewGroup sends only the parent id; normal review parent still sends parent + child.
    expect(collectBotTodosToClose(group)).toEqual(["rg-1"]);
    expect(collectBotTodosToClose(normalParent)).toEqual([
      "normal-review-parent",
      "normal-review-child",
    ]);
    expect(collectReviewSectionBotTodoIds(tree)).toEqual([
      "rg-1",
      "standalone-review",
      "normal-review-parent",
      "normal-review-child",
      "empty-rg",
    ]);

    // Optimistically closing a reviewGroup by its parent id cascades done to all its review children
    // so the entire group moves to Closed to-dos as one unit instead of detaching children.
    const afterGroupClose = applyPendingBotTodoCloses(tree, new Set(["rg-1"]));
    expect(ids(afterGroupClose.review)).toEqual([
      "standalone-review",
      "normal-review-parent",
      "empty-rg",
    ]);
    expect(afterGroupClose.closed[0]?.id).toBe("rg-1");
    expect(afterGroupClose.closed[0]?.status).toBe("done");
    expect(afterGroupClose.closed[0]?.children.map((child) => [child.id, child.status])).toEqual([
      ["rg-1-a", "done"],
      ["rg-1-b", "done"],
      ["rg-1-c", "done"],
    ]);
    expect(countReviewBotTodos(afterGroupClose)).toBe(4);
    expect(countClosedBotTodosInTrees(afterGroupClose.closed)).toBe(5);

    // Closing a single child inside an expanded reviewGroup keeps the group in Waiting for review
    // and decrements the group's review item count.
    const afterOneChildClose = applyPendingBotTodoCloses(tree, new Set(["rg-1-a"]));
    expect(ids(afterOneChildClose.review)).toEqual([
      "rg-1",
      "standalone-review",
      "normal-review-parent",
      "empty-rg",
    ]);
    expect(reviewGroupItemCount(afterOneChildClose.review[0]!)).toBe(2);
    expect(countReviewBotTodos(afterOneChildClose)).toBe(6);
  });

  it("supports up to 3 levels of nested reviewGroups, clamps deeper groups safely, and bubbles auto-close", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("rg-l1", "review", null, { title: "1단계 묶음", reviewGroup: true }),
        todo("rg-l2-a", "review", "rg-l1", { title: "2단계 묶음 A", reviewGroup: true }),
        todo("rg-l3-a", "review", "rg-l2-a", { title: "3단계 묶음 A", reviewGroup: true }),
        todo("item-3a-1", "review", "rg-l3-a", { title: "세부 항목 1" }),
        todo("item-3a-2", "review", "rg-l3-a", { title: "세부 항목 2" }),
        todo("item-2a-direct", "review", "rg-l2-a", { title: "2단계 직접 항목" }),
        todo("rg-l2-b", "review", "rg-l1", { title: "2단계 묶음 B", reviewGroup: true }),
        todo("item-2b-1", "review", "rg-l2-b", { title: "항목 B1" }),
        todo("rg-l2-done", "done", "rg-l1", { title: "완료된 2단계 묶음", reviewGroup: true }),
        todo("item-done-1", "done", "rg-l2-done", { title: "완료 1" }),
        todo("item-done-2", "done", "rg-l2-done", { title: "완료 2" }),
        // Deeper than 3 levels: preserved safely without breaking counts, closing, or layout bounds.
        todo("rg-over-1", "review", null, { title: "깊은 1단계", reviewGroup: true }),
        todo("rg-over-2", "review", "rg-over-1", { title: "깊은 2단계", reviewGroup: true }),
        todo("rg-over-3", "review", "rg-over-2", { title: "깊은 3단계", reviewGroup: true }),
        todo("rg-over-4", "review", "rg-over-3", { title: "깊은 4단계", reviewGroup: true }),
        todo("item-over-4", "review", "rg-over-4", { title: "4단계 아래 항목" }),
        todo("rg-over-5", "review", "rg-over-4", { title: "깊은 5단계", reviewGroup: true }),
        todo("item-over-5", "review", "rg-over-5", { title: "5단계 아래 항목" }),
      ]),
    )!;

    expect(BOT_TODO_MAX_REVIEW_GROUP_DEPTH).toBe(3);
    const l1 = tree.review[0]!;
    const l2a = l1.children[0]!;
    const l3a = l2a.children[0]!;
    const l2b = l1.children[1]!;
    const over1 = tree.review[1]!;

    // Nested reviewGroup headers are never double-counted in item counts, section totals, folded
    // completed counts, collapsed summaries, or delete confirmation counts.
    expect(reviewGroupItemCount(l1)).toBe(4);
    expect(reviewGroupItemCount(l2a)).toBe(3);
    expect(reviewGroupItemCount(l3a)).toBe(2);
    expect(reviewGroupItemCount(l2b)).toBe(1);
    expect(reviewGroupItemCount(over1)).toBe(2);
    expect(countReviewBotTodosInTrees(tree.review)).toBe(6);
    expect(partitionBotTodoChildren(l1).closedCount).toBe(2);
    expect(countBotTodoSummary(l1.children)).toEqual({
      open: 0,
      doing: 0,
      waiting: 0,
      review: 4,
      done: 2,
      cancelled: 0,
      unknown: 0,
    });
    expect(botTodoOpenDescendantCount(l1)).toBe(4);
    expect(collectBotTodosToDelete(l1).map((item) => item.id)).toEqual([
      "rg-l1",
      "rg-l2-a",
      "rg-l3-a",
      "item-3a-1",
      "item-3a-2",
      "item-2a-direct",
      "rg-l2-b",
      "item-2b-1",
    ]);

    // Levels 1-3 start collapsed by default; groups past level 3 stay expanded by default and clamp
    // visual indentation at level 3 with a parent breadcrumb.
    const rowShape = (row: BotTodoRow) => {
      if (row.kind === "closed-group") {
        const presentation = resolveClosedTodoGroupRowPresentation({
          parent: row.parent,
          depth: row.depth,
          insideReviewGroup: row.insideReviewGroup,
          maxIndentLevels: 5,
        });
        return `closed:${row.parent.id}:${row.count}@indent=${presentation.indentLevel}`;
      }
      const presentation = resolveBotTodoRowPresentation({
        todo: row.todo,
        depth: row.depth,
        parent: row.parent,
        reviewGroupDepth: row.reviewGroupDepth,
        insideReviewGroup: row.insideReviewGroup,
        maxIndentLevels: 5,
      });
      return [
        row.todo.id,
        `indent=${presentation.indentLevel}`,
        `tier=${presentation.reviewGroupLevel ?? "-"}`,
        presentation.depthClamped ? `under=${presentation.parentLabel}` : "clamped=no",
      ].join("|");
    };

    expect(visibleBotTodoRows([l1], new Set()).map(rowShape)).toEqual([
      "rg-l1|indent=0|tier=1|clamped=no",
    ]);
    expect(
      visibleBotTodoRows([l1], new Set(), new Set(), new Set(["rg-l1", "rg-l2-a", "rg-l3-a"])).map(
        rowShape,
      ),
    ).toEqual([
      "rg-l1|indent=0|tier=1|clamped=no",
      "rg-l2-a|indent=1|tier=2|clamped=no",
      "rg-l3-a|indent=2|tier=3|clamped=no",
      "item-3a-1|indent=3|tier=-|clamped=no",
      "item-3a-2|indent=3|tier=-|clamped=no",
      "item-2a-direct|indent=2|tier=-|clamped=no",
      "rg-l2-b|indent=1|tier=2|clamped=no",
      "closed:rg-l1:2@indent=1",
    ]);

    // Opening levels 1-3 of the 5-level tree immediately reveals overflow groups 4 and 5 clamped at
    // indent 3, with parent breadcrumbs on rows past the indent cap.
    expect(
      visibleBotTodoRows(
        [over1],
        new Set(),
        new Set(),
        new Set(["rg-over-1", "rg-over-2", "rg-over-3"]),
      ).map(rowShape),
    ).toEqual([
      "rg-over-1|indent=0|tier=1|clamped=no",
      "rg-over-2|indent=1|tier=2|clamped=no",
      "rg-over-3|indent=2|tier=3|clamped=no",
      "rg-over-4|indent=3|tier=3|clamped=no",
      "item-over-4|indent=3|tier=-|under=깊은 4단계",
      "rg-over-5|indent=3|tier=3|under=깊은 4단계",
      "item-over-5|indent=3|tier=-|under=깊은 5단계",
    ]);
    // Overflow groups remain manually collapsible via the normal collapsed set.
    expect(
      visibleBotTodoRows(
        [over1],
        new Set(["rg-over-4"]),
        new Set(),
        new Set(["rg-over-1", "rg-over-2", "rg-over-3"]),
      ).map(rowShape),
    ).toEqual([
      "rg-over-1|indent=0|tier=1|clamped=no",
      "rg-over-2|indent=1|tier=2|clamped=no",
      "rg-over-3|indent=2|tier=3|clamped=no",
      "rg-over-4|indent=3|tier=3|clamped=no",
    ]);

    // Closing a level-2 subgroup cascades down to level 3 and leaf items without closing level 1.
    const afterSubgroupClose = applyPendingBotTodoCloses(tree, new Set(["rg-l2-a"]));
    const l1AfterSubgroup = afterSubgroupClose.review[0]!;
    expect(reviewGroupItemCount(l1AfterSubgroup)).toBe(1);
    expect(partitionBotTodoChildren(l1AfterSubgroup).closedCount).toBe(5);

    // Closing both items inside level-3 group bubbles done up to rg-l3-a so it folds cleanly.
    const afterL3ItemsClose = applyPendingBotTodoCloses(tree, new Set(["item-3a-1", "item-3a-2"]));
    const l2aAfterL3Close = afterL3ItemsClose.review[0]!.children[0]!;
    expect(l2aAfterL3Close.children[0]?.status).toBe("done");
    expect(partitionBotTodoChildren(l2aAfterL3Close).closedCount).toBe(2);
    expect(reviewGroupItemCount(l2aAfterL3Close)).toBe(1);

    // Closing every remaining review item under rg-l1 bubbles done all the way up to rg-l1.
    const afterAllL1LeavesClose = applyPendingBotTodoCloses(
      tree,
      new Set(["item-3a-1", "item-3a-2", "item-2a-direct", "item-2b-1"]),
    );
    expect(ids(afterAllL1LeavesClose.review)).toEqual(["rg-over-1"]);
    expect(afterAllL1LeavesClose.closed[0]?.id).toBe("rg-l1");
    expect(afterAllL1LeavesClose.closed[0]?.status).toBe("done");
    expect(countClosedBotTodosInTrees(afterAllL1LeavesClose.closed)).toBe(6);

    // Deleting every item under rg-l3-a bubbles cancelled up to rg-l3-a and detaches it to closed.
    const afterL3Delete = applyPendingBotTodoDeletes(tree, new Set(["item-3a-1", "item-3a-2"]));
    expect(afterL3Delete.closed[0]?.id).toBe("rg-l3-a");
    expect(afterL3Delete.closed[0]?.status).toBe("cancelled");
    expect(reviewGroupItemCount(afterL3Delete.review[0]!)).toBe(2);
  });
});

describe("parseBotTodoRuns", () => {
  it("reads a launched thread and a delegated task, and skips entries it cannot read", () => {
    expect(
      parseBotTodoRuns(
        JSON.stringify({
          key: "todo-a",
          runs: [
            { request: "todo-a", kind: "thread", id: "thread-1", child: "thread-1" },
            { request: "todo-a--2", kind: "task", id: "task-2", child: "thread-2" },
            { request: "todo-a--3", kind: "task", id: "task-3" },
            { request: "todo-a--4", kind: "task" },
            null,
          ],
        }),
      ),
    ).toEqual([
      { id: "thread-1", threadId: "thread-1" },
      { id: "task-2", threadId: "thread-2" },
      { id: "task-3", threadId: null },
    ]);
  });

  it("gives no runs for a missing or changed file", () => {
    expect(parseBotTodoRuns("")).toEqual([]);
    expect(parseBotTodoRuns("[]")).toEqual([]);
    expect(parseBotTodoRuns('{"runs":"none"}')).toEqual([]);
  });
});

describe("botAgentGroup", () => {
  it("puts a request or a failure before work, and an idle thread by its pull request", () => {
    const group = (
      status: Parameters<typeof botAgentGroup>[0]["status"],
      openPullRequest = false,
      settled = false,
    ) => botAgentGroup({ status, openPullRequest, settled });
    expect(group("approval", true)).toBe("needsYou");
    expect(group("failed")).toBe("needsYou");
    expect(group("working", true)).toBe("running");
    expect(group("ready", true)).toBe("mergeWaiting");
    expect(group("ready")).toBe("finished");
    expect(group("ready", false, true)).toBe("settled");
    expect(group("ready", true, true)).toBe("settled");
    expect(group("failed", false, true)).toBe("settled");
    expect(group("offline", false, true)).toBe("settled");
    expect(group("working", false, true)).toBe("running");
    expect(group("approval", false, true)).toBe("needsYou");
  });
});

describe("botThreadAgent", () => {
  const rateLimited =
    "API Error: Request rejected (429) · This request would exceed the rate limit.";
  // A launched thread whose first run failed and that the bot resumed with a message. The main
  // pane behind the bot pane records a visit as soon as the resumed run ends.
  const resumedThread = (
    status: "failed" | "completed",
    lastError: string | null,
    settled = false,
  ) => {
    const endedAt = DateTime.makeUnsafe("2026-12-19T09:48:24.658Z");
    return presentThreadShell(EnvironmentId.make("environment-bot"), {
      ...v2ThreadShell,
      createdBy: "agent",
      creationSource: "mcp",
      latestRunId: RunId.make("run:thread:launched:ordinal:2"),
      status,
      latestRunRequestedAt: DateTime.makeUnsafe("2026-12-19T09:48:11.518Z"),
      latestRunStartedAt: DateTime.makeUnsafe("2026-12-19T09:48:11.678Z"),
      latestRunCompletedAt: endedAt,
      lastError,
      lastErrorClass: lastError === null ? null : "provider_error",
      settledOverride: settled ? "settled" : null,
      settledAt: settled ? endedAt : null,
      updatedAt: DateTime.add(endedAt, { milliseconds: 11 }),
      lastVisitedAt: DateTime.add(endedAt, { milliseconds: 11 }),
    });
  };

  it("keeps a resumed run that failed again failed, even once the thread was shown", () => {
    expect(botThreadAgent(resumedThread("failed", rateLimited))).toEqual({
      status: "failed",
      group: "needsYou",
      failure: rateLimited,
    });
  });

  it("finishes a resumed run that succeeded, without the earlier failure's reason", () => {
    expect(botThreadAgent(resumedThread("completed", rateLimited))).toEqual({
      status: "ready",
      group: "finished",
      failure: null,
    });
  });

  it("separates settled threads from unsettled finished and failed threads", () => {
    expect(botThreadAgent(resumedThread("completed", null, true))).toEqual({
      status: "ready",
      group: "settled",
      failure: null,
    });
    expect(botThreadAgent(resumedThread("failed", rateLimited, true))).toEqual({
      status: "failed",
      group: "settled",
      failure: null,
    });
  });
});

describe("botTaskAgent", () => {
  it("groups delegated tasks by request, activity, and settlement", () => {
    const settledAt = "2026-12-19T09:48:24.658Z";
    expect(
      botTaskAgent({
        active: true,
        asksUser: true,
        settledOverride: "settled",
        settledAt,
      }),
    ).toEqual({ group: "needsYou", settledAt: null });
    expect(
      botTaskAgent({
        active: true,
        asksUser: false,
        settledOverride: "settled",
        settledAt,
      }),
    ).toEqual({ group: "running", settledAt: null });
    expect(
      botTaskAgent({
        active: false,
        asksUser: false,
        settledOverride: "settled",
        settledAt,
      }),
    ).toEqual({ group: "settled", settledAt });
    expect(
      botTaskAgent({
        active: false,
        asksUser: false,
        settledOverride: null,
        settledAt: null,
      }),
    ).toEqual({ group: "finished", settledAt: null });
  });
});

describe("collectReopenedRemoteTaskIds", () => {
  const remoteEnv = EnvironmentId.make("environment-remote");
  const botId = botThreadId(EnvironmentId.make("environment-bot"));
  const ts = (iso: string) => DateTime.makeUnsafe(iso);

  const remoteTask = (input: {
    readonly id: string;
    readonly remoteThreadId: string;
    readonly completedAt: string | null;
    readonly updatedAt: string;
  }): OrchestrationV2Subagent => ({
    id: NodeId.make(input.id),
    threadId: botId,
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("node-1"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: null,
    remoteChild: {
      environmentId: remoteEnv,
      threadId: ThreadId.make(input.remoteThreadId),
      label: "remote-box",
    },
    nativeTaskRef: null,
    prompt: "Delegate work",
    title: "Remote worker",
    model: "gpt-5.4",
    status: input.completedAt === null ? "running" : "completed",
    result: null,
    startedAt: ts("2026-12-19T09:00:00.000Z"),
    completedAt: input.completedAt === null ? null : ts(input.completedAt),
    updatedAt: ts(input.updatedAt),
  });

  const remoteShell = (input: {
    readonly threadId: string;
    readonly working: boolean;
    readonly connected?: boolean;
    readonly settled?: boolean;
  }) => ({
    ...presentThreadShell(remoteEnv, {
      ...v2ThreadShell,
      id: ThreadId.make(input.threadId),
      activeRunId: input.working ? RunId.make("run-live") : null,
      latestRunId: RunId.make(input.working ? "run-live" : "run-done"),
      status: input.working ? "running" : "completed",
      latestRunRequestedAt: ts("2026-12-19T10:00:00.000Z"),
      latestRunStartedAt: ts("2026-12-19T10:00:01.000Z"),
      latestRunCompletedAt: input.working ? null : ts("2026-12-19T10:05:00.000Z"),
      settledOverride: input.settled ? "settled" : null,
      settledAt: input.settled ? ts("2026-12-19T09:30:00.000Z") : null,
      updatedAt: ts("2026-12-19T10:00:05.000Z"),
    }),
    connectionPhase: (input.connected === false ? "offline" : "connected") as
      | "connected"
      | "offline",
  });

  it("reopens only the newest completed task on a connected working remote child and moves it back to running", () => {
    const olderReopened = remoteTask({
      id: "task-reopened-1",
      remoteThreadId: "remote-working",
      completedAt: "2026-12-19T09:10:00.000Z",
      updatedAt: "2026-12-19T09:10:00.000Z",
    });
    const newestReopened = remoteTask({
      id: "task-reopened-2",
      remoteThreadId: "remote-working",
      completedAt: "2026-12-19T09:20:00.000Z",
      updatedAt: "2026-12-19T09:20:00.000Z",
    });
    const olderWithLiveChild = remoteTask({
      id: "task-live-1",
      remoteThreadId: "remote-already-live",
      completedAt: "2026-12-19T09:10:00.000Z",
      updatedAt: "2026-12-19T09:10:00.000Z",
    });
    const liveTask = remoteTask({
      id: "task-live-2",
      remoteThreadId: "remote-already-live",
      completedAt: null,
      updatedAt: "2026-12-19T09:25:00.000Z",
    });
    const offlineTask = remoteTask({
      id: "task-offline",
      remoteThreadId: "remote-offline",
      completedAt: "2026-12-19T09:20:00.000Z",
      updatedAt: "2026-12-19T09:20:00.000Z",
    });
    const idleTask = remoteTask({
      id: "task-idle",
      remoteThreadId: "remote-idle",
      completedAt: "2026-12-19T09:20:00.000Z",
      updatedAt: "2026-12-19T09:20:00.000Z",
    });

    const workingSettledShell = remoteShell({
      threadId: "remote-working",
      working: true,
      settled: true,
    });
    const shellsByThreadId = new Map([
      ["remote-working", workingSettledShell],
      ["remote-already-live", remoteShell({ threadId: "remote-already-live", working: true })],
      [
        "remote-offline",
        remoteShell({ threadId: "remote-offline", working: true, connected: false }),
      ],
      ["remote-idle", remoteShell({ threadId: "remote-idle", working: false })],
    ]);

    const tasks = [
      olderReopened,
      newestReopened,
      olderWithLiveChild,
      liveTask,
      offlineTask,
      idleTask,
    ];
    const reopenedIds = collectReopenedRemoteTaskIds(tasks, (child) =>
      child.environmentId === remoteEnv ? shellsByThreadId.get(child.threadId) : undefined,
    );
    expect([...reopenedIds]).toEqual([NodeId.make("task-reopened-2")]);

    const classify = (reopenedRemoteTaskIds?: ReadonlySet<NodeId>) => {
      const overview = deriveThreadSubagentsOverview({
        currentThreadId: botId,
        projection: { runs: [], subagents: [olderReopened, newestReopened] },
        shells: [],
        ...(reopenedRemoteTaskIds === undefined ? {} : { reopenedRemoteTaskIds }),
      });
      const row = overview.rows[0]!;
      return {
        active: row.active,
        group: botTaskAgent({
          active: row.active,
          asksUser: false,
          settledOverride: workingSettledShell.source.settledOverride,
          settledAt: workingSettledShell.settledAt,
        }).group,
      };
    };

    expect(classify()).toEqual({ active: false, group: "settled" });
    expect(classify(reopenedIds)).toEqual({ active: true, group: "running" });
  });
});

describe("partitionBotSettledAgents", () => {
  const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
  const dayMs = 24 * 60 * 60 * 1000;
  const item = (key: string, settledAt: number | null, at = settledAt ?? 0) => ({
    key,
    at,
    settledAt,
  });

  it("shows at most 20 items within 7 days, newest settled first, and folds the rest", () => {
    const recent = Array.from({ length: 25 }, (_, index) =>
      item(`recent-${String(index).padStart(2, "0")}`, nowMs - index * 60_000),
    );
    const old = [
      item("old-1", nowMs - BOT_SETTLED_AGENT_MAX_AGE_MS - 1),
      item("old-2", nowMs - 10 * dayMs),
      item("missing-settled-at", null, nowMs - 1_000),
    ];
    // Shuffle order to verify sorting by settledAt descending.
    const partition = partitionBotSettledAgents([...old, ...recent.toReversed()], { nowMs });

    expect(BOT_SETTLED_AGENT_LIMIT).toBe(20);
    expect(BOT_SETTLED_AGENT_MAX_AGE_MS).toBe(7 * dayMs);
    expect(partition.visible).toHaveLength(20);
    expect(partition.hidden).toHaveLength(8);
    expect(partition.all).toHaveLength(28);
    expect(partition.visible[0]?.key).toBe("recent-00");
    expect(partition.visible[19]?.key).toBe("recent-19");
    expect(partition.hidden.map((entry) => entry.key)).toEqual([
      "recent-20",
      "recent-21",
      "recent-22",
      "recent-23",
      "recent-24",
      "old-1",
      "old-2",
      "missing-settled-at",
    ]);
    expect(partition.all).toEqual([...partition.visible, ...partition.hidden]);
  });

  it("enforces the 7-day boundary inclusively and hides items older than 7 days even under 20", () => {
    const exactBoundary = item("boundary-7d", nowMs - BOT_SETTLED_AGENT_MAX_AGE_MS);
    const oneMsPast = item("past-7d", nowMs - BOT_SETTLED_AGENT_MAX_AGE_MS - 1);
    const futureSkew = item("skew", nowMs + 5_000);
    const oldFinishedRecentSettle = item("settled-today", nowMs - 60_000, nowMs - 30 * dayMs);

    const partition = partitionBotSettledAgents(
      [oneMsPast, exactBoundary, oldFinishedRecentSettle, futureSkew],
      { nowMs },
    );

    expect(partition.visible.map((entry) => entry.key)).toEqual([
      "skew",
      "settled-today",
      "boundary-7d",
    ]);
    expect(partition.hidden.map((entry) => entry.key)).toEqual(["past-7d"]);
  });

  it("returns no hidden items when all settled agents satisfy both criteria, and keeps old-only items folded", () => {
    const underBoth = partitionBotSettledAgents(
      [item("a", nowMs - dayMs), item("b", nowMs - 2 * dayMs)],
      { nowMs },
    );
    expect(underBoth.visible.map((entry) => entry.key)).toEqual(["a", "b"]);
    expect(underBoth.hidden).toEqual([]);

    const oldOnly = partitionBotSettledAgents(
      [item("old-a", nowMs - 8 * dayMs), item("old-b", nowMs - 9 * dayMs)],
      { nowMs },
    );
    expect(oldOnly.visible).toEqual([]);
    expect(oldOnly.hidden.map((entry) => entry.key)).toEqual(["old-a", "old-b"]);
    expect(oldOnly.all.map((entry) => entry.key)).toEqual(["old-a", "old-b"]);
  });
});

const question = (id: number, status: BotQuestion["status"], resolvedAt: string | null = null) => ({
  id,
  text: `question ${id}`,
  options: ["morning", "night"],
  recommended: "night",
  reason: null,
  status,
  answer: status === "answered" ? "morning" : null,
  askedAt: `2026-12-19T0${id}:00:00Z`,
  resolvedAt,
  closeReason: null,
});

describe("parseBotQuestionGroups", () => {
  it("keeps pending questions in the bot's order and lists the last closed first", () => {
    const groups = parseBotQuestionGroups(
      JSON.stringify({
        version: 1,
        questions: [
          question(1, "answered", "2026-12-19T05:00:00Z"),
          question(3, "pending"),
          question(2, "cancelled", "2026-12-19T06:00:00Z"),
          question(4, "pending"),
        ],
      }),
    );
    expect(groups?.pending.map((item) => item.id)).toEqual([3, 4]);
    expect(groups?.closed.map((item) => item.id)).toEqual([2, 1]);
  });

  it("reports a list it does not know as unreadable", () => {
    expect(parseBotQuestionGroups(JSON.stringify({ version: 2, questions: [] }))).toBeNull();
    expect(parseBotQuestionGroups(JSON.stringify([question(1, "pending")]))).toBeNull();
  });
});

describe("botQuestionAnswer", () => {
  const pending = question(1, "pending");

  it("sends the recommended option until the owner picks another or writes their own", () => {
    expect(botQuestionAnswer(pending, undefined)).toBe("night");
    expect(botQuestionAnswer(pending, { choice: "morning" })).toBe("morning");
    expect(botQuestionAnswer(pending, { choice: "morning", custom: "  at noon " })).toBe("at noon");
    expect(botQuestionAnswer(pending, { custom: "   " })).toBe("night");
  });

  it("leaves out a skipped or already sent question, and one with no usable option", () => {
    expect(botQuestionAnswer(pending, { skipped: true })).toBeNull();
    expect(botQuestionAnswer(pending, { sent: "night" })).toBeNull();
    expect(botQuestionAnswer({ ...pending, recommended: null }, undefined)).toBeNull();
    expect(botQuestionAnswer({ ...pending, recommended: "noon" }, undefined)).toBeNull();
  });
});

describe("formatBotQuestionAnswers", () => {
  it("starts with the marker the bot's hook looks for and ends with every answer as JSON", () => {
    const lines = formatBotQuestionAnswers([
      { question: { ...question(1, "pending"), text: "When\nto ship?" }, answer: "night" },
      { question: question(2, "pending"), answer: "my own\nanswer" },
    ]).split("\n");
    expect(lines[0]).toBe(BOT_ANSWERS_MARKER);
    expect(lines.slice(1, -1)).toEqual(["- When to ship? → night", "- question 2 → my own answer"]);
    expect(JSON.parse(lines.at(-1) ?? "")).toEqual({
      answers: [
        { id: 1, answer: "night" },
        { id: 2, answer: "my own\nanswer" },
      ],
    });
  });
});

describe("withBotAnswersSent", () => {
  it("locks a sent batch and gives each question its picks back when unlocked", () => {
    const first = question(1, "pending");
    const second = question(2, "pending");
    const drafts = new Map([
      ["1", { choice: "morning" }],
      ["2", { custom: "at noon" }],
    ]);
    const locked = withBotAnswersSent(drafts, [{ question: first, answer: "morning" }]);
    expect(botQuestionAnswer(first, locked.get("1"))).toBeNull();
    expect(botQuestionAnswer(second, locked.get("2"))).toBe("at noon");
    const unlocked = withoutBotAnswersSent(locked, ["1"]);
    expect(unlocked.get("1")).toEqual({ choice: "morning" });
  });

  it("recognizes only a message that starts with the marker line", () => {
    const text = formatBotQuestionAnswers([{ question: question(1, "pending"), answer: "night" }]);
    expect(isBotAnswersMessage(text)).toBe(true);
    expect(isBotAnswersMessage(`please read ${text}`)).toBe(false);
    expect(isBotAnswersMessage(undefined)).toBe(false);
  });
});

describe("botQuestionMessageStep", () => {
  const time = (minute: number) =>
    DateTime.makeUnsafe(`2026-12-19T10:${String(minute).padStart(2, "0")}:00.000Z`);
  const row = (id: string, runId: string, minute: number, fields: Record<string, unknown>) => ({
    item: {
      id,
      runId,
      ordinal: minute,
      status: "completed",
      providerTurnId: `turn-${runId}`,
      nativeItemRef: null,
      startedAt: time(minute),
      updatedAt: time(minute),
      ...fields,
    } as unknown as OrchestrationV2TurnItem,
  });
  const prompt = (id: string, runId: string, minute: number) =>
    row(id, runId, minute, { type: "user_message", messageId: `message-${id}`, text: "Go on." });
  const sent = (id: string, runId: string, minute: number, text: string, final = false) =>
    row(id, runId, minute, {
      type: "dynamic_tool",
      toolName: "mcp__t3-code__send_message",
      nativeItemRef: { driver: "claudeAgent", nativeId: `toolu_${id}`, strength: "strong" },
      output: { sentMessage: text, emotion: { label: "thinking" }, final },
    });
  const reply = (id: string, runId: string, minute: number, text: string) =>
    row(id, runId, minute, { type: "assistant_message", messageId: `message-${id}`, text });
  const question = (
    askedMinute: number,
    fields: { readonly messageToolUseId?: string; readonly resolvedMinute?: number } = {},
  ): BotQuestion => ({
    id: 1,
    text: "Which one?",
    options: ["A", "B"],
    recommended: null,
    reason: null,
    status: fields.resolvedMinute === undefined ? "pending" : "answered",
    answer: null,
    askedAt: DateTime.formatIso(time(askedMinute)),
    resolvedAt:
      fields.resolvedMinute === undefined ? null : DateTime.formatIso(time(fields.resolvedMinute)),
    closeReason: null,
    ...(fields.messageToolUseId === undefined ? {} : { messageToolUseId: fields.messageToolUseId }),
  });
  const loaded = { hasMoreHistory: false };
  const rows = [
    prompt("start-1", "run-1", 0),
    sent("early", "run-1", 9, "Earlier update."),
    prompt("start-2", "run-2", 10),
    sent("update", "run-2", 11, "Here is the choice."),
    sent("final", "run-2", 14, "Answer in the Questions tab.", true),
    reply("final-copy", "run-2", 14, "Answer in the Questions tab."),
  ];

  it("finds the named message, as the settled reply that replaced a final one", () => {
    const step = (toolUseId: string) =>
      botQuestionMessageStep({
        question: question(12, { messageToolUseId: toolUseId }),
        rows,
        history: loaded,
      });
    expect(step("toolu_update")).toMatchObject({ _tag: "found", item: { id: "update" } });
    expect(step("toolu_final")).toMatchObject({ _tag: "found", item: { id: "final-copy" } });
  });

  it("without a name, takes the first message the bot's hook lets ask, else the last one before", () => {
    const step = (minute: number, list = rows, resolvedMinute?: number) =>
      botQuestionMessageStep({
        question: question(minute, resolvedMinute === undefined ? {} : { resolvedMinute }),
        rows: list,
        history: loaded,
      });
    // The bot sends the message that asks right after it adds the question, in this run or the next.
    expect(step(10)).toMatchObject({ _tag: "found", item: { id: "update" } });
    expect(step(13)).toMatchObject({ _tag: "found", item: { id: "final-copy" } });
    expect(step(8)).toMatchObject({ _tag: "found", item: { id: "early" } });
    // Nothing asked it after, so the bot asked before recording it.
    expect(step(15)).toMatchObject({ _tag: "found", item: { id: "final-copy" } });
    // Later than the window, a message asks only by citing the number, while the question waits.
    const cited = [...rows, sent("late", "run-3", 30, "질문 #1에 답해 주세요. PR #1도 봤습니다.")];
    expect(step(20, cited)).toMatchObject({ _tag: "found", item: { id: "late" } });
    expect(step(20, cited, 25)).toMatchObject({ _tag: "found", item: { id: "final-copy" } });
    const otherNumber = [...rows, sent("late", "run-3", 30, "질문 12와 PR #1을 봐 주세요.")];
    expect(step(20, otherNumber)).toMatchObject({ _tag: "found", item: { id: "final-copy" } });
  });

  it("falls back to the ask's time when the named message is not loaded", () => {
    expect(
      botQuestionMessageStep({
        question: question(10, { messageToolUseId: "toolu_gone" }),
        rows,
        history: loaded,
      }),
    ).toMatchObject({ _tag: "found", item: { id: "update" } });
  });

  it("loads older history until the ask is loaded, and a gap before calling it missing", () => {
    expect(
      botQuestionMessageStep({
        question: question(5),
        rows: rows.slice(1),
        history: { hasMoreHistory: true },
      }),
    ).toEqual({ _tag: "load" });
    const silent = [prompt("start-1", "run-1", 0), prompt("start-3", "run-3", 20)];
    expect(
      botQuestionMessageStep({
        question: question(21),
        rows: silent,
        history: {
          hasMoreHistory: false,
          gaps: [{ seamItemId: "seam", ordinal: 9, afterOrdinal: 0 }],
        },
      }),
    ).toEqual({ _tag: "load", gapSeamItemId: "seam" });
    expect(
      botQuestionMessageStep({ question: question(21), rows: silent, history: loaded }),
    ).toEqual({ _tag: "missing" });
  });

  it("first loads a gap that opens right after the last row before the ask", () => {
    const step = (
      minute: number,
      list: typeof rows,
      gap: { seamItemId: string; ordinal: number; afterOrdinal: number },
    ) =>
      botQuestionMessageStep({
        question: question(minute),
        rows: list,
        history: { hasMoreHistory: false, gaps: [gap] },
      });
    // The message that asked may lie in the gap.
    expect(
      step(15, [...rows.slice(0, 2), prompt("start-3", "run-3", 20)], {
        seamItemId: "start-3",
        ordinal: 20,
        afterOrdinal: 9,
      }),
    ).toEqual({ _tag: "load", gapSeamItemId: "start-3" });
    // Rows stand between the ask and the gap, so the gap holds nothing sent after the ask.
    expect(
      step(9, [...rows.slice(0, 4), prompt("start-5", "run-5", 50)], {
        seamItemId: "start-5",
        ordinal: 50,
        afterOrdinal: 11,
      }),
    ).toMatchObject({ _tag: "found", item: { id: "early" } });
  });

  it("groups questions under their messages and leaves out one whose message is not loaded", () => {
    const byMessage = botQuestionsByMessage({
      questions: [
        { ...question(10), id: 1 },
        { ...question(10), id: 2 },
        { ...question(13), id: 3 },
        { ...question(5), id: 4 },
      ],
      rows: rows.slice(1),
      history: { hasMoreHistory: true },
    });
    expect([...byMessage].map(([itemId, shown]) => [itemId, shown.map(({ id }) => id)])).toEqual([
      ["update", [1, 2]],
      ["final-copy", [3]],
    ]);
  });
});

describe("bot to-do deletion", () => {
  it("collects open descendants without overwriting already-done children and detaches cancelled subtrees", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("todo-parent", "doing", null, { title: "Ship v2" }),
        todo("todo-done", "done", "todo-parent", { title: "Already finished" }),
        todo("todo-open", "open", "todo-parent", { title: "Write tests" }),
        todo("todo-grand", "waiting", "todo-open", { title: "Check CI" }),
        todo("todo-already-cancelled", "cancelled", "todo-parent", { title: "Dropped" }),
        todo("todo-leaf", "open", null, { title: "Buy milk" }),
        todo("todo-closed-root", "done", null, { title: "Old work" }),
      ]),
    )!;

    // A cancelled child under an open parent is detached to Closed to-dos while done children stay.
    expect(ids(tree.open)).toEqual(["todo-parent", "todo-leaf"]);
    expect(ids(tree.open[0]!.children)).toEqual(["todo-done", "todo-open"]);
    expect(ids(tree.closed)).toEqual(["todo-closed-root", "todo-already-cancelled"]);

    const parent = tree.open[0]!;
    const leaf = tree.open[1]!;
    const closedRoot = tree.closed[0]!;
    expect(canDeleteBotTodo(parent)).toBe(true);
    expect(canDeleteBotTodo(leaf)).toBe(true);
    expect(canDeleteBotTodo(closedRoot)).toBe(false);
    expect(botTodoOpenDescendantCount(parent)).toBe(2);
    expect(botTodoOpenDescendantCount(leaf)).toBe(0);
    expect(collectBotTodosToDelete(parent)).toEqual([
      { id: "todo-parent", title: "Ship v2", parentId: null },
      { id: "todo-open", title: "Write tests", parentId: "todo-parent" },
      { id: "todo-grand", title: "Check CI", parentId: "todo-open" },
    ]);

    // Optimistically deleting a child detaches it out of Open to-dos immediately.
    const afterChild = applyPendingBotTodoDeletes(tree, new Set(["todo-open", "todo-grand"]));
    expect(ids(afterChild.open)).toEqual(["todo-parent", "todo-leaf"]);
    expect(ids(afterChild.open[0]!.children)).toEqual(["todo-done"]);
    expect(ids(afterChild.closed)).toEqual([
      "todo-open",
      "todo-closed-root",
      "todo-already-cancelled",
    ]);

    // Deleting the parent moves the whole parent tree (with its done child intact) to Closed to-dos.
    const afterParent = applyPendingBotTodoDeletes(
      tree,
      new Set(["todo-parent", "todo-open", "todo-grand"]),
    );
    expect(ids(afterParent.open)).toEqual(["todo-leaf"]);
    expect(afterParent.closed[0]?.id).toBe("todo-parent");
    expect(afterParent.closed[0]?.children.map((child) => [child.id, child.status])).toEqual([
      ["todo-done", "done"],
      ["todo-open", "cancelled"],
    ]);
  });

  it("formats and parses deleted to-do notifications with non-user framing and child ids", () => {
    const text = formatBotDeletedTodos([
      { id: "todo-parent", title: "Ship\nv2", parentId: null },
      { id: "todo-child", title: "Write tests", parentId: "todo-parent" },
      { id: "todo-child", title: "Duplicate ignored", parentId: "todo-parent" },
    ]);
    const lines = text.split("\n");
    expect(lines[0]).toBe(BOT_DELETED_TODOS_MARKER);
    expect(lines[1]).toContain("not typed by the user");
    expect(lines.slice(2, -1)).toEqual([
      "- todo-parent (Ship v2)",
      "- todo-child (Write tests) (sub-to-do of todo-parent)",
    ]);
    expect(isBotDeletedTodosMessage(text)).toBe(true);
    expect(isBotHookMessage(text)).toBe(true);
    expect(isBotDeletedTodosMessage(`quoted\n${text}`)).toBe(false);
    expect(parseBotDeletedTodosMessage(text)).toEqual([
      { id: "todo-parent", title: "Ship v2", parentId: null },
      { id: "todo-child", title: "Write tests", parentId: "todo-parent" },
    ]);
    expect(parseBotDeletedTodosMessage(`${BOT_DELETED_TODOS_MARKER}\nnot json`)).toBeNull();
  });

  it("batches rapid deletes, merges into a queued notification, falls back on edit race, and rolls back on failure", async () => {
    vi.useFakeTimers();
    try {
      const environmentId = EnvironmentId.make("environment-bot-delete");
      const botRef = { environmentId, threadId: botThreadId(environmentId) };
      const shell = presentThreadShell(environmentId, {
        ...v2ThreadShell,
        id: botRef.threadId,
      });
      const registry = AtomRegistry.make();
      let queuedRuns: ReadonlyArray<BotQueuedRunCandidate> = [];
      let nextMsg = 0;
      const startTurn = vi.fn<
        (args: {
          readonly environmentId: EnvironmentId;
          readonly input: {
            readonly text?: string;
            readonly message: { readonly text: string };
            readonly dispatchMode?: string;
          };
        }) => Promise<AtomCommandResult<unknown, unknown>>
      >(async () => AsyncResult.success({ sequence: 1 }));
      const editQueuedRun = vi.fn<
        (args: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly runId: RunId; readonly text: string };
        }) => Promise<AtomCommandResult<unknown, unknown>>
      >(async () => AsyncResult.success({ sequence: 2 }));

      const batcher = createBotTodoDeleteBatcher({
        registry,
        readShell: () => shell,
        readQueuedRuns: () => queuedRuns,
        startTurn: startTurn as never,
        editQueuedRun: editQueuedRun as never,
        newMessageId: () => MessageId.make(`msg-${++nextMsg}`),
        delayMs: 1000,
      });

      // Two rapid deletes within the window flush as one queued turn.
      batcher.enqueue({
        botRef,
        items: [{ id: "todo-a", title: "First", parentId: null }],
      });
      vi.advanceTimersByTime(500);
      batcher.enqueue({
        botRef,
        items: [{ id: "todo-b", title: "Second", parentId: null }],
      });
      expect(registry.get(botTodoPendingDeletesAtom(environmentId))).toEqual(
        new Set(["todo-a", "todo-b"]),
      );
      expect(startTurn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      expect(startTurn).toHaveBeenCalledTimes(1);
      const firstInput = startTurn.mock.calls[0]![0].input;
      expect(firstInput.dispatchMode).toBe("queue");
      expect(parseBotDeletedTodosMessage(firstInput.message.text)).toEqual([
        { id: "todo-a", title: "First", parentId: null },
        { id: "todo-b", title: "Second", parentId: null },
      ]);

      // While that run is still queued, another delete merges into it in place via editQueuedRun.
      queuedRuns = [
        {
          run: { id: RunId.make("run-queued-1"), status: "queued" },
          message: { text: firstInput.message.text },
        },
      ];
      batcher.enqueue({
        botRef,
        items: [{ id: "todo-c", title: "Third", parentId: null }],
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(editQueuedRun).toHaveBeenCalledTimes(1);
      expect(startTurn).toHaveBeenCalledTimes(1);
      expect(parseBotDeletedTodosMessage(editQueuedRun.mock.calls[0]![0].input.text)).toEqual([
        { id: "todo-a", title: "First", parentId: null },
        { id: "todo-b", title: "Second", parentId: null },
        { id: "todo-c", title: "Third", parentId: null },
      ]);

      // If editQueuedRun fails (e.g. the queued run already started), send only the new item.
      editQueuedRun.mockResolvedValueOnce(
        AsyncResult.failure(Cause.fail(new Error("Run is no longer queued"))),
      );
      batcher.enqueue({
        botRef,
        items: [{ id: "todo-d", title: "Fourth", parentId: null }],
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(startTurn).toHaveBeenCalledTimes(2);
      expect(parseBotDeletedTodosMessage(startTurn.mock.calls[1]![0].input.message.text)).toEqual([
        { id: "todo-d", title: "Fourth", parentId: null },
      ]);

      // If startTurn fails, roll back only the failed batch's pending ids and notify caller.
      queuedRuns = [];
      startTurn.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))));
      const onFailure = vi.fn();
      batcher.enqueue({
        botRef,
        items: [{ id: "todo-e", title: "Fifth", parentId: null }],
        onFailure,
      });
      expect(registry.get(botTodoPendingDeletesAtom(environmentId)).has("todo-e")).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(registry.get(botTodoPendingDeletesAtom(environmentId)).has("todo-e")).toBe(false);
      expect(registry.get(botTodoPendingDeletesAtom(environmentId)).has("todo-a")).toBe(true);
      expect(onFailure).toHaveBeenCalledTimes(1);

      // An item deleted while a flush is already in flight is buffered and sent once the flight settles.
      let resolveFlight!: (value: AtomCommandResult<unknown, unknown>) => void;
      startTurn.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFlight = resolve;
          }),
      );
      batcher.enqueue({
        botRef,
        items: [{ id: "todo-f", title: "Sixth", parentId: null }],
      });
      const firstFlush = batcher.flushNow(environmentId);
      batcher.enqueue({
        botRef,
        items: [{ id: "todo-g", title: "Seventh", parentId: null }],
      });
      resolveFlight(AsyncResult.success({ sequence: 3 }));
      await firstFlush;
      expect(startTurn).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1000);
      expect(startTurn).toHaveBeenCalledTimes(5);
      expect(parseBotDeletedTodosMessage(startTurn.mock.calls[4]![0].input.message.text)).toEqual([
        { id: "todo-g", title: "Seventh", parentId: null },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("bot review to-do closing", () => {
  it("formats and parses [t3-todos v1] close messages and marks them as bot hook messages", () => {
    const single = formatBotTodoCloseMessage(["todo-1"]);
    expect(single).toBe(`${BOT_TODOS_MARKER}\nclose todo-1`);
    expect(isBotTodosMessage(single)).toBe(true);
    expect(isBotHookMessage(single)).toBe(true);
    expect(parseBotTodoCloseMessage(single)).toEqual(["todo-1"]);

    const multi = formatBotTodoCloseMessage(["todo-1", "todo-2", "todo-1"]);
    expect(multi).toBe(`${BOT_TODOS_MARKER}\nclose todo-1\nclose todo-2`);
    expect(parseBotTodoCloseMessage(multi)).toEqual(["todo-1", "todo-2"]);

    expect(isBotTodosMessage(`quoted\n${single}`)).toBe(false);
    expect(isBotTodosMessage(undefined)).toBe(false);
    expect(parseBotTodoCloseMessage(BOT_TODOS_MARKER)).toBeNull();
    expect(parseBotTodoCloseMessage(`${BOT_TODOS_MARKER}\nreopen todo-1`)).toBeNull();
    expect(parseBotTodoCloseMessage(`${BOT_TODOS_MARKER}\nclose   `)).toBeNull();

    // Queued [t3-todos v1] runs start their own turn so the prompt hook always sees them even
    // while the bot is answering another turn.
    const queueState = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      turnItems: [],
      runs: [{ id: "close-todos", status: "queued", userMessageId: "m-close", ordinal: 1 }],
      messages: [{ id: "m-close", text: multi }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(queueState.queuedRuns[0]?.startsOwnTurn).toBe(true);
  });

  it("optimistically moves pending-closed review items to closed and supports deleting review items", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("open-1", "doing"),
        todo("rev-1", "review"),
        todo("rev-2", "review"),
        todo("rev-2-sub", "review", "rev-2"),
        todo("done-1", "done"),
      ]),
    )!;

    const afterSingle = applyPendingBotTodoCloses(tree, new Set(["rev-1"]));
    expect(ids(afterSingle.review)).toEqual(["rev-2"]);
    expect(ids(afterSingle.closed)).toEqual(["rev-1", "done-1"]);
    expect(afterSingle.closed[0]?.status).toBe("done");

    const afterChildOnly = applyPendingBotTodoCloses(tree, new Set(["rev-2-sub"]));
    expect(ids(afterChildOnly.review)).toEqual(["rev-1", "rev-2"]);
    expect(afterChildOnly.review[1]?.children[0]?.status).toBe("done");

    const afterAll = applyPendingBotTodoCloses(tree, new Set(collectReviewSectionBotTodoIds(tree)));
    expect(afterAll.review).toEqual([]);
    expect(ids(afterAll.closed)).toEqual(["rev-2", "rev-1", "done-1"]);

    const afterDelete = applyPendingBotTodoDeletes(tree, new Set(["rev-1"]));
    expect(ids(afterDelete.review)).toEqual(["rev-2"]);
    expect(afterDelete.closed[0]?.id).toBe("rev-1");
    expect(afterDelete.closed[0]?.status).toBe("cancelled");
  });

  it("closes optimistically via queued turns, merges while queued, rolls back on failure, and prunes settled ids", async () => {
    const environmentId = EnvironmentId.make("environment-bot-close");
    const botRef = { environmentId, threadId: botThreadId(environmentId) };
    const shell = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: botRef.threadId,
    });
    const registry = AtomRegistry.make();
    let queuedRuns: ReadonlyArray<BotQueuedRunCandidate> = [];
    let nextMsg = 0;

    const startTurn = vi.fn<
      (args: {
        readonly environmentId: EnvironmentId;
        readonly input: {
          readonly message: { readonly text: string };
          readonly dispatchMode?: string;
        };
      }) => Promise<AtomCommandResult<unknown, unknown>>
    >(async () => AsyncResult.success({ sequence: 1 }));
    const editQueuedRun = vi.fn<
      (args: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly runId: RunId; readonly text: string };
      }) => Promise<AtomCommandResult<unknown, unknown>>
    >(async () => AsyncResult.success({ sequence: 2 }));

    const closer = createBotTodoCloser({
      registry,
      readShell: () => shell,
      readQueuedRuns: () => queuedRuns,
      startTurn: startTurn as never,
      editQueuedRun: editQueuedRun as never,
      newMessageId: () => MessageId.make(`close-msg-${++nextMsg}`),
    });

    // Single close updates pending atom immediately and sends a queued [t3-todos v1] turn.
    let resolveFirst!: (value: AtomCommandResult<unknown, unknown>) => void;
    startTurn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const firstPromise = closer.close({ botRef, todoIds: ["todo-a"] });
    expect(registry.get(botTodoPendingClosesAtom(environmentId))).toEqual(new Set(["todo-a"]));
    // Duplicate close of an already-pending id is a noop.
    expect(await closer.close({ botRef, todoIds: ["todo-a"] })).toEqual({ _tag: "noop" });
    resolveFirst(AsyncResult.success({ sequence: 1 }));
    expect(await firstPromise).toEqual({ _tag: "success", closedIds: ["todo-a"] });
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(startTurn.mock.calls[0]![0].input.dispatchMode).toBe("queue");
    expect(startTurn.mock.calls[0]![0].input.message.text).toBe(
      `${BOT_TODOS_MARKER}\nclose todo-a`,
    );

    // While the bot is replying and the previous close run is still queued, another close merges into it.
    queuedRuns = [
      {
        run: { id: RunId.make("run-queued-close-1"), status: "queued" },
        message: { text: `${BOT_TODOS_MARKER}\nclose todo-a` },
      },
    ];
    expect(await closer.close({ botRef, todoIds: ["todo-b", "todo-c"] })).toEqual({
      _tag: "success",
      closedIds: ["todo-b", "todo-c"],
    });
    expect(editQueuedRun).toHaveBeenCalledTimes(1);
    expect(editQueuedRun.mock.calls[0]![0].input.text).toBe(
      `${BOT_TODOS_MARKER}\nclose todo-a\nclose todo-b\nclose todo-c`,
    );

    // If editing the queued run loses a race, fall back to a new queued startTurn with only the new batch.
    editQueuedRun.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Run is no longer queued"))),
    );
    expect(await closer.close({ botRef, todoIds: ["todo-d"] })).toEqual({
      _tag: "success",
      closedIds: ["todo-d"],
    });
    expect(startTurn).toHaveBeenCalledTimes(2);
    expect(startTurn.mock.calls[1]![0].input.message.text).toBe(
      `${BOT_TODOS_MARKER}\nclose todo-d`,
    );

    // On failure, only the failed batch rolls back while previous closed ids stay closed.
    queuedRuns = [];
    startTurn.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))));
    const failure = await closer.close({ botRef, todoIds: ["todo-e", "todo-f"] });
    expect(failure._tag).toBe("failure");
    expect(registry.get(botTodoPendingClosesAtom(environmentId)).has("todo-e")).toBe(false);
    expect(registry.get(botTodoPendingClosesAtom(environmentId)).has("todo-f")).toBe(false);
    expect(registry.get(botTodoPendingClosesAtom(environmentId)).has("todo-a")).toBe(true);

    // Pruning drops ids once the refreshed list file confirms they left review.
    const refreshedTree = parseBotTodoTree(
      JSON.stringify([todo("todo-a", "done"), todo("todo-b", "review")]),
    )!;
    closer.prune(environmentId, reviewBotTodoIds(refreshedTree));
    expect(registry.get(botTodoPendingClosesAtom(environmentId))).toEqual(new Set(["todo-b"]));
  });

  it("stages review closes locally (reversible, splits/promotes reviewGroup), discards without sending, and batches send with rollback", async () => {
    const environmentId = EnvironmentId.make("environment-bot-batch-close");
    const botRef = { environmentId, threadId: botThreadId(environmentId) };
    const shell = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: botRef.threadId,
    });
    const registry = AtomRegistry.make();
    const startTurn = vi.fn<
      (args: {
        readonly environmentId: EnvironmentId;
        readonly input: {
          readonly message: { readonly text: string };
          readonly dispatchMode?: string;
        };
      }) => Promise<AtomCommandResult<unknown, unknown>>
    >(async () => AsyncResult.success({ sequence: 1 }));
    const editQueuedRun = vi.fn(async () => AsyncResult.success({ sequence: 2 }));

    const closer = createBotTodoCloser({
      registry,
      readShell: () => shell,
      readQueuedRuns: () => [],
      startTurn: startTurn as never,
      editQueuedRun: editQueuedRun as never,
      newMessageId: () => MessageId.make("batch-close-msg"),
    });

    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("rg-1", "review", null, { text: "PR 묶음", reviewGroup: true }),
        todo("rg-1-a", "review", "rg-1", { title: "PR 1" }),
        todo("rg-1-b", "review", "rg-1", { title: "PR 2" }),
        todo("rg-1-c", "review", "rg-1", { title: "PR 3" }),
        todo("solo-1", "review", null, { title: "단독 확인" }),
      ]),
    )!;
    const group = tree.review[0]!;
    const solo = tree.review[1]!;

    // Staging single items, groups, and close-all never sends a chat message.
    closer.toggleDraft(environmentId, tree, group);
    expect(startTurn).not.toHaveBeenCalled();
    expect(registry.get(botTodoCloseDraftsAtom(environmentId))).toEqual(new Set(["rg-1"]));
    expect(
      countStagedBotTodosToClose(tree, registry.get(botTodoCloseDraftsAtom(environmentId))),
    ).toBe(3);
    expect(
      stagedBotTodoCloseDisplayIds(tree, registry.get(botTodoCloseDraftsAtom(environmentId))),
    ).toEqual(new Set(["rg-1", "rg-1-a", "rg-1-b", "rg-1-c"]));

    // Unchecking one child inside a staged reviewGroup splits the draft into its remaining siblings.
    const split = toggleBotTodoCloseDraft(
      tree,
      registry.get(botTodoCloseDraftsAtom(environmentId)),
      group.children[0]!,
    );
    expect(split).toEqual(new Set(["rg-1-b", "rg-1-c"]));
    expect(countStagedBotTodosToClose(tree, split)).toBe(2);
    expect(collectStagedBotTodoCloseIds(tree, split)).toEqual(["rg-1-b", "rg-1-c"]);

    // Checking that child back promotes all siblings back to the reviewGroup parent id.
    const promoted = toggleBotTodoCloseDraft(tree, split, group.children[0]!);
    expect(promoted).toEqual(new Set(["rg-1"]));

    // Clicking "Close all" stages everything; clicking it again clears all.
    closer.toggleAllReviewDrafts(environmentId, tree);
    expect(
      areAllReviewBotTodosStaged(tree, registry.get(botTodoCloseDraftsAtom(environmentId))),
    ).toBe(true);
    expect(
      countStagedBotTodosToClose(tree, registry.get(botTodoCloseDraftsAtom(environmentId))),
    ).toBe(4);
    expect(
      collectStagedBotTodoCloseIds(tree, registry.get(botTodoCloseDraftsAtom(environmentId))),
    ).toEqual(["rg-1", "solo-1"]);
    closer.toggleAllReviewDrafts(environmentId, tree);
    expect(registry.get(botTodoCloseDraftsAtom(environmentId)).size).toBe(0);

    // Stage group + solo, then click "Don't send" (discardDrafts) -> clears without sending.
    closer.toggleDraft(environmentId, tree, group);
    closer.toggleDraft(environmentId, tree, solo);
    closer.discardDrafts(environmentId);
    expect(registry.get(botTodoCloseDraftsAtom(environmentId)).size).toBe(0);
    expect(startTurn).not.toHaveBeenCalled();

    // Failure on batched send rolls back optimistic closes AND restores the staged drafts so the user can retry.
    closer.toggleDraft(environmentId, tree, group);
    closer.toggleDraft(environmentId, tree, solo);
    startTurn.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))));
    const failed = await closer.sendDrafts({
      botRef,
      tree,
      reviewIdsInFile: reviewBotTodoIds(tree),
    });
    expect(failed._tag).toBe("failure");
    expect(registry.get(botTodoCloseSendingAtom(environmentId))).toBe(false);
    expect(registry.get(botTodoPendingClosesAtom(environmentId)).size).toBe(0);
    expect(registry.get(botTodoCloseDraftsAtom(environmentId))).toEqual(
      new Set(["rg-1", "solo-1"]),
    );

    // Retry sends ONE batched [t3-todos v1] message with parent id for reviewGroup + solo id.
    const sent = await closer.sendDrafts({
      botRef,
      tree,
      reviewIdsInFile: reviewBotTodoIds(tree),
    });
    expect(sent).toEqual({ _tag: "success", closedIds: ["rg-1", "solo-1"] });
    expect(startTurn).toHaveBeenCalledTimes(2);
    expect(startTurn.mock.calls[1]![0].input.message.text).toBe(
      `${BOT_TODOS_MARKER}\nclose rg-1\nclose solo-1`,
    );
    expect(registry.get(botTodoCloseDraftsAtom(environmentId)).size).toBe(0);
    expect(registry.get(botTodoPendingClosesAtom(environmentId))).toEqual(
      new Set(["rg-1", "solo-1"]),
    );

    // Pruning drops staged drafts too if an item leaves review on refresh.
    closer.toggleDraft(environmentId, tree, solo);
    closer.prune(environmentId, new Set(["rg-1"]));
    expect(registry.get(botTodoCloseDraftsAtom(environmentId)).size).toBe(0);
  });

  it("splits and re-promotes staged closes cleanly across 2-, 3-, and >3-level nested reviewGroups", () => {
    const tree = parseBotTodoTree(
      JSON.stringify([
        todo("rg-l1", "review", null, { title: "1단계", reviewGroup: true }),
        todo("rg-l2-a", "review", "rg-l1", { title: "2단계 A", reviewGroup: true }),
        todo("rg-l3-a", "review", "rg-l2-a", { title: "3단계 A", reviewGroup: true }),
        todo("item-3a-1", "review", "rg-l3-a", { title: "항목 1" }),
        todo("item-3a-2", "review", "rg-l3-a", { title: "항목 2" }),
        todo("item-2a-direct", "review", "rg-l2-a", { title: "직접 항목" }),
        todo("rg-l2-b", "review", "rg-l1", { title: "2단계 B", reviewGroup: true }),
        todo("item-2b-1", "review", "rg-l2-b", { title: "항목 B1" }),
        todo("rg-over-1", "review", null, { title: "깊은 1", reviewGroup: true }),
        todo("rg-over-2", "review", "rg-over-1", { title: "깊은 2", reviewGroup: true }),
        todo("rg-over-3", "review", "rg-over-2", { title: "깊은 3", reviewGroup: true }),
        todo("rg-over-4", "review", "rg-over-3", { title: "깊은 4", reviewGroup: true }),
        todo("item-over-4", "review", "rg-over-4", { title: "깊은 항목 4" }),
        todo("item-over-4b", "review", "rg-over-4", { title: "깊은 항목 4b" }),
      ]),
    )!;

    const l1 = tree.review[0]!;
    const l2a = l1.children[0]!;
    const l3a = l2a.children[0]!;
    const item3a1 = l3a.children[0]!;
    const over1 = tree.review[1]!;
    const over4 = over1.children[0]!.children[0]!.children[0]!;
    const itemOver4 = over4.children[0]!;

    // Stage top-level group: sends only rg-l1 and marks every nested group and leaf as checked.
    const stagedL1 = toggleBotTodoCloseDraft(tree, new Set(), l1);
    expect(stagedL1).toEqual(new Set(["rg-l1"]));
    expect(collectStagedBotTodoCloseIds(tree, stagedL1)).toEqual(["rg-l1"]);
    expect(countStagedBotTodosToClose(tree, stagedL1)).toBe(4);
    expect(stagedBotTodoCloseDisplayIds(tree, stagedL1)).toEqual(
      new Set([
        "rg-l1",
        "rg-l2-a",
        "rg-l3-a",
        "item-3a-1",
        "item-3a-2",
        "item-2a-direct",
        "rg-l2-b",
        "item-2b-1",
      ]),
    );

    // Unchecking a depth-3 leaf unchecks its ancestor groups (rg-l1, rg-l2-a, rg-l3-a) and leaves
    // only the remaining sibling items and untouched sibling subgroups staged.
    const splitDeep = toggleBotTodoCloseDraft(tree, stagedL1, item3a1);
    expect(splitDeep).toEqual(new Set(["item-3a-2", "item-2a-direct", "rg-l2-b"]));
    expect(collectStagedBotTodoCloseIds(tree, splitDeep)).toEqual([
      "item-3a-2",
      "item-2a-direct",
      "rg-l2-b",
    ]);
    expect(countStagedBotTodosToClose(tree, splitDeep)).toBe(3);
    expect(stagedBotTodoCloseDisplayIds(tree, splitDeep)).toEqual(
      new Set(["item-3a-2", "item-2a-direct", "rg-l2-b", "item-2b-1"]),
    );

    // Checking that leaf back promotes all the way back up rg-l3-a -> rg-l2-a -> rg-l1.
    expect(toggleBotTodoCloseDraft(tree, splitDeep, item3a1)).toEqual(new Set(["rg-l1"]));

    // Unchecking a level-2 subgroup under staged rg-l1 keeps only sibling subgroup rg-l2-b.
    const splitL2 = toggleBotTodoCloseDraft(tree, stagedL1, l2a);
    expect(splitL2).toEqual(new Set(["rg-l2-b"]));
    expect(countStagedBotTodosToClose(tree, splitL2)).toBe(1);

    // Unchecking a leaf inside a 4-level overflow group splits cleanly without re-promoting.
    const stagedOver = toggleBotTodoCloseDraft(tree, new Set(), over1);
    expect(stagedOver).toEqual(new Set(["rg-over-1"]));
    const splitOver = toggleBotTodoCloseDraft(tree, stagedOver, itemOver4);
    expect(splitOver).toEqual(new Set(["item-over-4b"]));
    expect(countStagedBotTodosToClose(tree, splitOver)).toBe(1);
    expect(toggleBotTodoCloseDraft(tree, splitOver, itemOver4)).toEqual(new Set(["rg-over-1"]));
  });
});

describe("paired bot thread matching", () => {
  const mbp4 = EnvironmentId.make("environment-mbp4");
  const mbp3 = EnvironmentId.make("environment-mbp3");
  const other = EnvironmentId.make("environment-other");

  it("matches launched threads belonging to any paired bot group and excludes delegations", () => {
    const groups = new Set(["group-mbp4", "group-mbp3"]);
    const base = {
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      lineage: {
        rootThreadId: ThreadId.make("t-1"),
        parentThreadId: null,
        relationshipToParent: null,
      },
      delegatedFrom: undefined,
    };
    expect(
      isBotLaunchedThread({ ...base, group: { id: "group-mbp4", name: "Bot 4" } }, groups),
    ).toBe(true);
    expect(
      isBotLaunchedThread({ ...base, group: { id: "group-mbp3", name: "Bot 3" } }, groups),
    ).toBe(true);
    expect(
      isBotLaunchedThread({ ...base, group: { id: "group-other", name: "Other" } }, groups),
    ).toBe(false);
    expect(
      isBotLaunchedThread(
        {
          ...base,
          group: { id: "group-mbp4", name: "Bot 4" },
          delegatedFrom: { environmentId: mbp4, threadId: botThreadId(mbp4), title: "Bot" },
        },
        groups,
      ),
    ).toBe(false);
  });

  it("matches threads remotely delegated by any paired bot", () => {
    const pairedBotKeys = new Set([
      threadKey({ environmentId: mbp4, threadId: botThreadId(mbp4) }),
      threadKey({ environmentId: mbp3, threadId: botThreadId(mbp3) }),
    ]);
    expect(
      isBotRemoteDelegatedThread(
        { delegatedFrom: { environmentId: mbp4, threadId: botThreadId(mbp4), title: "Bot" } },
        pairedBotKeys,
      ),
    ).toBe(true);
    expect(
      isBotRemoteDelegatedThread(
        { delegatedFrom: { environmentId: other, threadId: botThreadId(other), title: "Other" } },
        pairedBotKeys,
      ),
    ).toBe(false);
    expect(isBotRemoteDelegatedThread({ delegatedFrom: undefined }, pairedBotKeys)).toBe(false);
  });
});

describe("selectOfflineSyncedAgents", () => {
  const mbp4 = EnvironmentId.make("environment-mbp4");
  const mbp3 = EnvironmentId.make("environment-mbp3");
  const threadOnMbp4 = ThreadId.make("thread:mbp4-1");
  const threadOnMbp3 = ThreadId.make("thread:mbp3-1");

  const makeAgent = (
    overrides: Partial<BotSyncedCodingAgent> & Pick<BotSyncedCodingAgent, "key" | "environmentId">,
  ): BotSyncedCodingAgent => ({
    kind: "thread",
    machineLabel: null,
    threadId: null,
    subagentId: null,
    title: "Synced agent",
    projectTitle: "t3code",
    model: "claude-opus-4-6",
    group: "finished",
    status: "ready",
    pullRequest: null,
    activityAt: "2026-12-20T12:00:00.000Z",
    startedAt: null,
    settledAt: null,
    ...overrides,
  });

  const makeSnapshot = (
    agents: ReadonlyArray<BotSyncedCodingAgent>,
    capturedAt = "2026-12-20T12:05:00.000Z",
  ): BotPeerWorkSnapshot => ({
    version: 1,
    sourceEnvironmentId: mbp4,
    sourceMachineLabel: "MBP4",
    capturedAt,
    contentHash: "b".repeat(64),
    agents,
    tokenItems: [],
    tokenBuckets: [],
    pricing: "fresh",
  });

  it("hides synced agents while their machine is online and shows them when offline", () => {
    const snapshots = [
      makeSnapshot([
        makeAgent({
          key: `thread:${mbp4}:${threadOnMbp4}`,
          environmentId: mbp4,
          threadId: threadOnMbp4,
          title: "MBP4 coding session",
        }),
        makeAgent({
          key: `task:${mbp4}:remote:${mbp3}:${threadOnMbp3}`,
          kind: "task",
          environmentId: mbp3,
          threadId: threadOnMbp3,
          subagentId: "sub-remote",
          title: "Delegated onto MBP3",
        }),
        makeAgent({
          key: `task:${mbp4}:native-1`,
          kind: "task",
          environmentId: mbp4,
          threadId: null,
          subagentId: "sub-native",
          title: "Native subagent on MBP4",
        }),
      ]),
    ];

    // Both online -> nothing shown from offline snapshots.
    expect(
      selectOfflineSyncedAgents({
        snapshots,
        connectedEnvironmentIds: new Set([mbp4, mbp3]),
        liveThreadKeys: new Set(),
        liveSubagentIds: new Set(),
      }),
    ).toEqual([]);

    // MBP4 goes offline, MBP3 stays online and already shows `threadOnMbp3` live.
    const offline = selectOfflineSyncedAgents({
      snapshots,
      connectedEnvironmentIds: new Set([mbp3]),
      liveThreadKeys: new Set([threadKey({ environmentId: mbp3, threadId: threadOnMbp3 })]),
      liveSubagentIds: new Set(),
    });
    expect(offline.map((entry) => entry.agent.title)).toEqual([
      "MBP4 coding session",
      "Native subagent on MBP4",
    ]);
  });

  it("deduplicates live subagents and keeps the newest snapshot on overlap", () => {
    const older = makeSnapshot(
      [
        makeAgent({
          key: `thread:${mbp4}:${threadOnMbp4}`,
          environmentId: mbp4,
          threadId: threadOnMbp4,
          title: "Older title",
        }),
      ],
      "2026-12-20T11:00:00.000Z",
    );
    const newer = makeSnapshot(
      [
        makeAgent({
          key: `thread:${mbp4}:${threadOnMbp4}`,
          environmentId: mbp4,
          threadId: threadOnMbp4,
          title: "Newer title",
        }),
        makeAgent({
          key: `task:${mbp4}:sub-live`,
          kind: "task",
          environmentId: mbp4,
          subagentId: "sub-live",
          title: "Already live subagent",
        }),
      ],
      "2026-12-20T12:00:00.000Z",
    );
    const offline = selectOfflineSyncedAgents({
      snapshots: [older, newer],
      connectedEnvironmentIds: new Set([mbp3]),
      liveThreadKeys: new Set(),
      liveSubagentIds: new Set(["sub-live"]),
    });
    expect(offline.map((entry) => entry.agent.title)).toEqual(["Newer title"]);
  });
});

describe("groupBotAgentsByRepository", () => {
  const makeRepoIdentity = (canonicalKey: string, name: string): RepositoryIdentity => ({
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://example.com/${name}.git`,
    },
    rootPath: `/work/${name}`,
    provider: SourceControlProviderKind.make("github"),
    owner: "acme",
    name,
    displayName: `acme/${name}`,
    origin: {
      canonicalKey,
      displayName: `acme/${name}`,
    },
  });

  const makeProject = (input: {
    readonly env: string;
    readonly id: string;
    readonly title: string;
    readonly repoKey?: string;
    readonly repoName?: string;
    readonly isScratch?: true;
  }): BotCodingRepoProject => ({
    environmentId: EnvironmentId.make(input.env),
    id: ProjectId.make(input.id),
    title: input.title,
    workspaceRoot: `/work/${input.title}`,
    repositoryIdentity:
      input.repoKey === undefined
        ? null
        : makeRepoIdentity(input.repoKey, input.repoName ?? input.title),
    ...(input.isScratch ? { isScratch: true as const } : {}),
  });

  it("merges checkouts of the same repository across machines, keeps single-item repos, and buckets ungrouped items", () => {
    const ledgerLinux = makeProject({
      env: "env-linux",
      id: "p-ledger-l",
      title: "ledger-api",
      repoKey: "github:acme/ledger-api",
      repoName: "ledger-api",
    });
    const ledgerMac = makeProject({
      env: "env-mac",
      id: "p-ledger-m",
      title: "ledger-api-work",
      repoKey: "github:acme/ledger-api",
      repoName: "ledger-api",
    });
    const checkoutMac = makeProject({
      env: "env-mac",
      id: "p-checkout",
      title: "checkout-web",
      repoKey: "github:acme/checkout-web",
    });
    const localNotes = makeProject({
      env: "env-mac",
      id: "p-notes",
      title: "local-notes",
    });
    const scratch = makeProject({
      env: "env-mac",
      id: "p-scratch",
      title: "No project",
      isScratch: true,
    });

    const items = [
      { key: "t1", at: 500, project: ledgerLinux, machine: "dev-linux" },
      { key: "t2", at: 400, project: checkoutMac, machine: "mac-studio" },
      { key: "t3", at: 350, project: ledgerMac, machine: "mac-studio" },
      { key: "t4", at: 300, project: localNotes, machine: "mac-studio" },
      { key: "t5", at: 200, project: null, machine: "mac-studio" },
      { key: "t6", at: 100, project: scratch, machine: "dev-linux" },
    ];

    const groups = groupBotAgentsByRepository(items, (item) => ({
      project: item.project,
      machine: item.machine,
    }));

    expect(groups.map((g) => g.key)).toEqual([
      "repo:github:acme/ledger-api",
      "repo:github:acme/checkout-web",
      "project:env-mac:p-notes",
      BOT_CODING_UNGROUPED_REPO_KEY,
    ]);

    // Multi-machine repo merges via repositoryIdentity and resolves short repo name when titles differ.
    expect(groups[0]).toMatchObject({
      name: "ledger-api",
      project: ledgerLinux,
      fallbackProjects: [ledgerMac],
      machines: ["dev-linux", "mac-studio"],
      hasMultipleMachines: true,
      latestAt: 500,
    });
    expect(groups[0]!.items.map((item) => item.key)).toEqual(["t1", "t3"]);

    // Single-machine single-thread repo stays its own tree group with one machine.
    expect(groups[1]).toMatchObject({
      name: "checkout-web",
      machines: ["mac-studio"],
      hasMultipleMachines: false,
      latestAt: 400,
    });

    // Non-git folder stays grouped by its environment+project id.
    expect(groups[2]).toMatchObject({
      name: "local-notes",
      machines: ["mac-studio"],
      hasMultipleMachines: false,
    });

    // Null-project tasks and scratch threads share the ungrouped bucket.
    expect(groups[3]).toMatchObject({
      name: null,
      project: null,
      machines: ["mac-studio", "dev-linux"],
      hasMultipleMachines: true,
      latestAt: 200,
    });
    expect(groups[3]!.items.map((item) => item.key)).toEqual(["t5", "t6"]);
  });

  it("toggles collapsed repo keys and prunes keys no longer shown", () => {
    const present = new Set(["running:repo:a", "running:repo:b"]);
    expect(
      toggleCollapsedBotCodingRepo(new Set(["running:repo:stale"]), "running:repo:a", present),
    ).toEqual(["running:repo:a"]);
    expect(
      toggleCollapsedBotCodingRepo(
        new Set(["running:repo:a", "running:repo:b"]),
        "running:repo:a",
        present,
      ),
    ).toEqual(["running:repo:b"]);
  });

  it("groups offline synced agents by fallbackRepoName when no live checkout exists", () => {
    const groups = groupBotAgentsByRepository(
      [
        { key: "off-1", at: 300, repo: "offline-only-repo", machine: "MBP4" },
        { key: "off-2", at: 200, repo: null, machine: "MBP4" },
      ],
      (item) => ({ project: null, machine: item.machine, fallbackRepoName: item.repo }),
    );
    expect(groups.map((group) => ({ key: group.key, name: group.name }))).toEqual([
      { key: "offline-repo:offline-only-repo", name: "offline-only-repo" },
      { key: BOT_CODING_UNGROUPED_REPO_KEY, name: null },
    ]);
  });
});
