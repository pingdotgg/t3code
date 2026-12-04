import { assert, it } from "@effect/vitest";
import {
  type LanGroupDraftTask,
  LanGroupError,
  type LanGroupEvent,
  LanGroupId,
  type LanGroupMember,
  LanGroupMemberId,
  type LanGroupTask,
  type LanGroupTaskId,
  type LanGroupTaskProgress,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { LanGroupBoard, type LanGroupBoardCaller } from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { layerBoard } from "./layer.ts";

const OWNER = LanGroupMemberId.make("member-zhangsan");
const LISI = LanGroupMemberId.make("member-lisi");
const XIAOWANG = LanGroupMemberId.make("member-xiaowang");

const member = (id: LanGroupMemberId, role: "owner" | "member"): LanGroupMember => ({
  id,
  name: id,
  role,
  client: "desktop",
  online: true,
  joinedAt: "2026-12-04T01:00:00.000Z",
  ai: { status: "idle" },
});

const published: Array<{ readonly groupId: string; readonly event: LanGroupEvent }> = [];

/** Runs before each publish; a test swaps it to slow delivery down or make it fail. */
let beforePublish: (event: LanGroupEvent) => Effect.Effect<void, LanGroupError> = () => Effect.void;

const fakeBus = Layer.mock(LanGroupBus)({
  listMembers: () =>
    Effect.succeed([member(OWNER, "owner"), member(LISI, "member"), member(XIAOWANG, "member")]),
  publish: (groupId, event) =>
    Effect.suspend(() => beforePublish(event)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          published.push({ groupId, event });
          return published.length;
        }),
      ),
    ),
});

const layer = layerBoard.pipe(
  Layer.provide(fakeBus),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const caller = (groupId: LanGroupId, memberId: LanGroupMemberId): LanGroupBoardCaller => ({
  groupId,
  memberId,
  isOwner: memberId === OWNER,
});

const work = (
  ref: string,
  assignee: LanGroupDraftTask["assignee"],
  waitsOn: ReadonlyArray<string> = [],
): LanGroupDraftTask => ({
  ref,
  title: `Task ${ref}`,
  details: "",
  acceptanceCriteria: [],
  kind: "work",
  assignee,
  waitsOn,
  reviews: [],
});

const review = (ref: string, reviews: ReadonlyArray<string>): LanGroupDraftTask => ({
  ...work(ref, { type: "member", memberId: LISI }, reviews),
  kind: "review",
  reviews,
});

// The prototype's plan: 小王 confirms fields, the group AI writes the export, 李四's AI adds tests,
// 李四 reviews the tests, and a release waits on that review.
const EXCEL_PLAN: ReadonlyArray<LanGroupDraftTask> = [
  work("fields", { type: "member", memberId: XIAOWANG }),
  work("export", { type: "group-ai" }, ["fields"]),
  work("tests", { type: "member-ai", memberId: LISI }, ["export"]),
  review("check", ["tests"]),
  work("release", { type: "group-ai" }, ["check"]),
];

const progress = (
  round: number,
  stage: LanGroupTaskProgress["stage"],
  extra: Partial<LanGroupTaskProgress> = {},
): LanGroupTaskProgress => ({
  round,
  stage,
  prUrl: null,
  prTitle: null,
  checks: "none",
  branch: null,
  summary: null,
  screenshots: [],
  updatedAt: "2026-12-04T02:00:00.000Z",
  ...extra,
});

/** A confirmed plan on a fresh group; the tasks by ref. */
const confirmedPlan = (name: string, plan: ReadonlyArray<LanGroupDraftTask> = EXCEL_PLAN) =>
  Effect.gen(function* () {
    const board = yield* LanGroupBoard;
    const groupId = LanGroupId.make(`group-${name}`);
    const draft = yield* board.createDraft(groupId, {
      title: "Export to Excel",
      requestedBy: OWNER,
      sourceMessageId: null,
      tasks: plan,
    });
    yield* board.handleCommand(caller(groupId, OWNER), {
      type: "draft.confirm",
      draftId: draft.id,
    });
    const { tasks } = yield* board.snapshot(groupId);
    const idOf = (ref: string) =>
      tasks.find((task) => task.title === `Task ${ref}`)?.id as LanGroupTaskId;
    return { board, groupId, idOf };
  });

const columnsOf = (tasks: ReadonlyArray<LanGroupTask>) =>
  Object.fromEntries(tasks.map((task) => [task.title.replace("Task ", ""), task.column]));

const readyTitles = (tasks: ReadonlyArray<LanGroupTask>) =>
  tasks.map((task) => task.title.replace("Task ", ""));

it.layer(layer)("LanGroupBoard", (it) => {
  it.effect("keeps a draft off the board until the owner confirms it", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-draft");
      const draft = yield* board.createDraft(groupId, {
        title: " Export to Excel ",
        requestedBy: LISI,
        sourceMessageId: null,
        tasks: EXCEL_PLAN,
      });
      assert.strictEqual(draft.status, "pending");
      assert.strictEqual(draft.title, "Export to Excel");
      let snapshot = yield* board.snapshot(groupId);
      assert.deepStrictEqual(snapshot.tasks, []);
      assert.deepStrictEqual(
        snapshot.drafts.map((entry) => entry.status),
        ["pending"],
      );
      assert.deepStrictEqual(yield* board.readyAiTasks(groupId), []);
      assert.isTrue(
        published.some(
          ({ event }) => event.type === "draft.upserted" && event.draft.id === draft.id,
        ),
      );

      const notOwner = yield* Effect.flip(
        board.handleCommand(caller(groupId, LISI), { type: "draft.confirm", draftId: draft.id }),
      );
      assert.strictEqual(notOwner.code, "forbidden");

      const before = published.length;
      yield* board.handleCommand(caller(groupId, OWNER), {
        type: "draft.confirm",
        draftId: draft.id,
      });
      snapshot = yield* board.snapshot(groupId);
      assert.strictEqual(snapshot.tasks.length, 5);
      assert.isTrue(snapshot.tasks.every((task) => task.column === "todo"));
      assert.isTrue(snapshot.tasks.every((task) => task.requirement === "Export to Excel"));
      assert.isTrue(snapshot.tasks.every((task) => task.requestedBy === LISI));
      const byTitle = new Map(snapshot.tasks.map((task) => [task.title, task]));
      const titleOf = (id: string) => snapshot.tasks.find((task) => task.id === id)?.title;
      assert.deepStrictEqual(byTitle.get("Task export")?.waitsOn.map(titleOf), ["Task fields"]);
      assert.deepStrictEqual(byTitle.get("Task check")?.reviews.map(titleOf), ["Task tests"]);
      assert.deepStrictEqual(
        snapshot.drafts.map((entry) => entry.status),
        ["confirmed"],
      );
      const events = published.slice(before).map(({ event }) => event.type);
      assert.strictEqual(events.filter((type) => type === "task.upserted").length, 5);
      assert.strictEqual(events.filter((type) => type === "draft.upserted").length, 1);

      // Confirming again adds nothing; it only sends the same tasks out again.
      yield* board.handleCommand(caller(groupId, OWNER), {
        type: "draft.confirm",
        draftId: draft.id,
      });
      assert.deepStrictEqual(
        (yield* board.snapshot(groupId)).tasks.map((task) => task.id),
        snapshot.tasks.map((task) => task.id),
      );
      const missing = yield* Effect.flip(
        board.handleCommand(caller(groupId, OWNER), {
          type: "draft.discard",
          draftId: "draft:missing" as never,
        }),
      );
      assert.strictEqual(missing.code, "not-found");
    }),
  );

  it.effect("refuses drafts that could never finish, and lets the owner discard them", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-invalid");
      const attempt = (tasks: ReadonlyArray<LanGroupDraftTask>) =>
        Effect.gen(function* () {
          const draft = yield* board.createDraft(groupId, {
            title: "Plan",
            requestedBy: OWNER,
            sourceMessageId: null,
            tasks,
          });
          const error = yield* Effect.flip(
            board.handleCommand(caller(groupId, OWNER), {
              type: "draft.confirm",
              draftId: draft.id,
            }),
          );
          return { draft, error };
        });

      const circle = yield* attempt([
        work("a", { type: "group-ai" }, ["c"]),
        work("b", { type: "group-ai" }, ["a"]),
        work("c", { type: "group-ai" }, ["b"]),
      ]);
      assert.strictEqual(circle.error.code, "invalid");
      assert.include(circle.error.message, "circle");

      const unknown = yield* attempt([work("a", { type: "group-ai" }, ["nowhere"])]);
      assert.strictEqual(unknown.error.code, "invalid");

      // "after" waits on work under review, which only the review itself may wait on.
      const deadlock = yield* attempt([
        work("code", { type: "group-ai" }),
        review("check", ["code"]),
        work("after", { type: "group-ai" }, ["code"]),
      ]);
      assert.strictEqual(deadlock.error.code, "invalid");
      assert.include(deadlock.error.message, "review");

      const aiReviewer = yield* attempt([
        work("code", { type: "group-ai" }),
        { ...review("check", ["code"]), assignee: { type: "group-ai" } },
      ]);
      assert.strictEqual(aiReviewer.error.code, "invalid");

      const stranger = yield* attempt([
        work("a", { type: "member", memberId: LanGroupMemberId.make("member-gone") }),
      ]);
      assert.strictEqual(stranger.error.code, "invalid");

      assert.deepStrictEqual((yield* board.snapshot(groupId)).tasks, []);
      const notOwner = yield* Effect.flip(
        board.handleCommand(caller(groupId, LISI), {
          type: "draft.discard",
          draftId: circle.draft.id,
        }),
      );
      assert.strictEqual(notOwner.code, "forbidden");
      yield* board.handleCommand(caller(groupId, OWNER), {
        type: "draft.discard",
        draftId: circle.draft.id,
      });
      const drafts = (yield* board.snapshot(groupId)).drafts;
      assert.strictEqual(drafts.find((entry) => entry.id === circle.draft.id)?.status, "discarded");
    }),
  );

  it.effect("offers AI work only once everything it waits on is done", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("ready");
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), []);

      const aiTask = yield* Effect.flip(
        board.handleCommand(caller(groupId, OWNER), {
          type: "task.complete",
          taskId: idOf("export"),
        }),
      );
      assert.strictEqual(aiTask.code, "invalid");
      const someoneElse = yield* Effect.flip(
        board.handleCommand(caller(groupId, LISI), {
          type: "task.complete",
          taskId: idOf("fields"),
        }),
      );
      assert.strictEqual(someoneElse.code, "forbidden");
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.complete",
        taskId: idOf("fields"),
      });
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["export"]);

      yield* board.applyProgress(groupId, idOf("export"), progress(0, "waiting-approval"));
      assert.strictEqual((yield* board.getTask(groupId, idOf("export"))).column, "todo");
      const started = yield* board.applyProgress(groupId, idOf("export"), progress(0, "started"));
      assert.strictEqual(started.column, "doing");
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), []);

      // No review checks "export", so the AI finishing it is enough.
      const finished = yield* board.applyProgress(
        groupId,
        idOf("export"),
        progress(0, "awaiting-review", { branch: "lan/export", summary: "Added the export." }),
      );
      assert.strictEqual(finished.column, "done");
      assert.isNotNull(finished.completedAt);
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["tests"]);

      // Checks that finish after the round ended update the task but never reopen it.
      const late = yield* board.applyProgress(
        groupId,
        idOf("export"),
        progress(0, "pr-opened", { prUrl: "https://example.invalid/pull/42", checks: "passing" }),
      );
      assert.strictEqual(late.column, "done");
      assert.strictEqual(late.progress?.stage, "awaiting-review");
      assert.strictEqual(late.progress?.checks, "passing");
      assert.strictEqual(late.progress?.summary, "Added the export.");
    }),
  );

  it.effect("passing a review finishes the work it checks and frees what waits on it", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("pass");
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.complete",
        taskId: idOf("fields"),
      });
      yield* board.applyProgress(groupId, idOf("export"), progress(0, "awaiting-review"));
      yield* board.applyProgress(groupId, idOf("tests"), progress(0, "pr-opened"));

      const early = yield* Effect.flip(
        board.handleCommand(caller(groupId, LISI), { type: "review.pass", taskId: idOf("check") }),
      );
      assert.strictEqual(early.code, "conflict");

      const reported = yield* board.applyProgress(
        groupId,
        idOf("tests"),
        progress(0, "awaiting-review"),
      );
      assert.strictEqual(reported.column, "review");
      assert.strictEqual((yield* board.getTask(groupId, idOf("check"))).column, "review");
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), []);

      const notReviewer = yield* Effect.flip(
        board.handleCommand(caller(groupId, OWNER), { type: "review.pass", taskId: idOf("check") }),
      );
      assert.strictEqual(notReviewer.code, "forbidden");
      yield* board.handleCommand(caller(groupId, LISI), {
        type: "review.pass",
        taskId: idOf("check"),
      });
      const { tasks } = yield* board.snapshot(groupId);
      assert.deepStrictEqual(columnsOf(tasks), {
        fields: "done",
        export: "done",
        tests: "done",
        check: "done",
        release: "todo",
      });
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["release"]);
    }),
  );

  it.effect("returning a review sends the AI's work into its next round with the reason", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("return");
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.complete",
        taskId: idOf("fields"),
      });
      yield* board.applyProgress(groupId, idOf("export"), progress(0, "awaiting-review"));
      yield* board.applyProgress(
        groupId,
        idOf("tests"),
        progress(0, "awaiting-review", {
          prUrl: "https://example.invalid/pull/43",
          checks: "passing",
        }),
      );

      const notReviewer = yield* Effect.flip(
        board.handleCommand(caller(groupId, XIAOWANG), {
          type: "review.return",
          taskId: idOf("check"),
          reason: "Amounts lose their decimals.",
        }),
      );
      assert.strictEqual(notReviewer.code, "forbidden");
      yield* board.handleCommand(caller(groupId, LISI), {
        type: "review.return",
        taskId: idOf("check"),
        reason: "Amounts lose their decimals.",
      });
      const tests = yield* board.getTask(groupId, idOf("tests"));
      assert.strictEqual(tests.column, "todo");
      assert.strictEqual(tests.round, 1);
      assert.strictEqual(tests.returnReason, "Amounts lose their decimals.");
      assert.strictEqual(tests.progress?.round, 1);
      assert.strictEqual(tests.progress?.stage, "offered");
      assert.strictEqual(tests.progress?.prUrl, "https://example.invalid/pull/43");
      assert.strictEqual((yield* board.getTask(groupId, idOf("check"))).column, "todo");
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["tests"]);

      // A report from the round that was sent back changes nothing.
      const stale = yield* board.applyProgress(
        groupId,
        idOf("tests"),
        progress(0, "awaiting-review"),
      );
      assert.strictEqual(stale.column, "todo");
      assert.strictEqual(stale.progress?.stage, "offered");
      const next = yield* board.applyProgress(groupId, idOf("tests"), progress(1, "started"));
      assert.strictEqual(next.column, "doing");
      const declined = yield* board.applyProgress(groupId, idOf("tests"), progress(1, "declined"));
      assert.strictEqual(declined.column, "todo");
      const failed = yield* board.applyProgress(groupId, idOf("tests"), progress(1, "failed"));
      assert.strictEqual(failed.column, "doing");
      assert.strictEqual(failed.progress?.stage, "failed");
    }),
  );

  it.effect("puts a single task for someone's AI straight onto the board", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-single");
      const task = yield* board.createTask(groupId, {
        title: "Fix the CSV header",
        details: "The header row is missing.",
        acceptanceCriteria: ["The header row is there"],
        assignee: { type: "member-ai", memberId: LISI },
        requestedBy: XIAOWANG,
        sourceMessageId: null,
      });
      assert.strictEqual(task.column, "todo");
      assert.strictEqual(task.kind, "work");
      assert.isNull(task.requirement);
      assert.deepStrictEqual(yield* board.getTask(groupId, task.id), task);
      assert.deepStrictEqual(
        (yield* board.readyAiTasks(groupId)).map((entry) => entry.id),
        [task.id],
      );
      assert.isTrue(
        published.some(({ event }) => event.type === "task.upserted" && event.task.id === task.id),
      );

      const stranger = yield* Effect.flip(
        board.createTask(groupId, {
          title: "Anything",
          details: "",
          acceptanceCriteria: [],
          assignee: { type: "member-ai", memberId: LanGroupMemberId.make("member-gone") },
          requestedBy: XIAOWANG,
          sourceMessageId: null,
        }),
      );
      assert.strictEqual(stranger.code, "invalid");
      const missing = yield* Effect.flip(board.getTask(groupId, "task:missing" as never));
      assert.strictEqual(missing.code, "not-found");
      const elsewhere = yield* Effect.flip(board.getTask(LanGroupId.make("group-other"), task.id));
      assert.strictEqual(elsewhere.code, "not-found");
    }),
  );

  it.effect("refuses reviews that wait on each other's work", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-cross");
      // Each review also waits on the work the other checks, which is done only once that
      // other review passes.
      const draft = yield* board.createDraft(groupId, {
        title: "Plan",
        requestedBy: OWNER,
        sourceMessageId: null,
        tasks: [
          work("a", { type: "group-ai" }),
          work("b", { type: "member-ai", memberId: LISI }),
          { ...review("check-a", ["a"]), waitsOn: ["a", "b"] },
          { ...review("check-b", ["b"]), waitsOn: ["b", "a"] },
        ],
      });
      const error = yield* Effect.flip(
        board.handleCommand(caller(groupId, OWNER), { type: "draft.confirm", draftId: draft.id }),
      );
      assert.strictEqual(error.code, "invalid");
      assert.include(error.message, "circle");
    }),
  );

  it.effect("refuses two reviews of the same work", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-two-reviews");
      // One review could pass the work and free "after" while the other sends it back.
      const draft = yield* board.createDraft(groupId, {
        title: "Plan",
        requestedBy: OWNER,
        sourceMessageId: null,
        tasks: [
          work("a", { type: "group-ai" }),
          review("first", ["a"]),
          { ...review("second", ["a"]), assignee: { type: "member", memberId: XIAOWANG } },
          work("after", { type: "group-ai" }, ["first"]),
        ],
      });
      const error = yield* Effect.flip(
        board.handleCommand(caller(groupId, OWNER), { type: "draft.confirm", draftId: draft.id }),
      );
      assert.strictEqual(error.code, "invalid");
      assert.include(error.message, "two reviews");
    }),
  );

  it.effect("publishes changes in the order they were saved", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("order");
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.complete",
        taskId: idOf("fields"),
      });
      const exportId = idOf("export");
      const firstPublishing = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      beforePublish = (event) =>
        event.type === "task.upserted" &&
        event.task.id === exportId &&
        event.task.column === "doing"
          ? Deferred.succeed(firstPublishing, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
            )
          : Effect.void;
      const started = yield* Effect.forkChild(
        board.applyProgress(groupId, exportId, progress(0, "started")),
      );
      yield* Deferred.await(firstPublishing);
      const finished = yield* Effect.forkChild(
        board.applyProgress(groupId, exportId, progress(0, "awaiting-review")),
      );
      // Room for the later change to overtake the earlier one's delivery, if it can; the
      // in-memory database answers without waiting, so yielding is enough.
      for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(started);
      yield* Fiber.join(finished);
      beforePublish = () => Effect.void;
      const columns = published.flatMap(({ event }) =>
        event.type === "task.upserted" && event.task.id === exportId ? [event.task.column] : [],
      );
      assert.strictEqual(columns.at(-1), "done");
    }),
  );

  it.effect("delivers a confirmed plan when the owner confirms again after delivery failed", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const board = yield* LanGroupBoard;
        const groupId = LanGroupId.make("group-undelivered");
        const draft = yield* board.createDraft(groupId, {
          title: "Export to Excel",
          requestedBy: OWNER,
          sourceMessageId: null,
          tasks: EXCEL_PLAN,
        });
        beforePublish = () => Effect.fail(new LanGroupError({ message: "Delivery failed." }));
        const failed = yield* Effect.flip(
          board.handleCommand(caller(groupId, OWNER), { type: "draft.confirm", draftId: draft.id }),
        );
        beforePublish = () => Effect.void;
        assert.strictEqual(failed.message, "Delivery failed.");

        const before = published.length;
        yield* board.handleCommand(caller(groupId, OWNER), {
          type: "draft.confirm",
          draftId: draft.id,
        });
        const events = published.slice(before).map(({ event }) => event);
        assert.strictEqual(events.filter((event) => event.type === "task.upserted").length, 5);
        assert.isTrue(
          events.some(
            (event) => event.type === "draft.upserted" && event.draft.status === "confirmed",
          ),
        );
        assert.strictEqual((yield* board.snapshot(groupId)).tasks.length, 5);
      }),
    ),
  );
});
