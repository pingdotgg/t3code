import { assert, it } from "@effect/vitest";
import {
  type LanGroupAiRef,
  type LanGroupAttachment,
  LanGroupAttachmentId,
  type LanGroupDraftTask,
  LanGroupError,
  lanGroupJobId,
  type LanGroupEvent,
  LanGroupId,
  type LanGroupMember,
  LanGroupMemberId,
  type LanGroupMessage,
  type LanGroupMessageId,
  type LanGroupTask,
  type LanGroupTaskChange,
  type LanGroupTaskEdit,
  type LanGroupTaskId,
  type LanGroupTaskProgress,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  LanGroupBoard,
  type LanGroupBoardCaller,
  type LanGroupBoardCommand,
} from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { layerBoard } from "./layer.ts";
import { ensureLanGroupBoardSchema } from "./schema.ts";

const OWNER = LanGroupMemberId.make("member-zhangsan");
const LISI = LanGroupMemberId.make("member-lisi");
const XIAOWANG = LanGroupMemberId.make("member-xiaowang");
/** A member whose AI is not offered to the group. */
const ZHAO = LanGroupMemberId.make("member-zhao");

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

const SHEET: LanGroupAttachment = {
  id: LanGroupAttachmentId.make("att-sheet"),
  name: "订单导出.png",
  mimeType: "image/png",
  bytes: 12,
};

const fakeBus = Layer.mock(LanGroupBus)({
  listMembers: () =>
    Effect.succeed([
      member(OWNER, "owner"),
      member(LISI, "member"),
      member(XIAOWANG, "member"),
      { ...member(ZHAO, "member"), ai: null },
    ]),
  // The owner's message that carried the sheet.
  getMessage: (_groupId, messageId) =>
    Effect.succeed(
      messageId === "msg-plan"
        ? ({
            id: messageId,
            author: { type: "member", memberId: OWNER },
            attachments: [SHEET],
          } as unknown as LanGroupMessage)
        : null,
    ),
  readAttachment: (_groupId, attachmentId) =>
    attachmentId === SHEET.id
      ? Effect.succeed({ attachment: SHEET, data: new Uint8Array(12) })
      : Effect.fail(new LanGroupError({ message: "No such attachment.", code: "not-found" })),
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
      assert.strictEqual(failed.column, "todo");
      assert.strictEqual(failed.progress?.stage, "failed");
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), []);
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

  it.effect("lets any member put a task on the board, after another one", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("create");
      const create = (
        memberId: LanGroupMemberId,
        fields: Partial<Extract<LanGroupBoardCommand, { type: "task.create" }>> = {},
      ) =>
        board.handleCommand(caller(groupId, memberId), {
          type: "task.create",
          title: " Ship the export ",
          details: "Tag a release.",
          acceptanceCriteria: ["The tag is pushed"],
          assignee: { type: "group-ai" },
          waitsOn: [],
          ...fields,
        });

      const result = yield* create(XIAOWANG, { attachmentIds: [SHEET.id] });
      const created = yield* board.getTask(groupId, result.taskIds![0]!);
      assert.strictEqual(created.title, "Ship the export");
      assert.strictEqual(created.requestedBy, XIAOWANG);
      assert.strictEqual(created.kind, "work");
      assert.strictEqual(created.roundKind, "first");
      assert.deepStrictEqual(created.attachments, [SHEET]);
      assert.isTrue(
        published.some(
          ({ event }) => event.type === "task.upserted" && event.task.id === created.id,
        ),
      );

      // "Hand on when done" from work under review waits on its review.
      const after = yield* create(LISI, {
        assignee: { type: "member", memberId: XIAOWANG },
        waitsOn: [idOf("tests"), idOf("export")],
      });
      assert.deepStrictEqual((yield* board.getTask(groupId, after.taskIds![0]!)).waitsOn, [
        idOf("check"),
        idOf("export"),
      ]);

      const noAi = yield* Effect.flip(
        create(LISI, { assignee: { type: "member-ai", memberId: ZHAO } }),
      );
      assert.strictEqual(noAi.code, "invalid");
      const stranger = yield* Effect.flip(
        create(LISI, {
          assignee: { type: "member", memberId: LanGroupMemberId.make("member-gone") },
        }),
      );
      assert.strictEqual(stranger.code, "invalid");
      const nowhere = yield* Effect.flip(create(LISI, { waitsOn: ["task:missing" as never] }));
      assert.strictEqual(nowhere.code, "invalid");
      const noFile = yield* Effect.flip(create(LISI, { attachmentIds: ["att-gone" as never] }));
      assert.strictEqual(noFile.code, "not-found");
      const blank = yield* Effect.flip(create(LISI, { title: " " }));
      assert.strictEqual(blank.code, "invalid");
    }),
  );

  it.effect("hands a person's task to their own AI with the model they picked", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("to-my-ai");
      const handOver = (memberId: LanGroupMemberId) =>
        board.handleCommand(caller(groupId, memberId), {
          type: "task.assignToMyAi",
          taskId: idOf("fields"),
          aiModel: { instanceId: "codex", model: "gpt-5" } as never,
        });
      const notMine = yield* Effect.flip(handOver(LISI));
      assert.strictEqual(notMine.code, "forbidden");
      yield* handOver(XIAOWANG);
      const fields = yield* board.getTask(groupId, idOf("fields"));
      assert.deepStrictEqual(fields.assignee, { type: "member-ai", memberId: XIAOWANG });
      assert.deepStrictEqual(fields.aiModel, { instanceId: "codex", model: "gpt-5" } as never);
      assert.strictEqual(fields.column, "todo");
      // Its own owner asked for it, so the AI takes it as theirs.
      assert.strictEqual(yield* board.roundRequester(groupId, fields.id), XIAOWANG);
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["fields"]);
      // It is the AI's now, so the person no longer completes it by hand.
      const byHand = yield* Effect.flip(
        board.handleCommand(caller(groupId, XIAOWANG), {
          type: "task.complete",
          taskId: fields.id,
        }),
      );
      assert.strictEqual(byHand.code, "invalid");

      const task = yield* board.createTask(groupId, {
        title: "Write the notes",
        details: "",
        acceptanceCriteria: [],
        assignee: { type: "member", memberId: ZHAO },
        requestedBy: OWNER,
        sourceMessageId: null,
      });
      const noAi = yield* Effect.flip(
        board.handleCommand(caller(groupId, ZHAO), {
          type: "task.assignToMyAi",
          taskId: task.id,
          aiModel: null,
        }),
      );
      assert.strictEqual(noAi.code, "invalid");
    }),
  );

  it.effect("hands a person's task to another AI, and lets them take it back", () =>
    Effect.gen(function* () {
      const { board, groupId } = yield* confirmedPlan("to-an-ai");
      // 赵 offers no AI of his own, but can still hand his task to someone else's.
      const task = yield* board.createTask(groupId, {
        title: "Write the notes",
        details: "",
        acceptanceCriteria: [],
        assignee: { type: "member", memberId: ZHAO },
        requestedBy: OWNER,
        sourceMessageId: null,
      });
      const handTo = (memberId: LanGroupMemberId, ai: LanGroupAiRef, aiModel: unknown = null) =>
        board.handleCommand(caller(groupId, memberId), {
          type: "task.handToAi",
          taskId: task.id,
          ai,
          aiModel: aiModel as never,
        });
      const xiaowangAi = { type: "member-ai", memberId: XIAOWANG } as const;
      const notMine = yield* Effect.flip(handTo(LISI, { type: "group-ai" }));
      assert.strictEqual(notMine.code, "forbidden");
      // Only his own machine knows its models.
      const theirModel = yield* Effect.flip(
        handTo(ZHAO, xiaowangAi, { instanceId: "codex", model: "gpt-5" }),
      );
      assert.strictEqual(theirModel.code, "invalid");
      const noSuchAi = yield* Effect.flip(handTo(ZHAO, { type: "member-ai", memberId: ZHAO }));
      assert.strictEqual(noSuchAi.code, "invalid");

      yield* handTo(ZHAO, xiaowangAi);
      const handed = yield* board.getTask(groupId, task.id);
      assert.deepStrictEqual(handed.assignee, xiaowangAi);
      assert.strictEqual(handed.handedOnBy, ZHAO);
      assert.strictEqual(handed.requestedBy, OWNER);
      assert.strictEqual(yield* board.roundRequester(groupId, task.id), ZHAO);

      const edit = (fields: LanGroupTaskEdit, job = { offered: true, accepted: false }) =>
        board.changeTask(caller(groupId, ZHAO), task.id, { kind: "update", fields }, job);
      // He may only move it between AIs or take it back, not rewrite it or give it to someone.
      assert.strictEqual((yield* Effect.flip(edit({ title: "Other notes" }))).code, "forbidden");
      const toLisi = yield* Effect.flip(edit({ assignee: { type: "member", memberId: LISI } }));
      assert.strictEqual(toLisi.code, "forbidden");
      const taken = yield* Effect.flip(
        edit({ assignee: { type: "member", memberId: ZHAO } }, { offered: true, accepted: true }),
      );
      assert.strictEqual(taken.code, "conflict");
      const toGroupAi = yield* edit({ assignee: { type: "group-ai" } });
      assert.deepStrictEqual(toGroupAi.assignee, { type: "group-ai" });
      assert.strictEqual(toGroupAi.handedOnBy, ZHAO);
      // The group AI declined, or never took it: the offer is withdrawn as the next round.
      const back = yield* edit({ assignee: { type: "member", memberId: ZHAO } });
      assert.deepStrictEqual(back.assignee, { type: "member", memberId: ZHAO });
      assert.isNull(back.handedOnBy ?? null);
      assert.strictEqual(back.round, toGroupAi.round + 1);
      // Back with him, the task is his to hand on again, not to edit.
      const again = yield* Effect.flip(edit({ assignee: { type: "group-ai" } }));
      assert.strictEqual(again.code, "forbidden");
    }),
  );

  it.effect("waits for a person to retry a failed round, once", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("retry");
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.complete",
        taskId: idOf("fields"),
      });
      yield* board.applyProgress(groupId, idOf("export"), progress(0, "started"));
      const failed = yield* board.applyProgress(
        groupId,
        idOf("export"),
        progress(0, "failed", { branch: "lan/export" }),
      );
      assert.strictEqual(failed.column, "todo");
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), []);

      const retry = (memberId: LanGroupMemberId, expectedRound: number) =>
        board.handleCommand(caller(groupId, memberId), {
          type: "task.retry",
          taskId: idOf("export"),
          expectedRound,
        });
      // The group AI's owner is the group owner; 李四 neither asked for it nor runs it.
      const stranger = yield* Effect.flip(retry(LISI, 0));
      assert.strictEqual(stranger.code, "forbidden");
      const notThisRound = yield* Effect.flip(retry(OWNER, 1));
      assert.strictEqual(notThisRound.code, "conflict");
      yield* retry(OWNER, 0);
      const retried = yield* board.getTask(groupId, idOf("export"));
      assert.strictEqual(retried.round, 1);
      assert.strictEqual(retried.roundKind, "retry");
      assert.strictEqual(retried.progress?.stage, "offered");
      assert.strictEqual(retried.progress?.branch, "lan/export");
      assert.strictEqual(yield* board.roundRequester(groupId, retried.id), OWNER);
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["export"]);
      // A second click on the same failure finds it retried already.
      const twice = yield* Effect.flip(retry(OWNER, 0));
      assert.strictEqual(twice.code, "conflict");
      // A late report of the failed round changes nothing.
      const late = yield* board.applyProgress(groupId, idOf("export"), progress(0, "failed"));
      assert.strictEqual(late.progress?.stage, "offered");
      const notFailed = yield* Effect.flip(retry(OWNER, 1));
      assert.strictEqual(notFailed.code, "conflict");

      // Someone's AI: its owner may retry it too.
      yield* board.applyProgress(groupId, idOf("export"), progress(1, "awaiting-review"));
      yield* board.applyProgress(groupId, idOf("tests"), progress(0, "failed"));
      yield* board.handleCommand(caller(groupId, LISI), {
        type: "task.retry",
        taskId: idOf("tests"),
        expectedRound: 0,
      });
      assert.strictEqual(yield* board.roundRequester(groupId, idOf("tests")), LISI);
      assert.isNull(yield* board.roundRequester(groupId, idOf("release")));
    }),
  );

  it.effect("retries or removes a declined round, by the same people as a failed one", () =>
    Effect.gen(function* () {
      const { board, groupId } = yield* confirmedPlan("declined");
      const side = (title: string) =>
        board.createTask(groupId, {
          title,
          details: "",
          acceptanceCriteria: [],
          assignee: { type: "member-ai", memberId: LISI },
          requestedBy: XIAOWANG,
          sourceMessageId: null,
        });
      const again = yield* side("Try a faster writer");
      yield* board.applyProgress(groupId, again.id, progress(0, "declined"));
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), []);
      const stranger = yield* Effect.flip(
        board.handleCommand(caller(groupId, ZHAO), {
          type: "task.retry",
          taskId: again.id,
          expectedRound: 0,
        }),
      );
      assert.strictEqual(stranger.code, "forbidden");
      // The person who asked offers it again; the AI's owner is asked under the usual rules.
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.retry",
        taskId: again.id,
        expectedRound: 0,
      });
      const retried = yield* board.getTask(groupId, again.id);
      assert.deepStrictEqual([retried.round, retried.roundKind], [1, "retry"]);
      assert.include(readyTitles(yield* board.readyAiTasks(groupId)), "Try a faster writer");

      const gone = yield* side("Try a smaller sheet");
      yield* board.applyProgress(groupId, gone.id, progress(0, "declined"));
      const notRequester = yield* Effect.flip(
        board.handleCommand(caller(groupId, LISI), { type: "task.remove", taskId: gone.id }),
      );
      assert.strictEqual(notRequester.code, "forbidden");
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.remove",
        taskId: gone.id,
      });
      assert.isNotNull((yield* board.getTask(groupId, gone.id)).archivedAt);
    }),
  );

  it.effect("removes a failed task nothing waits on, and never counts it as done", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("remove");
      const remove = (memberId: LanGroupMemberId, taskId: LanGroupTaskId) =>
        board.handleCommand(caller(groupId, memberId), { type: "task.remove", taskId });
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.complete",
        taskId: idOf("fields"),
      });
      const notFailed = yield* Effect.flip(remove(OWNER, idOf("export")));
      assert.strictEqual(notFailed.code, "conflict");
      yield* board.applyProgress(groupId, idOf("export"), progress(0, "failed"));
      // "tests" waits on it.
      const waitedOn = yield* Effect.flip(remove(OWNER, idOf("export")));
      assert.strictEqual(waitedOn.code, "conflict");
      assert.include(waitedOn.message, "Task tests");

      const side = yield* board.createTask(groupId, {
        title: "Try a faster writer",
        details: "",
        acceptanceCriteria: [],
        assignee: { type: "member-ai", memberId: LISI },
        requestedBy: XIAOWANG,
        sourceMessageId: null,
      });
      yield* board.applyProgress(groupId, side.id, progress(0, "failed"));
      const notRequester = yield* Effect.flip(remove(LISI, side.id));
      assert.strictEqual(notRequester.code, "forbidden");
      yield* remove(XIAOWANG, side.id);
      const removed = yield* board.getTask(groupId, side.id);
      assert.isNotNull(removed.archivedAt);
      assert.notStrictEqual(removed.column, "done");
      // Removing again only sends it out again; retrying a removed task is refused.
      yield* remove(OWNER, side.id);
      const retry = yield* Effect.flip(
        board.handleCommand(caller(groupId, XIAOWANG), {
          type: "task.retry",
          taskId: side.id,
          expectedRound: 0,
        }),
      );
      assert.strictEqual(retry.code, "conflict");
      // Nothing can come to wait on it either.
      const waitOnRemoved = yield* Effect.flip(
        board.handleCommand(caller(groupId, XIAOWANG), {
          type: "task.create",
          title: "After it",
          details: "",
          acceptanceCriteria: [],
          assignee: { type: "group-ai" },
          waitsOn: [side.id],
        }),
      );
      assert.strictEqual(waitOnRemoved.code, "invalid");
      assert.notInclude(
        (yield* board.readyAiTasks(groupId)).map((task) => task.id),
        side.id,
      );
    }),
  );

  it.effect("lets its requester or the owner edit a task until it starts, or after it failed", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-edit");
      const side = yield* board.createTask(groupId, {
        title: "Try a faster writer",
        details: "",
        acceptanceCriteria: [],
        assignee: { type: "member-ai", memberId: LISI },
        requestedBy: XIAOWANG,
        sourceMessageId: null,
      });
      const notOffered = { offered: false, accepted: false };
      const open = { offered: true, accepted: false };
      const edit = (
        memberId: LanGroupMemberId,
        fields: Extract<LanGroupTaskChange, { kind: "update" }>,
        job = notOffered,
      ) => board.changeTask(caller(groupId, memberId), side.id, fields, job);
      const retitle = (title: string) => ({ kind: "update" as const, fields: { title } });

      const stranger = yield* Effect.flip(edit(LISI, retitle("x")));
      assert.strictEqual(stranger.code, "forbidden");
      const before = published.length;
      const edited = yield* edit(XIAOWANG, {
        kind: "update",
        fields: {
          title: " Faster writer ",
          details: "Use a streaming writer.",
          acceptanceCriteria: ["1 GB in a minute"],
        },
      });
      assert.strictEqual(edited.title, "Faster writer");
      assert.strictEqual(edited.details, "Use a streaming writer.");
      assert.deepStrictEqual(edited.acceptanceCriteria, ["1 GB in a minute"]);
      assert.strictEqual(edited.round, 0);
      assert.isTrue(
        published
          .slice(before)
          .some(
            ({ event }) => event.type === "task.upserted" && event.task.title === "Faster writer",
          ),
      );
      assert.strictEqual(
        (yield* board.getTask(groupId, side.id)).details,
        "Use a streaming writer.",
      );
      // Nothing changes, nothing moves on.
      assert.strictEqual((yield* edit(OWNER, retitle("Faster writer"), open)).round, 0);

      // Offered and not taken: the next round goes out with the new content.
      assert.strictEqual((yield* edit(OWNER, retitle("Faster writer v2"), open)).round, 1);
      yield* board.applyProgress(groupId, side.id, progress(1, "waiting-approval"));
      const reoffered = yield* edit(
        OWNER,
        { kind: "update", fields: { assignee: { type: "group-ai" } } },
        open,
      );
      assert.strictEqual(reoffered.round, 2);
      assert.deepStrictEqual(reoffered.assignee, { type: "group-ai" });
      assert.strictEqual(reoffered.progress?.round, 2);
      assert.strictEqual(reoffered.progress?.stage, "offered");
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["Faster writer v2"]);
      // No AI of ZHAO's to give it to.
      const noAi = yield* Effect.flip(
        edit(OWNER, {
          kind: "update",
          fields: { assignee: { type: "member-ai", memberId: ZHAO } },
        }),
      );
      assert.strictEqual(noAi.code, "invalid");

      // Taken by its AI, or under way: no more changes.
      const accepted = yield* Effect.flip(
        edit(OWNER, retitle("x"), { offered: true, accepted: true }),
      );
      assert.strictEqual(accepted.code, "conflict");
      yield* board.applyProgress(groupId, side.id, progress(2, "started"));
      const started = yield* Effect.flip(edit(OWNER, retitle("x")));
      assert.strictEqual(started.code, "conflict");

      // Failed: what it says may change, who it is for may not.
      yield* board.applyProgress(groupId, side.id, progress(2, "failed"));
      const fixed = yield* edit(XIAOWANG, retitle("Faster writer, smaller batches"), {
        offered: true,
        accepted: true,
      });
      assert.strictEqual(fixed.title, "Faster writer, smaller batches");
      assert.strictEqual(fixed.round, 2);
      const reassign = yield* Effect.flip(
        edit(XIAOWANG, {
          kind: "update",
          fields: { assignee: { type: "member", memberId: LISI } },
        }),
      );
      assert.strictEqual(reassign.code, "conflict");
      assert.include(reassign.message, "before it starts");

      // Done is done.
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.retry",
        taskId: side.id,
        expectedRound: 2,
      });
      yield* board.applyProgress(groupId, side.id, progress(3, "awaiting-review"));
      const done = yield* Effect.flip(edit(OWNER, retitle("x")));
      assert.strictEqual(done.code, "conflict");
    }),
  );

  it.effect("makes the one who changes a task the one who asks for its next round", () =>
    Effect.gen(function* () {
      const { board, groupId } = yield* confirmedPlan("edit-requester");
      // 小王's own to-do; the owner turns it into a job for 小王's AI.
      const own = yield* board.createTask(groupId, {
        title: "Tidy the export folder",
        details: "",
        acceptanceCriteria: [],
        assignee: { type: "member", memberId: XIAOWANG },
        requestedBy: XIAOWANG,
        sourceMessageId: null,
      });
      assert.isNull(yield* board.roundRequester(groupId, own.id));
      const toAi = yield* board.changeTask(
        caller(groupId, OWNER),
        own.id,
        {
          kind: "update",
          fields: {
            title: "Rewrite the exporter",
            assignee: { type: "member-ai", memberId: XIAOWANG },
          },
        },
        { offered: false, accepted: false },
      );
      // The task stays 小王's, but 小王's AI is asked by the owner, under 小王's rules for him.
      assert.strictEqual(toAi.requestedBy, XIAOWANG);
      assert.strictEqual(yield* board.roundRequester(groupId, own.id), OWNER);
    }),
  );

  it.effect("lets the work a deleted review checked be done without it", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("delete-review", [
        work("fields", { type: "member", memberId: XIAOWANG }),
        work("tests", { type: "member-ai", memberId: LISI }),
        { ...review("check", ["tests"]), waitsOn: ["tests", "fields"] },
      ]);
      const tests = yield* board.applyProgress(
        groupId,
        idOf("tests"),
        progress(0, "awaiting-review"),
      );
      assert.strictEqual(tests.column, "review");
      // The review still waits on 小王's fields, so it has not started and can go.
      yield* board.changeTask(
        caller(groupId, OWNER),
        idOf("check"),
        { kind: "delete" },
        { offered: false, accepted: false },
      );
      const after = yield* board.getTask(groupId, idOf("tests"));
      assert.strictEqual(after.column, "done");
      assert.isNotNull(after.completedAt);
    }),
  );

  it.effect("gives a draft's work the files its asker sent with the message", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-draft-files");
      const draft = yield* board.createDraft(groupId, {
        title: "Fix the export",
        requestedBy: OWNER,
        sourceMessageId: "msg-plan" as LanGroupMessageId,
        tasks: [work("fix", { type: "group-ai" }), review("check", ["fix"])],
      });
      yield* board.handleCommand(caller(groupId, OWNER), {
        type: "draft.confirm",
        draftId: draft.id,
      });
      const { tasks } = yield* board.snapshot(groupId);
      assert.deepStrictEqual(
        tasks.map((task) => [task.title, task.attachments?.map((file) => file.id)]),
        [
          ["Task fix", [SHEET.id]],
          ["Task check", []],
        ],
      );
    }),
  );

  it.effect("keeps a review with a person when it is edited", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("edit-review");
      const toAi = yield* Effect.flip(
        board.changeTask(
          caller(groupId, OWNER),
          idOf("check"),
          { kind: "update", fields: { assignee: { type: "group-ai" } } },
          { offered: false, accepted: false },
        ),
      );
      assert.strictEqual(toAi.code, "invalid");
      const toXiaowang = yield* board.changeTask(
        caller(groupId, OWNER),
        idOf("check"),
        { kind: "update", fields: { assignee: { type: "member", memberId: XIAOWANG } } },
        { offered: false, accepted: false },
      );
      assert.deepStrictEqual(toXiaowang.assignee, { type: "member", memberId: XIAOWANG });
    }),
  );

  it.effect("deletes a task nothing waits on, names those that do, never counts it done", () =>
    Effect.gen(function* () {
      const { board, groupId, idOf } = yield* confirmedPlan("delete");
      const notStarted = { offered: false, accepted: false };
      const remove = (memberId: LanGroupMemberId, ref: string) =>
        board.changeTask(caller(groupId, memberId), idOf(ref), { kind: "delete" }, notStarted);

      const waitedOn = yield* Effect.flip(remove(OWNER, "export"));
      assert.strictEqual(waitedOn.code, "conflict");
      assert.include(waitedOn.message, '"Task tests" waits on this task');
      // The review both waits on and checks the tests.
      const reviewed = yield* Effect.flip(remove(OWNER, "tests"));
      assert.include(reviewed.message, '"Task check"');
      // The owner asked for these tasks; 李四 did not.
      assert.strictEqual((yield* Effect.flip(remove(LISI, "release"))).code, "forbidden");

      const before = published.length;
      const deleted = yield* remove(OWNER, "release");
      assert.isNotNull(deleted.archivedAt);
      assert.notStrictEqual(deleted.column, "done");
      assert.isTrue(
        published
          .slice(before)
          .some(({ event }) => event.type === "task.upserted" && event.task.archivedAt != null),
      );
      // Deleting again only sends it out again; it can no longer change or be waited on.
      yield* remove(OWNER, "release");
      const edit = yield* Effect.flip(
        board.changeTask(
          caller(groupId, OWNER),
          idOf("release"),
          { kind: "update", fields: { title: "x" } },
          notStarted,
        ),
      );
      assert.strictEqual(edit.code, "conflict");
      // With release gone, nothing waits on the review any more.
      yield* remove(OWNER, "check");
      yield* remove(OWNER, "tests");
      yield* board.handleCommand(caller(groupId, XIAOWANG), {
        type: "task.complete",
        taskId: idOf("fields"),
      });
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), ["export"]);
      const started = yield* board.applyProgress(groupId, idOf("export"), progress(0, "started"));
      assert.strictEqual(started.column, "doing");
      assert.strictEqual((yield* Effect.flip(remove(OWNER, "export"))).code, "conflict");
    }),
  );

  it.effect("lets a running AI hand out work within the chain's limits", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-delegate");
      const root = yield* board.createTask(groupId, {
        title: "Export to Excel",
        details: "",
        acceptanceCriteria: [],
        assignee: { type: "group-ai" },
        requestedBy: XIAOWANG,
        sourceMessageId: null,
        attachments: [SHEET],
      });
      const delegate = (
        parent: LanGroupTask,
        callId: string,
        assignee: LanGroupDraftTask["assignee"],
        fields: Partial<Extract<LanGroupBoardCommand, { type: "job.delegate" }>> = {},
      ) =>
        board
          .handleCommand(caller(groupId, OWNER), {
            type: "job.delegate",
            parentJobId: lanGroupJobId(parent.id, parent.round),
            callId,
            assignee,
            title: `Part ${callId}`,
            details: "",
            acceptanceCriteria: [],
            afterParent: false,
            ...fields,
          })
          .pipe(Effect.flatMap((result) => board.getTask(groupId, result.taskIds![0]!)));
      const running = (task: LanGroupTask) =>
        board.applyProgress(groupId, task.id, progress(task.round, "started"));

      const notRunning = yield* Effect.flip(delegate(root, "c0", { type: "group-ai" }));
      assert.strictEqual(notRunning.code, "conflict");
      yield* running(root);

      const tests = yield* delegate(
        root,
        "c1",
        { type: "member-ai", memberId: LISI },
        { afterParent: true, attachmentIds: [SHEET.id] },
      );
      assert.deepStrictEqual(tests.origin, {
        dispatchedBy: { type: "group-ai" },
        parentTaskId: root.id,
        rootTaskId: root.id,
        depth: 1,
      });
      assert.strictEqual(tests.requestedBy, XIAOWANG);
      assert.deepStrictEqual(tests.waitsOn, [root.id]);
      assert.deepStrictEqual(tests.attachments, [SHEET]);
      // The same tool call again finds the task it made.
      const again = yield* delegate(root, "c1", { type: "member-ai", memberId: LISI });
      assert.strictEqual(again.id, tests.id);
      const notItsFile = yield* Effect.flip(
        delegate(
          root,
          "c-file",
          { type: "member", memberId: LISI },
          { attachmentIds: ["att-other" as never] },
        ),
      );
      assert.strictEqual(notItsFile.code, "invalid");

      // Never back to an AI up the chain, and at most three levels down.
      yield* running(tests);
      const back = yield* Effect.flip(delegate(tests, "c2", { type: "group-ai" }));
      assert.strictEqual(back.code, "conflict");
      assert.include(back.message, "chain");
      const second = yield* delegate(tests, "c3", { type: "member-ai", memberId: XIAOWANG });
      assert.strictEqual(second.origin?.depth, 2);
      assert.strictEqual(second.origin?.rootTaskId, root.id);
      assert.deepStrictEqual(second.origin?.dispatchedBy, { type: "member-ai", memberId: LISI });
      assert.strictEqual(second.requestedBy, XIAOWANG);
      yield* running(second);
      const third = yield* delegate(second, "c4", { type: "member-ai", memberId: OWNER });
      assert.strictEqual(third.origin?.depth, 3);
      yield* running(third);
      const tooDeep = yield* Effect.flip(delegate(third, "c5", { type: "member", memberId: LISI }));
      assert.strictEqual(tooDeep.code, "conflict");
      assert.include(tooDeep.message, "levels");

      // Eight tasks per root: two racing for the last place, one gets it.
      for (const callId of ["p1", "p2", "p3", "p4"]) {
        yield* delegate(root, callId, { type: "member", memberId: LISI });
      }
      const handedOut = (yield* board.snapshot(groupId)).tasks.filter(
        (task) => task.origin?.rootTaskId === root.id,
      );
      assert.strictEqual(handedOut.length, 7);
      const racing = yield* Effect.all(
        [
          Effect.exit(delegate(root, "last-a", { type: "member", memberId: LISI })),
          Effect.exit(delegate(root, "last-b", { type: "member", memberId: XIAOWANG })),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(racing.map((exit) => exit._tag).toSorted(), ["Failure", "Success"]);
      const full = yield* Effect.flip(delegate(root, "p9", { type: "member", memberId: LISI }));
      assert.strictEqual(full.code, "conflict");
      // The parent's round moved on: its old job hands out nothing.
      yield* board.applyProgress(groupId, root.id, progress(0, "awaiting-review"));
      const finished = yield* Effect.flip(delegate(root, "late", { type: "group-ai" }));
      assert.strictEqual(finished.code, "conflict");
    }),
  );

  it.effect("puts a work plan on the board in one go, in order or at once", () =>
    Effect.gen(function* () {
      const board = yield* LanGroupBoard;
      const groupId = LanGroupId.make("group-plan");
      const steps = [
        { assignee: { type: "group-ai" as const }, title: "Change the export", details: "" },
        {
          assignee: { type: "member-ai" as const, memberId: LISI },
          title: "Add the tests",
          details: "Empty data too.",
        },
        { assignee: { type: "member" as const, memberId: XIAOWANG }, title: "Try it", details: "" },
      ];
      const sourceMessageId = "msg-plan" as LanGroupMessageId;
      const ordered = yield* board.createWorkPlan(groupId, {
        plan: { mode: "sequential", steps },
        requestedBy: OWNER,
        sourceMessageId,
        attachments: [SHEET],
      });
      assert.deepStrictEqual(
        ordered.map((task) => task.title),
        ["Change the export", "Add the tests", "Try it"],
      );
      assert.deepStrictEqual(
        ordered.map((task) => task.waitsOn),
        [[], [ordered[0]!.id], [ordered[1]!.id]],
      );
      assert.isTrue(ordered.every((task) => task.sourceMessageId === sourceMessageId));
      assert.isTrue(ordered.every((task) => task.attachments?.[0]?.id === SHEET.id));
      assert.deepStrictEqual(readyTitles(yield* board.readyAiTasks(groupId)), [
        "Change the export",
      ]);

      const together = yield* board.createWorkPlan(groupId, {
        plan: { mode: "parallel", steps: steps.slice(0, 2) },
        requestedBy: OWNER,
        sourceMessageId,
        attachments: [],
      });
      assert.isTrue(together.every((task) => task.waitsOn.length === 0));

      const before = (yield* board.snapshot(groupId)).tasks.length;
      // Only files its sender sent with that very message go with it.
      for (const source of [
        { requestedBy: XIAOWANG, sourceMessageId },
        { requestedBy: OWNER, sourceMessageId: "msg-other" as LanGroupMessageId },
      ]) {
        const notTheirs = yield* Effect.flip(
          board.createWorkPlan(groupId, {
            plan: { mode: "parallel", steps: steps.slice(0, 1) },
            ...source,
            attachments: [SHEET],
          }),
        );
        assert.strictEqual(notTheirs.code, "invalid");
        assert.include(notTheirs.message, "files its sender sent with the message");
      }
      const refused = yield* Effect.flip(
        board.createWorkPlan(groupId, {
          plan: {
            mode: "sequential",
            steps: [
              ...steps,
              { assignee: { type: "member-ai", memberId: ZHAO }, title: "Last", details: "" },
            ],
          },
          requestedBy: OWNER,
          sourceMessageId,
          attachments: [],
        }),
      );
      assert.strictEqual(refused.code, "invalid");
      assert.strictEqual((yield* board.snapshot(groupId)).tasks.length, before);
    }),
  );
});

it.effect("marks later rounds of a round-1 board as sent back when it adds round kinds", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The board as round 1 left it, with a task a review sent back once.
    yield* sql`
      CREATE TABLE lan_group_tasks (
        task_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, requirement TEXT, draft_id TEXT,
        title TEXT NOT NULL, details TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '[]', kind TEXT NOT NULL,
        assignee TEXT NOT NULL, waits_on TEXT NOT NULL DEFAULT '[]',
        reviews TEXT NOT NULL DEFAULT '[]', column_key TEXT NOT NULL,
        requested_by TEXT NOT NULL, round_no INTEGER NOT NULL DEFAULT 0, return_reason TEXT,
        progress TEXT, source_message_id TEXT, created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, completed_at TEXT
      )
    `;
    for (const [taskId, round] of [
      ["task-first", 0],
      ["task-returned", 1],
    ] as const) {
      yield* sql`
        INSERT INTO lan_group_tasks
          (task_id, group_id, title, kind, assignee, column_key, requested_by, round_no,
            created_at, updated_at)
        VALUES (${taskId}, 'group-old', 'Old task', 'work', '{"type":"group-ai"}', 'todo',
          ${OWNER}, ${round}, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
      `;
    }
    const kinds = sql<{ task_id: string; round_kind: string }>`
      SELECT task_id, round_kind FROM lan_group_tasks ORDER BY task_id
    `.pipe(Effect.map((rows) => rows.map((row) => [row.task_id, row.round_kind])));
    yield* ensureLanGroupBoardSchema;
    assert.deepStrictEqual(yield* kinds, [
      ["task-first", "first"],
      ["task-returned", "returned"],
    ]);
    // Once the board has round kinds, starting again leaves them as they are.
    yield* sql`UPDATE lan_group_tasks SET round_kind = 'retry' WHERE task_id = 'task-returned'`;
    yield* ensureLanGroupBoardSchema;
    assert.deepStrictEqual(yield* kinds, [
      ["task-first", "first"],
      ["task-returned", "retry"],
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
