import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type BoardCard,
  BoardCardId,
  type BoardTaskStep,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BoardAutoAdvanceReactor from "./BoardAutoAdvanceReactor.ts";
import { autoAdvanceReady, stalledTasks, taskWorkspacePlan } from "./BoardAutoAdvanceReactor.ts";
import { ensureBoardSchema } from "./boardSchema.ts";
import * as BoardService from "./BoardService.ts";

const agent = ThreadId.make("thread:agent");
const helper = ThreadId.make("thread:helper");
const deleted = ThreadId.make("thread:deleted");

type Activity = "working" | "waiting" | "idle";
const activity: Record<string, Activity> = { [agent]: "idle", [helper]: "idle" };

const shellFor = (threadId: ThreadId): OrchestrationV2ThreadShell => {
  const base = liveThreadShell(threadId);
  switch (activity[threadId]) {
    case "working":
      return {
        ...base,
        status: "running",
        activeRunId: "run:1" as never,
        pendingRuntimeRequest: null,
      };
    case "waiting":
      return { ...base, status: "completed", activeRunId: null, pendingRuntimeRequest: null };
    default:
      return { ...base, status: "idle", activeRunId: null, pendingRuntimeRequest: null };
  }
};

const layer = BoardService.layer.pipe(
  Layer.provide(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: (threadId) =>
        Effect.sync(() => (threadId in activity ? shellFor(threadId) : null)),
    }),
  ),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(NodeServices.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const seedThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [threadId, deletedAt] of [
    [agent, null],
    [helper, null],
    [deleted, "2026-01-02T00:00:00.000Z"],
  ] as const) {
    yield* sql`
      INSERT OR IGNORE INTO orchestration_v2_projection_threads ${sql.insert({
        thread_id: threadId,
        project_id: "project:test",
        title: threadId,
        default_provider: "codex",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        deleted_at: deletedAt,
        payload_json: "{}",
      })}
    `;
  }
});

const cardId = (name: string) => BoardCardId.make(`card:${name}`);

it.layer(layer)("BoardService", (it) => {
  it.effect("keeps notes, moves and orders cards, and archives before deleting", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      yield* board.mutate({
        type: "card.create",
        cardId: cardId("a"),
        title: "Send the installer",
      });
      yield* board.mutate({
        type: "card.create",
        cardId: cardId("b"),
        title: "Check Gemini sign-in",
        details: "- [ ] Google\n- [x] API key",
        dueDate: "2026-11-26",
        pinned: true,
      });
      yield* board.mutate({
        type: "card.move",
        cardId: cardId("a"),
        column: "done",
        orderedCardIds: [cardId("a")],
      });
      let result = yield* board.list();
      const sent = result.cards.find((card) => card.id === cardId("a"));
      assert.strictEqual(sent?.column, "done");
      assert.notStrictEqual(sent?.completedAt, null);
      assert.strictEqual(sent?.sortOrder, 0);
      const gemini = result.cards.find((card) => card.id === cardId("b"));
      assert.deepStrictEqual(
        [gemini?.column, gemini?.pinned, gemini?.dueDate],
        ["todo", true, "2026-11-26"],
      );

      // Leaving done clears its finish time and its place there.
      yield* board.mutate({ type: "card.move", cardId: cardId("a"), column: "review" });
      yield* board.mutate({
        type: "card.update",
        cardId: cardId("a"),
        dueDate: null,
        title: "Send it",
      });
      result = yield* board.list();
      const moved = result.cards.find((card) => card.id === cardId("a"));
      assert.deepStrictEqual(
        [moved?.column, moved?.completedAt, moved?.sortOrder, moved?.title],
        ["review", null, null, "Send it"],
      );

      const refused = yield* board
        .mutate({ type: "card.delete", cardId: cardId("a") })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "BoardError");
      yield* board.mutate({ type: "card.archive", cardId: cardId("a") });
      yield* board.mutate({ type: "card.delete", cardId: cardId("a") });
      result = yield* board.list();
      assert.deepStrictEqual(
        result.cards.map((card) => card.id),
        [cardId("b")],
      );
    }),
  );

  it.effect("moves a card with its threads and keeps each thread on one card", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      yield* board.mutate({ type: "card.create", cardId: cardId("work"), title: "Merge main" });
      yield* board.mutate({ type: "card.create", cardId: cardId("other"), title: "Other" });
      const column = (id: BoardCardId) =>
        board.list().pipe(Effect.map((r) => r.cards.find((card) => card.id === id)?.column));

      // A thread that already stopped does not drag its card along when attached.
      activity[agent] = "waiting";
      yield* board.mutate({ type: "card.attachThread", cardId: cardId("work"), threadId: agent });
      assert.strictEqual(yield* column(cardId("work")), "todo");

      activity[agent] = "working";
      yield* board.syncThread(agent);
      assert.strictEqual(yield* column(cardId("work")), "doing");

      // Another working thread keeps it in doing after the first stops.
      activity[helper] = "working";
      yield* board.mutate({ type: "card.attachThread", cardId: cardId("work"), threadId: helper });
      activity[agent] = "waiting";
      yield* board.syncThread(agent);
      assert.strictEqual(yield* column(cardId("work")), "doing");
      activity[helper] = "waiting";
      yield* board.syncThread(helper);
      assert.strictEqual(yield* column(cardId("work")), "review");

      // Done is the user's call.
      yield* board.mutate({ type: "card.move", cardId: cardId("work"), column: "done" });
      activity[agent] = "working";
      yield* board.syncThread(agent);
      assert.strictEqual(yield* column(cardId("work")), "done");

      // Attaching elsewhere moves the thread; deleted threads never show.
      yield* board.mutate({ type: "card.attachThread", cardId: cardId("other"), threadId: helper });
      yield* board.mutate({
        type: "card.attachThread",
        cardId: cardId("other"),
        threadId: deleted,
      });
      const result = yield* board.list();
      assert.deepStrictEqual(result.cards.find((card) => card.id === cardId("work"))?.threadIds, [
        agent,
      ]);
      assert.deepStrictEqual(result.cards.find((card) => card.id === cardId("other"))?.threadIds, [
        helper,
      ]);
      assert.strictEqual((yield* board.cardForThread(helper))?.id, cardId("other"));

      // Off, threads leave cards alone.
      yield* board.mutate({ type: "board.setAutoFlow", enabled: false });
      activity[helper] = "working";
      yield* board.syncThread(helper);
      assert.strictEqual(yield* column(cardId("other")), "todo");
      assert.strictEqual((yield* board.list()).autoFlow, false);
    }),
  );
});

it.layer(layer)("BoardService requirements and tasks", (it) => {
  it.effect("rolls a requirement up from its tasks and keeps their summaries", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      const find = (id: BoardCardId) =>
        board.list().pipe(Effect.map((r) => r.cards.find((card) => card.id === id)));
      yield* board.mutate({ type: "card.create", cardId: cardId("pay"), title: "Take payments" });
      yield* board.mutate({
        type: "card.create",
        cardId: cardId("design"),
        title: "Design doc",
        parentCardId: cardId("pay"),
      });
      yield* board.mutate({
        type: "card.create",
        cardId: cardId("form"),
        title: "Payment form",
        parentCardId: cardId("pay"),
        blockedBy: [cardId("design")],
        acceptance: "- [ ] Card errors show inline",
      });
      const form = yield* find(cardId("form"));
      assert.deepStrictEqual(
        [form?.parentCardId, form?.blockedBy, form?.executor, form?.acceptance],
        [cardId("pay"), [cardId("design")], "agent", "- [ ] Card errors show inline"],
      );

      // Two levels only, and no circles.
      const nested = yield* board
        .mutate({
          type: "card.create",
          cardId: cardId("deeper"),
          title: "Too deep",
          parentCardId: cardId("form"),
        })
        .pipe(Effect.flip);
      assert.strictEqual(nested._tag, "BoardError");
      const circle = yield* board
        .mutate({ type: "card.setDeps", cardId: cardId("design"), blockedBy: [cardId("form")] })
        .pipe(Effect.flip);
      assert.strictEqual(circle._tag, "BoardError");
      const acrossLevels = yield* board
        .mutate({ type: "card.setDeps", cardId: cardId("form"), blockedBy: [cardId("pay")] })
        .pipe(Effect.flip);
      assert.strictEqual(acrossLevels._tag, "BoardError");

      // A started task moves the requirement to doing; its threads no longer do.
      assert.strictEqual((yield* find(cardId("design")))?.startedAt, null);
      yield* board.mutate({ type: "card.move", cardId: cardId("design"), column: "doing" });
      assert.strictEqual((yield* find(cardId("pay")))?.column, "doing");
      // Both record when work began; the plan's start date is the user's.
      assert.isNotNull((yield* find(cardId("design")))?.startedAt);
      assert.isNotNull((yield* find(cardId("pay")))?.startedAt);
      yield* board.mutate({ type: "card.update", cardId: cardId("pay"), startDate: "2026-11-02" });
      assert.strictEqual((yield* find(cardId("pay")))?.startDate, "2026-11-02");
      activity[agent] = "waiting";
      yield* board.mutate({ type: "card.attachThread", cardId: cardId("pay"), threadId: agent });
      yield* board.syncThread(agent);
      assert.strictEqual((yield* find(cardId("pay")))?.column, "doing");

      yield* board.mutate({
        type: "card.complete",
        cardId: cardId("design"),
        summary: {
          headline: "Use the hosted payment element",
          did: "Wrote the design doc.",
          decisions: [{ decision: "Hosted element", reason: "No card data on our servers" }],
          openItems: "Refund flow",
        },
      });
      yield* board.mutate({ type: "card.complete", cardId: cardId("form") });
      const design = yield* find(cardId("design"));
      assert.deepStrictEqual(
        [design?.column, design?.summaryHeadline],
        ["done", "Use the hosted payment element"],
      );
      // Every task done waits for the user to accept the requirement.
      assert.strictEqual((yield* find(cardId("pay")))?.column, "review");

      yield* board.mutate({ type: "card.complete", cardId: cardId("pay") });
      const pay = yield* find(cardId("pay"));
      assert.deepStrictEqual([pay?.column, pay?.summaryHeadline], ["done", "Finished 2 tasks"]);
      const { summaries } = yield* board.cardSummaries(cardId("pay"));
      const gathered = summaries.find((summary) => summary.cardId === cardId("pay"));
      assert.strictEqual(gathered?.author, "system");
      assert.strictEqual(gathered?.kind, "requirement");
      assert.deepStrictEqual(gathered?.decisions, [
        { decision: "Hosted element", reason: "No card data on our servers" },
      ]);
      assert.include(gathered?.did ?? "", "Design doc: Use the hosted payment element");
      assert.include(gathered?.openItems ?? "", "Refund flow");
      // The requirement's view also carries each task's newest summary.
      assert.isTrue(summaries.some((summary) => summary.cardId === cardId("design")));
      // The decision is listed once, from the task, not again from the gathered summary.
      assert.deepStrictEqual(
        (yield* board.decisions()).decisions.map((entry) => [entry.cardId, entry.decision]),
        [[cardId("design"), "Hosted element"]],
      );

      // A new task reopens it.
      yield* board.mutate({
        type: "card.create",
        cardId: cardId("email"),
        title: "Receipt email",
        parentCardId: cardId("pay"),
        executor: "human",
      });
      assert.strictEqual((yield* find(cardId("pay")))?.column, "doing");

      // Archiving takes the tasks along, restoring brings them back, deleting removes them.
      yield* board.mutate({ type: "card.archive", cardId: cardId("pay") });
      assert.notStrictEqual((yield* find(cardId("email")))?.archivedAt, null);
      yield* board.mutate({ type: "card.restore", cardId: cardId("pay") });
      assert.strictEqual((yield* find(cardId("email")))?.archivedAt, null);
      yield* board.mutate({ type: "card.archive", cardId: cardId("pay") });
      yield* board.mutate({ type: "card.delete", cardId: cardId("pay") });
      assert.deepStrictEqual((yield* board.list()).cards, []);
    }),
  );
});

it.layer(layer)("BoardService plans and upgrades", (it) => {
  it.effect("keeps a proposed plan aside until the user takes it, and upgrades a lone card", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      const find = (id: BoardCardId) =>
        board.list().pipe(Effect.map((r) => r.cards.find((card) => card.id === id)));

      // A plan for new work is a draft: it starts nothing and moves nothing.
      const plan = yield* board.createDraftRequirement({
        title: "Ship search",
        projectId: null,
        threadId: helper,
      });
      const [index] = (yield* board.addTasks({
        requirementId: plan,
        tasks: [{ title: "Build the index" }],
        draft: true,
      })) as [BoardCardId];
      assert.deepStrictEqual(
        [(yield* find(plan))?.draft, (yield* find(index))?.draft, (yield* find(plan))?.column],
        [true, true, "todo"],
      );
      const refused = yield* board.startTask({ cardId: index, threadId: agent }).pipe(Effect.flip);
      assert.include(refused.message, "not confirmed");
      yield* board.mutate({ type: "plan.confirm", cardId: plan });
      assert.deepStrictEqual(
        [(yield* find(plan))?.draft, (yield* find(index))?.draft],
        [false, false],
      );

      // A plan carries each task's steps; a new one takes the last one's place, and a revision
      // of a plan the user already took is refused.
      const revised = yield* board.createDraftRequirement({
        title: "Go live",
        projectId: null,
        threadId: helper,
      });
      yield* board.addTasks({
        requirementId: revised,
        tasks: [{ title: "Check A" }, { title: "Check B" }, { title: "Approve" }],
        draft: true,
        replaceDrafts: true,
      });
      const [merge] = (yield* board.addTasks({
        requirementId: revised,
        tasks: [
          {
            title: "Merge the PR",
            acceptance: "Merged to main",
            steps: [{ text: "Open the PR", doneWhen: "PR is open" }, { text: "Wait for CI" }],
          },
        ],
        draft: true,
        replaceDrafts: "required",
      })) as [BoardCardId];
      const planned = (yield* board.list()).cards.filter((card) => card.parentCardId === revised);
      assert.deepStrictEqual(
        planned.map((card) => [card.title, card.steps]),
        [
          [
            "Merge the PR",
            [
              { text: "Open the PR", status: "pending", doneWhen: "PR is open" },
              { text: "Wait for CI", status: "pending" },
            ],
          ],
        ],
      );
      // The brief hands the planned steps to the thread that takes the task.
      const brief = yield* board.taskPrompt(merge);
      assert.include(
        brief,
        "Steps planned for it:\n1. Open the PR (done when: PR is open)\n2. Wait for CI",
      );
      // The user edits a planned task's steps before taking the plan.
      yield* board.mutate({
        type: "card.update",
        cardId: merge,
        steps: [
          { text: "Open the PR", status: "pending", doneWhen: "PR is open" },
          { text: "Merge", status: "pending", doneWhen: "On main" },
        ],
      });
      assert.deepStrictEqual(
        (yield* find(merge))?.steps.map((step) => step.text),
        ["Open the PR", "Merge"],
      );
      // A planned task can be removed before the plan is taken.
      const [dropped] = (yield* board.addTasks({
        requirementId: revised,
        tasks: [{ title: "Not needed" }],
        draft: true,
      })) as [BoardCardId];
      yield* board.mutate({ type: "card.delete", cardId: dropped });
      assert.isUndefined(yield* find(dropped));
      // A decision on a plan that changed since the user saw it is refused.
      const stale = yield* board
        .mutate({ type: "plan.confirm", cardId: revised, taskIds: [cardId("gone")] })
        .pipe(Effect.flip);
      assert.include(stale.message, "changed");
      yield* board.mutate({ type: "plan.confirm", cardId: revised, taskIds: [merge] });
      const late = yield* board
        .addTasks({
          requirementId: revised,
          tasks: [{ title: "Something else" }],
          draft: true,
          replaceDrafts: "required",
        })
        .pipe(Effect.flip);
      assert.include(late.message, "no longer waits");
      assert.strictEqual(
        (yield* board.list()).cards.filter((card) => card.parentCardId === revised).length,
        1,
      );

      // Turning a plan for an existing card down removes only the proposed tasks.
      yield* board.mutate({ type: "card.create", cardId: cardId("lone"), title: "Fix login" });
      yield* board.addTasks({
        requirementId: cardId("lone"),
        tasks: [{ title: "Maybe this" }],
        draft: true,
      });
      yield* board.mutate({ type: "plan.reject", cardId: cardId("lone") });
      const after = yield* board.list();
      assert.deepStrictEqual(
        after.cards.filter((card) => card.parentCardId === cardId("lone")),
        [],
      );
      assert.isDefined(yield* find(cardId("lone")));
      // A rejected draft requirement goes entirely.
      const other = yield* board.createDraftRequirement({
        title: "Not now",
        projectId: null,
        threadId: deleted,
      });
      yield* board.mutate({ type: "plan.reject", cardId: other });
      assert.isUndefined(yield* find(other));

      // A lone card with a thread and a summary becomes a requirement; its work is task one.
      yield* board.mutate({ type: "card.attachThread", cardId: cardId("lone"), threadId: agent });
      yield* board.mutate({ type: "card.move", cardId: cardId("lone"), column: "doing" });
      const first = yield* board.upgradeToRequirement(cardId("lone"));
      const task = yield* find(first);
      const lone = yield* find(cardId("lone"));
      assert.deepStrictEqual(
        [task?.title, task?.column, task?.threadIds, task?.parentCardId, lone?.threadIds],
        ["Fix login", "doing", [agent], cardId("lone"), []],
      );
      assert.strictEqual(lone?.column, "doing");
      const again = yield* board.upgradeToRequirement(cardId("lone")).pipe(Effect.flip);
      assert.include(again.message, "already has tasks");

      // A task an agent added can be taken back until it starts; the user's own cannot.
      const [extra, later] = (yield* board.addTasks({
        requirementId: cardId("lone"),
        tasks: [{ title: "Agent's idea" }, { title: "Another" }],
        addedBy: "agent",
        originCardId: first,
      })) as [BoardCardId, BoardCardId];
      assert.deepStrictEqual(
        [(yield* find(extra))?.addedByAgent, (yield* find(extra))?.originCardId],
        [true, first],
      );
      yield* board.mutate({ type: "card.undoAdd", cardId: extra });
      assert.isUndefined(yield* find(extra));
      yield* board.mutate({ type: "card.move", cardId: later, column: "doing" });
      const started = yield* board
        .mutate({ type: "card.undoAdd", cardId: later })
        .pipe(Effect.flip);
      assert.include(started.message, "has started");
      // Moved back, it still started once, and what it did stays.
      yield* board.mutate({ type: "card.move", cardId: later, column: "todo" });
      const movedBack = yield* board
        .mutate({ type: "card.undoAdd", cardId: later })
        .pipe(Effect.flip);
      assert.include(movedBack.message, "has started");
      const mine = yield* board.mutate({ type: "card.undoAdd", cardId: first }).pipe(Effect.flip);
      assert.include(mine.message, "an agent added");

      // Sent back from review, it is in progress again, and so is its requirement.
      yield* board.mutate({ type: "card.move", cardId: first, column: "review" });
      yield* board.mutate({ type: "card.sendBack", cardId: first, note: "Tests are missing" });
      assert.deepStrictEqual(
        [(yield* find(first))?.column, (yield* find(cardId("lone")))?.column],
        ["doing", "doing"],
      );
    }),
  );
});

it.layer(layer)("BoardService modules", (it) => {
  it.effect("groups cards in modules, each with the plan its work usually takes", () =>
    Effect.gen(function* () {
      const board = yield* BoardService.BoardService;
      yield* board.mutate({ type: "module.create", moduleId: "module:pay", name: "Payments" });
      yield* board.mutate({ type: "module.update", moduleId: "module:pay", template: "dev" });
      yield* board.mutate({ type: "card.create", cardId: cardId("stripe"), title: "Stripe" });
      yield* board.mutate({
        type: "card.update",
        cardId: cardId("stripe"),
        moduleId: "module:pay",
      });
      let result = yield* board.list();
      assert.deepStrictEqual(
        result.modules.map((module) => [
          module.id,
          module.name,
          module.template,
          module.archivedAt,
        ]),
        [["module:pay", "Payments", "dev", null]],
      );
      assert.strictEqual(
        result.cards.find((card) => card.id === cardId("stripe"))?.moduleId,
        "module:pay",
      );
      // Archived, it stays on its cards so restoring brings them back together.
      yield* board.mutate({ type: "module.archive", moduleId: "module:pay" });
      result = yield* board.list();
      assert.isNotNull(result.modules[0]?.archivedAt);
      assert.strictEqual(
        result.cards.find((card) => card.id === cardId("stripe"))?.moduleId,
        "module:pay",
      );
    }),
  );
});

it.layer(layer)("BoardService for agents", (it) => {
  it.effect("adds a plan's tasks at once, starts them in order, and briefs the next one", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      const find = (id: BoardCardId) =>
        board.list().pipe(Effect.map((r) => r.cards.find((card) => card.id === id)));
      yield* board.mutate({ type: "card.create", cardId: cardId("api"), title: "Public API" });
      yield* board.mutate({
        type: "card.create",
        cardId: cardId("existing"),
        title: "Ship it",
        parentCardId: cardId("api"),
      });

      // A later task may be named before it is listed; `blocks` puts an existing task behind.
      const [spec, build] = (yield* board.addTasks({
        requirementId: cardId("api"),
        tasks: [
          { ref: "spec", title: "Write the spec", acceptance: "Reviewed by the user" },
          { ref: "build", title: "Build it", waitsOn: ["spec"], blocks: [cardId("existing")] },
        ],
      })) as [BoardCardId, BoardCardId];
      assert.deepStrictEqual((yield* find(build))?.blockedBy, [spec]);
      assert.deepStrictEqual((yield* find(cardId("existing")))?.blockedBy, [build]);

      // A cycle adds nothing at all.
      const before = (yield* board.list()).cards.length;
      const refused = yield* board
        .addTasks({
          requirementId: cardId("api"),
          tasks: [{ ref: "loop", title: "Loop", waitsOn: [cardId("existing")], blocks: [spec] }],
        })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "BoardError");
      assert.strictEqual((yield* board.list()).cards.length, before);

      // A task that still waits cannot start; a ready one moves to doing with the thread on it.
      const waiting = yield* board.startTask({ cardId: build, threadId: agent }).pipe(Effect.flip);
      assert.include(waiting.message, "Write the spec");
      yield* board.startTask({ cardId: spec, threadId: agent });
      const started = yield* find(spec);
      assert.deepStrictEqual([started?.column, started?.threadIds], ["doing", [agent]]);
      assert.strictEqual((yield* find(cardId("api")))?.column, "doing");

      yield* board.complete({
        cardId: spec,
        author: "agent",
        threadId: agent,
        summary: {
          headline: "REST with cursor paging",
          did: "Wrote docs/api.md.",
          decisions: [{ decision: "Cursor paging", reason: "Offsets drift on inserts" }],
          openItems: "Rate limits",
        },
      });
      const brief = yield* board.taskPrompt(build);
      assert.include(brief, "Part of: Public API");
      assert.include(brief, "- Write the spec: REST with cursor paging");
      assert.include(brief, "Decided: Cursor paging (Offsets drift on inserts)");
      assert.include(brief, "Left open: Rate limits");
      assert.include(brief, "board_complete_task");

      yield* board.mutate({ type: "card.update", cardId: cardId("api"), autoAdvance: true });
      assert.strictEqual((yield* find(cardId("api")))?.autoAdvance, true);
    }),
  );

  it.effect(
    "sends the next agent task to the requirement's own thread once its upstream is done",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* seedThreads;
          const board = yield* BoardService.BoardService;
          const launches = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
          const sends = yield* Queue.unbounded<ThreadManagement.ThreadManagementSendInput>();
          yield* Layer.build(
            BoardAutoAdvanceReactor.layer.pipe(
              Layer.provide(Layer.succeed(BoardService.BoardService, board)),
              Layer.provide(
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  sendToThread: (input) =>
                    Queue.offer(sends, input).pipe(
                      Effect.as({
                        delivery: "queued",
                      } as ThreadManagement.ThreadManagementSendResult),
                    ),
                }),
              ),
              Layer.provide(
                Layer.mock(ThreadLaunch.ThreadLaunchService)({
                  checkWorktreeBase: () => Effect.void,
                  launch: (input) =>
                    Queue.offer(launches, input).pipe(
                      Effect.as({ threadId: helper } as ThreadLaunch.ThreadLaunchResult),
                    ),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  // The first task worked in a worktree of its own.
                  getThreadShell: (threadId) =>
                    Effect.succeed(
                      threadId === agent
                        ? {
                            ...liveThreadShell(threadId),
                            branch: "t3/schema",
                            worktreePath: "/repo/.worktrees/schema",
                          }
                        : liveThreadShell(threadId),
                    ),
                }),
              ),
            ),
          );
          // The thread here is the previous test's requirement's own; that one is put away.
          yield* board.mutate({ type: "card.archive", cardId: cardId("api") });
          yield* board.mutate({ type: "card.create", cardId: cardId("ship"), title: "Ship v2" });
          const [first, next, check] = (yield* board.addTasks({
            requirementId: cardId("ship"),
            tasks: [
              { ref: "first", title: "Migrate the schema" },
              { ref: "next", title: "Backfill rows", waitsOn: ["first"] },
              { ref: "check", title: "Check the numbers", executor: "human", waitsOn: ["first"] },
            ],
          })) as [BoardCardId, BoardCardId, BoardCardId];
          yield* board.startTask({ cardId: first, threadId: agent });
          yield* board.mutate({ type: "card.update", cardId: cardId("ship"), autoAdvance: true });
          // Nothing is ready while the first task runs.
          assert.strictEqual(yield* Queue.size(launches), 0);

          yield* board.complete({
            cardId: first,
            author: "agent",
            threadId: agent,
            summary: { headline: "Added the orders_v2 table", did: "Migration 42." },
            outputs: [{ path: "/repo/docs/orders.md", title: "Orders", doc: true, exists: true }],
            git: { commits: ["c4d5e6f"], diffStat: { files: 2, added: 40, removed: 3 } },
          });
          // The summary keeps what the work left behind, and what the board saw of it.
          const [kept] = (yield* board.cardSummaries(first)).summaries;
          assert.deepStrictEqual(kept?.outputs, [
            { path: "/repo/docs/orders.md", title: "Orders", doc: true, exists: true },
          ]);
          assert.deepStrictEqual(
            [kept?.facts?.commits, kept?.facts?.diffStat?.added, kept?.facts?.branch],
            // The board's own view of this thread has no branch.
            [["c4d5e6f"], 40, null],
          );
          assert.isNumber(kept?.facts?.durationMs);
          // The thread that started the first task is the requirement's own: the next one is
          // queued there, after whatever it is doing, instead of a new thread.
          assert.strictEqual(
            (yield* board.list()).cards.find((c) => c.id === cardId("ship"))?.homeThreadId,
            agent,
          );
          // The requirement before this one also auto-advances in that thread; skip its task.
          let sent = yield* Queue.take(sends);
          while (!sent.text.includes("Backfill rows")) sent = yield* Queue.take(sends);
          assert.deepStrictEqual(
            [sent.threadId, sent.mode, sent.createdBy],
            [agent, "queue", "system"],
          );
          assert.include(sent.text, "The board's next task for this thread");
          assert.include(sent.text, "- Migrate the schema: Added the orders_v2 table");

          const started = yield* board.subscribeList().pipe(
            Stream.map((result) => result.cards.find((card) => card.id === next)),
            Stream.filter((card) => card !== undefined && card.threadIds.length > 0),
            Stream.runHead,
          );
          const card = Option.getOrUndefined(started);
          assert.deepStrictEqual([card?.column, card?.threadIds], ["doing", [agent]]);
          assert.strictEqual(yield* Queue.size(sends), 0);
          // The user's own task is left for the user.
          assert.strictEqual(yield* Queue.size(launches), 0);
          assert.deepStrictEqual(
            (yield* board.list()).cards.find((c) => c.id === check)?.threadIds,
            [],
          );
        }),
      ),
  );
});

it.layer(layer)("BoardService requirement threads", (it) => {
  it.effect("keeps a moved-on thread on the done task, and sends a task back to wait", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      const card = (id: BoardCardId) =>
        board.list().pipe(Effect.map((r) => r.cards.find((entry) => entry.id === id)));
      yield* board.mutate({ type: "card.create", cardId: cardId("home"), title: "Home" });
      const [first, second] = (yield* board.addTasks({
        requirementId: cardId("home"),
        tasks: [
          { ref: "a", title: "First" },
          { ref: "b", title: "Second" },
        ],
      })) as [BoardCardId, BoardCardId];
      yield* board.startTask({ cardId: first, threadId: agent });
      yield* board.complete({
        cardId: first,
        author: "agent",
        threadId: agent,
        summary: undefined,
      });
      yield* board.startTask({ cardId: second, threadId: agent });
      // The thread is on the second task now; the first keeps a note of where it was done.
      assert.deepStrictEqual(
        [(yield* card(first))?.threadIds, (yield* card(first))?.pastThreadIds],
        [[], [agent]],
      );
      assert.deepStrictEqual((yield* card(second))?.threadIds, [agent]);
      // Sent back with no thread on it, it waits to be started again instead of sitting in doing.
      yield* board.mutate({ type: "card.sendBack", cardId: first, note: "Redo" });
      assert.strictEqual((yield* card(first))?.column, "todo");

      // A thread that is one live requirement's own is not made another's.
      yield* board.mutate({ type: "card.create", cardId: cardId("other"), title: "Other" });
      yield* board.claimHome(cardId("other"), agent);
      assert.strictEqual((yield* card(cardId("other")))?.homeThreadId, null);
      yield* board.claimHome(cardId("other"), helper);
      assert.strictEqual((yield* card(cardId("other")))?.homeThreadId, helper);
    }),
  );

  it.effect(
    "keeps a planned sub-requirement's later tasks in the plan, and takes them away with it",
    () =>
      Effect.gen(function* () {
        const board = yield* BoardService.BoardService;
        yield* board.mutate({ type: "card.create", cardId: cardId("whole"), title: "Whole" });
        const [, part] = (yield* board.addTasks({
          requirementId: cardId("whole"),
          draft: true,
          replaceDrafts: true,
          tasks: [
            { ref: "t", title: "Whole task" },
            { ref: "p", title: "Part", subRequirement: true },
            { ref: "p1", title: "Part one", partOf: "p" },
            { ref: "p2", title: "Part two", partOf: "p" },
          ],
        })) as [BoardCardId, BoardCardId];
        // A task added to the planned sub-requirement joins the plan.
        const [late] = (yield* board.addTasks({
          requirementId: part,
          tasks: [{ title: "Part three" }],
        })) as [BoardCardId];
        const cards = (yield* board.list()).cards;
        assert.strictEqual(cards.find((entry) => entry.id === late)?.draft, true);
        yield* board.mutate({ type: "plan.reject", cardId: cardId("whole") });
        const after = (yield* board.list()).cards;
        assert.deepStrictEqual(
          [part, late].map((id) => after.find((entry) => entry.id === id)),
          [undefined, undefined],
        );
      }),
  );
});

it("lets a task whose thread was deleted mid-way start again", () => {
  const base = {
    title: "t",
    details: "",
    projectId: null,
    dueDate: null,
    pinned: false,
    sortOrder: null,
    sideTaskId: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    completedAt: null,
    archivedAt: null,
    acceptance: "",
    summaryHeadline: null,
    executor: "agent" as const,
    threadIds: [] as Array<ThreadId>,
    blockedBy: [] as Array<BoardCardId>,
    parentCardId: cardId("req") as BoardCardId | null,
    column: "doing" as BoardCard["column"],
    autoAdvance: false,
    taskWorkspace: "worktree" as const,
    docPath: null,
    startDate: null,
    startedAt: null,
    draft: false,
    moduleId: null,
    originCardId: null,
    addedByAgent: false,
    steps: [] as Array<BoardTaskStep>,
    homeThreadId: null as ThreadId | null,
    partOfCardId: null as BoardCardId | null,
    pastThreadIds: [] as Array<ThreadId>,
  };
  const cards = [
    { ...base, id: cardId("req"), parentCardId: null, autoAdvance: true },
    { ...base, id: cardId("orphan") },
    { ...base, id: cardId("working"), threadIds: [agent] },
    { ...base, id: cardId("mine"), executor: "human" as const },
  ];
  assert.deepStrictEqual(
    stalledTasks(cards).map((card) => card.id),
    [cardId("orphan")],
  );
  assert.deepStrictEqual(stalledTasks(cards.map((card) => ({ ...card, autoAdvance: false }))), []);
});

it.layer(layer)("BoardService archive", (it) => {
  it.effect("restores a requirement's tasks even after it was archived twice", () =>
    Effect.gen(function* () {
      const board = yield* BoardService.BoardService;
      yield* board.mutate({ type: "card.create", cardId: cardId("twice"), title: "Twice" });
      const [task] = (yield* board.addTasks({
        requirementId: cardId("twice"),
        tasks: [{ ref: "a", title: "Only task" }],
      })) as [BoardCardId];
      yield* board.mutate({ type: "card.archive", cardId: cardId("twice") });
      yield* TestClock.adjust("5 millis");
      yield* board.mutate({ type: "card.archive", cardId: cardId("twice") });
      yield* board.mutate({ type: "card.restore", cardId: cardId("twice") });
      const cards = (yield* board.list()).cards;
      assert.deepStrictEqual(
        [cardId("twice"), task].map((id) => cards.find((card) => card.id === id)?.archivedAt),
        [null, null],
      );
    }),
  );
});

it.layer(layer)("BoardService planned sub-requirements", (it) => {
  it.effect("plans a sub-requirement with its tasks, confirmed or turned down as one", () =>
    Effect.gen(function* () {
      const board = yield* BoardService.BoardService;
      const cardsNow = board.list().pipe(Effect.map((result) => result.cards));
      const plan = (title: string) =>
        Effect.gen(function* () {
          const requirementId = cardId(title);
          yield* board.mutate({ type: "card.create", cardId: requirementId, title });
          const ids = yield* board.addTasks({
            requirementId,
            draft: true,
            replaceDrafts: true,
            tasks: [
              { ref: "api", title: `${title} API` },
              { ref: "refund", title: `${title} refunds`, subRequirement: true, waitsOn: ["api"] },
              { ref: "r1", title: `${title} refund API`, partOf: "refund" },
              { ref: "r2", title: `${title} reconcile`, partOf: "refund", waitsOn: ["r1"] },
              { ref: "live", title: `${title} go live`, waitsOn: ["refund"] },
            ],
          });
          return { requirementId, ids };
        });

      const kept = yield* plan("Kept");
      const [api, refund, r1, r2, live] = kept.ids as Array<BoardCardId>;
      let cards = yield* cardsNow;
      const byId = (id: BoardCardId | undefined) => cards.find((card) => card.id === id);
      assert.deepStrictEqual(
        [byId(refund)?.partOfCardId, byId(refund)?.parentCardId, byId(refund)?.draft],
        [kept.requirementId, null, true],
      );
      assert.deepStrictEqual(
        [
          byId(r1)?.parentCardId,
          byId(r2)?.blockedBy,
          byId(refund)?.blockedBy,
          byId(live)?.blockedBy,
        ],
        [refund, [r1], [api], [refund]],
      );
      // Confirming the requirement takes its sub-requirement and that one's tasks along.
      yield* board.mutate({
        type: "plan.confirm",
        cardId: kept.requirementId,
        taskIds: [api, live, refund, r1, r2] as Array<BoardCardId>,
      });
      cards = yield* cardsNow;
      assert.deepStrictEqual(
        [api, refund, r1, r2, live].map((id) => byId(id)?.draft),
        [false, false, false, false, false],
      );

      // Turned down, nothing of it stays.
      const dropped = yield* plan("Dropped");
      yield* board.mutate({ type: "plan.reject", cardId: dropped.requirementId });
      cards = yield* cardsNow;
      assert.deepStrictEqual(
        dropped.ids.map((id) => byId(id)),
        dropped.ids.map(() => undefined),
      );
    }),
  );
});

it.layer(layer)("BoardService sub-requirements", (it) => {
  it.effect("runs a sub-requirement in a thread of its own and hands its branch back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* seedThreads;
        const board = yield* BoardService.BoardService;
        const launches = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
        const sends = yield* Queue.unbounded<ThreadManagement.ThreadManagementSendInput>();
        yield* Layer.build(
          BoardAutoAdvanceReactor.layer.pipe(
            Layer.provide(Layer.succeed(BoardService.BoardService, board)),
            Layer.provide(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                sendToThread: (input) =>
                  Queue.offer(sends, input).pipe(
                    Effect.as({
                      delivery: "queued",
                    } as ThreadManagement.ThreadManagementSendResult),
                  ),
              }),
            ),
            Layer.provide(
              Layer.mock(ThreadLaunch.ThreadLaunchService)({
                checkWorktreeBase: () => Effect.void,
                launch: (input) =>
                  Queue.offer(launches, input).pipe(
                    Effect.as({ threadId: helper } as ThreadLaunch.ThreadLaunchResult),
                  ),
              }),
            ),
            Layer.provide(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    ...liveThreadShell(threadId),
                    branch: threadId === agent ? "t3/pay" : "t3/refund",
                    worktreePath: `/repo/.worktrees/${threadId}`,
                  }),
              }),
            ),
          ),
        );
        const find = (id: BoardCardId) =>
          board.list().pipe(Effect.map((r) => r.cards.find((card) => card.id === id)));
        yield* board.mutate({ type: "card.create", cardId: cardId("pay"), title: "Payments" });
        const [api, link] = (yield* board.addTasks({
          requirementId: cardId("pay"),
          tasks: [
            { ref: "api", title: "Payment API" },
            { ref: "link", title: "Go live" },
          ],
        })) as [BoardCardId, BoardCardId];
        yield* board.startTask({ cardId: api, threadId: agent });
        // A sub-requirement starts after the API and the requirement's last task waits on it.
        yield* board.mutate({
          type: "card.create",
          cardId: cardId("refund"),
          title: "Refunds",
          partOfCardId: cardId("pay"),
          blockedBy: [api],
        });
        const [refundApi] = (yield* board.addTasks({
          requirementId: cardId("refund"),
          tasks: [{ ref: "r1", title: "Refund API" }],
        })) as [BoardCardId];
        yield* board.mutate({ type: "card.setDeps", cardId: link, blockedBy: [cardId("refund")] });
        assert.strictEqual((yield* find(cardId("refund")))?.partOfCardId, cardId("pay"));
        // Only one level: a sub-requirement's part is refused.
        const nested = yield* board
          .mutate({
            type: "card.create",
            cardId: cardId("deeper"),
            title: "Deeper",
            partOfCardId: cardId("refund"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(nested._tag, "BoardError");

        yield* board.mutate({ type: "card.update", cardId: cardId("pay"), autoAdvance: true });
        // Nothing starts while the API is under way: the sub-requirement waits on it.
        assert.strictEqual(yield* Queue.size(launches), 0);
        yield* board.complete({
          cardId: api,
          author: "agent",
          threadId: agent,
          summary: { headline: "Charges work", did: "Built the API." },
        });
        // The sub-requirement gets a thread of its own, from the requirement's branch.
        const launch = yield* Queue.take(launches);
        assert.strictEqual(launch.title, "Refund API");
        assert.deepStrictEqual(launch.workspaceStrategy, {
          type: "worktree",
          baseRef: "t3/pay",
          startFromOrigin: false,
        });
        const partStarted = yield* board.subscribeList().pipe(
          Stream.map((result) => result.cards.find((card) => card.id === cardId("refund"))),
          Stream.filter((card) => card?.homeThreadId === helper),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(partStarted));
        assert.strictEqual(yield* Queue.size(sends), 0);

        yield* board.complete({
          cardId: refundApi,
          author: "agent",
          threadId: helper,
          summary: { headline: "Refunds work", did: "Built refunds." },
        });
        // Its work done, the waiting task goes to the requirement's thread with its branch.
        const sent = yield* Queue.take(sends);
        assert.strictEqual(sent.threadId, agent);
        assert.include(sent.text, "Go live");
        assert.include(sent.text, "Refunds work");
        assert.include(sent.text, "  - Branch: t3/refund");
      }),
    ),
  );
});

it.layer(layer)("BoardService auto advance without a thread", (it) => {
  it.effect("starts a set-aside task once its requirement gets a thread to copy", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* seedThreads;
        const board = yield* BoardService.BoardService;
        const launches = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
        const lookedUp = yield* Deferred.make<void>();
        yield* Layer.build(
          BoardAutoAdvanceReactor.layer.pipe(
            Layer.provide(Layer.succeed(BoardService.BoardService, board)),
            Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
            Layer.provide(
              Layer.mock(ThreadLaunch.ThreadLaunchService)({
                checkWorktreeBase: () => Effect.void,
                launch: (input) =>
                  Queue.offer(launches, input).pipe(
                    Effect.as({ threadId: deleted } as ThreadLaunch.ThreadLaunchResult),
                  ),
              }),
            ),
            Layer.provide(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                // The requirement's first thread is gone, so there is nothing to copy yet.
                getThreadShell: (threadId) =>
                  threadId === helper
                    ? Deferred.succeed(lookedUp, undefined).pipe(Effect.as(null))
                    : Effect.succeed(liveThreadShell(threadId)),
              }),
            ),
          ),
        );
        yield* board.mutate({
          type: "card.create",
          cardId: cardId("late"),
          title: "Late start",
          threadIds: [helper],
        });
        const [first] = (yield* board.addTasks({
          requirementId: cardId("late"),
          tasks: [
            { ref: "first", title: "Prepare" },
            { ref: "second", title: "Follow up", waitsOn: ["first"] },
          ],
        })) as [BoardCardId, BoardCardId];
        yield* board.complete({
          cardId: first,
          author: "user",
          threadId: null,
          summary: undefined,
        });
        yield* board.mutate({ type: "card.update", cardId: cardId("late"), autoAdvance: true });
        // The reactor looked for a thread, found none, and set the task aside.
        yield* Deferred.await(lookedUp);

        // A thread joining the requirement gives it one to copy, so the task starts.
        yield* board.mutate({ type: "card.attachThread", cardId: cardId("late"), threadId: agent });
        const launch = yield* Queue.take(launches);
        assert.strictEqual(launch.title, "Follow up");
        // The thread it copies has no branch, yet it still gets a worktree of its own.
        assert.deepStrictEqual(launch.workspaceStrategy, {
          type: "worktree",
          baseRef: "HEAD",
          startFromOrigin: false,
        });
      }),
    ),
  );
});

it("picks the agent tasks an auto-advancing requirement starts", () => {
  const base = {
    title: "t",
    details: "",
    projectId: null,
    dueDate: null,
    pinned: false,
    sortOrder: null,
    sideTaskId: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    completedAt: null,
    archivedAt: null,
    acceptance: "",
    summaryHeadline: null,
    executor: "agent" as const,
    threadIds: [] as Array<ThreadId>,
    blockedBy: [] as Array<BoardCardId>,
    parentCardId: cardId("req") as BoardCardId | null,
    column: "todo" as const,
    autoAdvance: false,
    taskWorkspace: "worktree" as const,
    docPath: null,
    startDate: null,
    startedAt: null,
    draft: false,
    moduleId: null,
    originCardId: null,
    addedByAgent: false,
    steps: [] as Array<BoardTaskStep>,
    homeThreadId: null as ThreadId | null,
    partOfCardId: null as BoardCardId | null,
    pastThreadIds: [] as Array<ThreadId>,
  };
  const cards = [
    { ...base, id: cardId("req"), parentCardId: null, column: "doing" as const, autoAdvance: true },
    { ...base, id: cardId("done"), column: "done" as const } as never,
    { ...base, id: cardId("next"), blockedBy: [cardId("done")] },
    { ...base, id: cardId("later"), blockedBy: [cardId("next")] },
    { ...base, id: cardId("mine"), executor: "human" as const },
    { ...base, id: cardId("running"), threadIds: [agent] },
  ];
  assert.deepStrictEqual(
    autoAdvanceReady(cards).map((card) => card.id),
    [cardId("next")],
  );
  const off = cards.map((card) =>
    card.id === cardId("req") ? { ...card, autoAdvance: false } : card,
  );
  assert.deepStrictEqual(autoAdvanceReady(off), []);

  // A requirement's thread does one task at a time: the first in plan order, and none while
  // another is under way.
  const twoReady = [
    ...cards,
    {
      ...base,
      id: cardId("also"),
      blockedBy: [cardId("done")],
      createdAt: "2026-11-02T00:00:00.000Z",
    },
  ];
  assert.deepStrictEqual(
    autoAdvanceReady(twoReady).map((card) => card.id),
    [cardId("next")],
  );
  const oneRunning = twoReady.map((card) =>
    card.id === cardId("running") ? { ...card, column: "doing" as const } : card,
  );
  assert.deepStrictEqual(autoAdvanceReady(oneRunning as never), []);

  // A sub-requirement follows its requirement's switch and has a thread of its own, so its work
  // goes alongside; it starts only once what it waits on is done.
  const withPart = [
    ...oneRunning,
    {
      ...base,
      id: cardId("part"),
      parentCardId: null,
      partOfCardId: cardId("req"),
      blockedBy: [cardId("done")],
    },
    { ...base, id: cardId("partTask"), parentCardId: cardId("part") },
  ];
  assert.deepStrictEqual(
    autoAdvanceReady(withPart as never).map((card) => card.id),
    [cardId("partTask")],
  );
  const partWaits = withPart.map((card) =>
    card.id === cardId("part") ? { ...card, blockedBy: [cardId("later")] } : card,
  );
  assert.deepStrictEqual(autoAdvanceReady(partWaits as never), []);
  // Sharing the requirement's checkout, it waits for the requirement's work in it.
  const sharedPart = withPart.map((card) =>
    card.id === cardId("req") ? { ...card, taskWorkspace: "shared" as const } : card,
  );
  assert.deepStrictEqual(autoAdvanceReady(sharedPart as never), []);
});

it.layer(layer)("BoardService steps", (it) => {
  it.effect("keeps an agent's steps for a task, and never drops a finished one", () =>
    Effect.gen(function* () {
      const board = yield* BoardService.BoardService;
      yield* board.mutate({ type: "card.create", cardId: cardId("form"), title: "Form" });
      const stepsOf = board
        .list()
        .pipe(
          Effect.map(({ cards }) =>
            (cards.find((card) => card.id === cardId("form"))?.steps ?? []).map(
              (step) => `${step.text}:${step.status}`,
            ),
          ),
        );
      assert.deepStrictEqual(yield* stepsOf, []);

      yield* board.setSteps(cardId("form"), [
        { text: "Read the page", status: "done" },
        { text: "Embed the form", status: "running" },
        { text: "Run tests", status: "pending" },
      ]);
      assert.deepStrictEqual(yield* stepsOf, [
        "Read the page:done",
        "Embed the form:running",
        "Run tests:pending",
      ]);

      // Sent back: the agent lists what is left and adds to it. The finished step stays.
      const kept = yield* board.setSteps(cardId("form"), [
        { text: "Embed the form", status: "done" },
        { text: "Show card errors inline", status: "running" },
        { text: "Run tests", status: "pending" },
      ]);
      assert.deepStrictEqual(
        kept.map((step) => step.text),
        ["Read the page", "Embed the form", "Show card errors inline", "Run tests"],
      );
      assert.deepStrictEqual((yield* stepsOf).length, 4);

      // A step is known by its text: listed twice, it shows once.
      const twice = yield* board.setSteps(cardId("form"), [
        { text: "Run tests", status: "running" },
        { text: "Run tests", status: "pending" },
      ]);
      assert.deepStrictEqual(
        twice.map((step) => `${step.text}:${step.status}`),
        ["Read the page:done", "Embed the form:done", "Run tests:running"],
      );

      // One step is under way at a time.
      const one = yield* board.setSteps(cardId("form"), [
        { text: "Run tests", status: "running" },
        { text: "Commit", status: "running" },
      ]);
      assert.deepStrictEqual(
        one.slice(-2).map((step) => `${step.text}:${step.status}`),
        ["Run tests:running", "Commit:pending"],
      );

      // Two finished steps are kept from above; 28 more fill the task, which then refuses more
      // rather than drop finished ones.
      const many = Array.from({ length: 28 }, (_, index) => ({
        text: `Step ${index}`,
        status: "done" as const,
      }));
      yield* board.setSteps(cardId("form"), many);
      const tooMany = yield* board
        .setSteps(cardId("form"), [
          { text: "Step 27", status: "done" },
          { text: "One more", status: "running" },
        ])
        .pipe(Effect.flip);
      assert.include(tooMany.message, "at most 30 steps");
      const full = (yield* board.list()).cards.find((card) => card.id === cardId("form"));
      assert.strictEqual(full?.steps.length, 30);

      // What the plan said a step's done-when is, and a result once noted, stay when the agent's
      // list leaves them out.
      yield* board.mutate({ type: "card.create", cardId: cardId("pr"), title: "Merge" });
      yield* board.setSteps(cardId("pr"), [
        { text: "Open the PR", status: "running", doneWhen: "PR is open" },
      ]);
      yield* board.setSteps(cardId("pr"), [
        { text: "Open the PR", status: "done", result: "#212" },
      ]);
      const noted = yield* board.setSteps(cardId("pr"), [{ text: "Open the PR", status: "done" }]);
      assert.deepStrictEqual(noted, [
        { text: "Open the PR", status: "done", doneWhen: "PR is open", result: "#212" },
      ]);

      yield* board.mutate({ type: "card.archive", cardId: cardId("form") });
      const refused = yield* board.setSteps(cardId("form"), []).pipe(Effect.flip);
      assert.include(refused.message, "archived");

      // A card split into tasks hands its steps to the first task, with its thread.
      yield* board.mutate({ type: "card.create", cardId: cardId("lone"), title: "Lone" });
      yield* board.setSteps(cardId("lone"), [{ text: "Read", status: "running" }]);
      const first = yield* board.upgradeToRequirement(cardId("lone"));
      const after = (yield* board.list()).cards;
      assert.deepStrictEqual(after.find((card) => card.id === cardId("lone"))?.steps, []);
      assert.deepStrictEqual(
        after.find((card) => card.id === first)?.steps.map((step) => step.text),
        ["Read"],
      );
    }),
  );
});

it.layer(layer)("BoardService claims", (it) => {
  it.effect("claims a ready task once, and keeps a second thread off a started task", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      const columnOf = (id: BoardCardId) =>
        board.list().pipe(Effect.map(({ cards }) => cards.find((card) => card.id === id)?.column));
      yield* board.mutate({ type: "card.create", cardId: cardId("claim"), title: "Claim" });
      const [task] = (yield* board.addTasks({
        requirementId: cardId("claim"),
        tasks: [{ ref: "a", title: "A" }],
      })) as [BoardCardId];
      // Only an auto-advancing requirement's tasks are claimed.
      assert.isFalse(yield* board.claimTask(task));
      yield* board.mutate({ type: "card.update", cardId: cardId("claim"), autoAdvance: true });
      assert.isTrue(yield* board.claimTask(task));
      assert.strictEqual(yield* columnOf(task), "doing");
      // Taken: a second launch gets nothing.
      assert.isFalse(yield* board.claimTask(task));
      // A launch that failed gives it back.
      yield* board.releaseTask(task);
      assert.strictEqual(yield* columnOf(task), "todo");

      assert.isTrue(yield* board.claimTask(task));
      yield* board.startTask({ cardId: task, threadId: agent });
      const refused = yield* board.startTask({ cardId: task, threadId: helper }).pipe(Effect.flip);
      assert.include(refused.message, "Another thread");
      // Once a thread is on it, a late release leaves it where it is.
      yield* board.releaseTask(task);
      assert.strictEqual(yield* columnOf(task), "doing");
    }),
  );
});

it("picks where an auto-started task works", () => {
  const onBranch = { branch: "t3/schema", worktreePath: "/repo/.worktrees/schema" };
  assert.deepStrictEqual(taskWorkspacePlan({ taskWorkspace: "worktree" }, onBranch), {
    workspaceStrategy: { type: "worktree", baseRef: "t3/schema", startFromOrigin: false },
    startsFrom: "t3/schema",
  });
  assert.deepStrictEqual(taskWorkspacePlan({ taskWorkspace: "shared" }, onBranch), {
    workspaceStrategy: {
      type: "existing_worktree",
      worktreePath: "/repo/.worktrees/schema",
      branch: "t3/schema",
    },
    startsFrom: null,
  });
  // Without a branch it still gets its own worktree, from what the project has checked out.
  assert.deepStrictEqual(
    taskWorkspacePlan({ taskWorkspace: "worktree" }, { branch: null, worktreePath: null }),
    {
      workspaceStrategy: { type: "worktree", baseRef: "HEAD", startFromOrigin: false },
      startsFrom: null,
    },
  );
  assert.deepStrictEqual(
    taskWorkspacePlan({ taskWorkspace: "shared" }, { branch: null, worktreePath: null }),
    { workspaceStrategy: { type: "root" }, startsFrom: null },
  );
});

it.layer(layer)("BoardService waiting on another requirement", (it) => {
  it.effect("lets a task wait on another requirement until all its tasks are done", () =>
    Effect.gen(function* () {
      yield* seedThreads;
      const board = yield* BoardService.BoardService;
      yield* board.mutate({ type: "card.create", cardId: cardId("ctl"), title: "Control" });
      yield* board.mutate({ type: "card.create", cardId: cardId("wh"), title: "Warehouse" });
      const [pixel] = (yield* board.addTasks({
        requirementId: cardId("ctl"),
        tasks: [{ title: "Pixel" }],
      })) as [BoardCardId];
      const [a, b] = (yield* board.addTasks({
        requirementId: cardId("wh"),
        tasks: [{ title: "A" }, { title: "B" }],
      })) as [BoardCardId, BoardCardId];
      // Its own requirement finishes only after it, so it cannot wait on it.
      const own = yield* board
        .mutate({ type: "card.setDeps", cardId: pixel, blockedBy: [cardId("ctl")] })
        .pipe(Effect.flip);
      assert.include(own.message, "top-level");
      yield* board.mutate({ type: "card.setDeps", cardId: pixel, blockedBy: [cardId("wh")] });
      // A warehouse task waiting back on the control requirement would be a circle.
      const circle = yield* board
        .mutate({ type: "card.setDeps", cardId: a, blockedBy: [cardId("ctl")] })
        .pipe(Effect.flip);
      assert.include(circle.message, "circle");

      yield* board.mutate({ type: "card.update", cardId: cardId("ctl"), autoAdvance: true });
      assert.isFalse(yield* board.claimTask(pixel));
      yield* board.mutate({ type: "card.move", cardId: a, column: "done" });
      assert.isFalse(yield* board.claimTask(pixel));
      // The last task done: the warehouse awaits its own acceptance, and the task goes ahead.
      yield* board.mutate({ type: "card.move", cardId: b, column: "done" });
      assert.isTrue(yield* board.claimTask(pixel));
    }),
  );
});

it.effect("sets the board's tables up when two services check them at once", () =>
  Effect.gen(function* () {
    yield* Effect.all([ensureBoardSchema, ensureBoardSchema, ensureBoardSchema], {
      concurrency: "unbounded",
    });
    const sql = yield* SqlClient.SqlClient;
    const columns = (yield* sql<{ name: string }>`PRAGMA table_info(board_cards)`).map(
      (column) => column.name,
    );
    assert.includeMembers(columns, ["draft", "started_at", "doc_path", "task_workspace"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("adds up a requirement's column from its tasks", () => {
  assert.strictEqual(BoardService.rollupColumn("todo", []), null);
  assert.strictEqual(BoardService.rollupColumn("todo", ["todo", "todo"]), null);
  assert.strictEqual(BoardService.rollupColumn("todo", ["done", "todo"]), "doing");
  assert.strictEqual(BoardService.rollupColumn("doing", ["done", "done"]), "review");
  assert.strictEqual(BoardService.rollupColumn("done", ["done"]), null);
  assert.strictEqual(BoardService.rollupColumn("done", ["done", "todo"]), "doing");
});

it("reads a thread's activity for the board", () => {
  const base = liveThreadShell(agent);
  assert.strictEqual(
    BoardService.threadBoardActivity({
      ...base,
      status: "idle",
      activeRunId: null,
      pendingRuntimeRequest: null,
    }),
    "idle",
  );
  assert.strictEqual(
    BoardService.threadBoardActivity({
      ...base,
      status: "running",
      activeRunId: "run:1" as never,
      pendingRuntimeRequest: {
        id: "request:1" as never,
        kind: "user_input",
        createdAt: base.createdAt,
      },
    }),
    "waiting",
  );
  assert.strictEqual(
    BoardService.threadBoardActivity({
      ...base,
      status: "failed",
      activeRunId: null,
      pendingRuntimeRequest: null,
    }),
    "waiting",
  );
});
