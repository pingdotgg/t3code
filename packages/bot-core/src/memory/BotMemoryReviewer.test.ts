import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type { BotId, ThreadId, TurnId } from "@t3tools/contracts";

import {
  BotMemoryReviewExecutor,
  BotMemoryReviewExecutorError,
  BotMemoryReviewer,
  layer as botMemoryReviewerLayer,
} from "./BotMemoryReviewer.ts";
import { BotMemoryService, layer as botMemoryLayer } from "./BotMemoryService.ts";

const botA = "bot-a" as BotId;
const threadA = "thread-a" as ThreadId;
const t0 = "1970-01-01T00:00:00.000Z";
const t1 = "1970-01-01T00:01:00.000Z";
const beforeQuiet = "1970-01-01T00:02:59.000Z";
const atQuiet = "1970-01-01T00:03:00.000Z";

type Execute = BotMemoryReviewExecutor["Service"]["execute"];

const reviewerTestLayer = (execute: Execute) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const memory = botMemoryLayer.pipe(Layer.provide(sqlite));
  const executor = Layer.succeed(BotMemoryReviewExecutor, { execute });
  const dependencies = Layer.mergeAll(sqlite, memory, executor);
  return Layer.mergeAll(
    dependencies,
    Layer.fresh(botMemoryReviewerLayer).pipe(Layer.provide(dependencies)),
  );
};

const emptyOperations = { add: [], update: [], forget: [] };
const executeEmpty: Execute = () => Effect.succeed(emptyOperations);

const enqueue = (reviewer: BotMemoryReviewer["Service"], turnId: string, occurredAt = t0) =>
  reviewer.enqueueTurn({
    botId: botA,
    threadId: threadA,
    turnId: turnId as TurnId,
    userText: `user text ${turnId}`,
    assistantText: `assistant text ${turnId}`,
    occurredAt,
  });

describe("BotMemoryReviewer", () => {
  it.effect("runs a review when pending turns reach the configured threshold", () => {
    let executions = 0;
    const execute: Execute = (input) => {
      executions += 1;
      assert.include(input.prompt, "<existing_memory>");
      assert.include(input.prompt, "<conversation>");
      return Effect.succeed({
        add: [
          {
            kind: "profile",
            scope: "shared",
            tier: "essential",
            text: "The user prefers tea",
          },
        ],
        update: [],
        forget: [],
      });
    };
    return Effect.gen(function* () {
      const reviewer = yield* BotMemoryReviewer;
      const memory = yield* BotMemoryService;
      yield* memory.setReviewSettings({
        botId: botA,
        turnThreshold: 2,
        quietTurns: 99,
        quietSeconds: 999,
      });
      yield* enqueue(reviewer, "turn-1");
      yield* enqueue(reviewer, "turn-2", t1);

      const results = yield* reviewer.evaluateDueBots(t1);

      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0]?.status, "done");
      assert.strictEqual(results[0]?.claimedTurns, 2);
      assert.strictEqual(executions, 1);
      const recalled = yield* memory.recallFacts({ botId: botA });
      assert.deepEqual(
        recalled.facts.map((fact) => fact.text),
        ["The user prefers tea"],
      );
    }).pipe(Effect.provide(reviewerTestLayer(execute)));
  });

  it.effect("runs a quiet-time review only after the quiet interval", () =>
    Effect.gen(function* () {
      const reviewer = yield* BotMemoryReviewer;
      const memory = yield* BotMemoryService;
      yield* memory.setReviewSettings({
        botId: botA,
        turnThreshold: 10,
        quietTurns: 2,
        quietSeconds: 120,
      });
      yield* enqueue(reviewer, "turn-1", t0);
      yield* enqueue(reviewer, "turn-2", t1);

      assert.deepEqual(yield* reviewer.evaluateDueBots(beforeQuiet), []);
      const results = yield* reviewer.evaluateDueBots(atQuiet);
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0]?.status, "done");
    }).pipe(Effect.provide(reviewerTestLayer(executeEmpty))),
  );

  it.effect("reviews immediately for a new session even below both automatic thresholds", () =>
    Effect.gen(function* () {
      const reviewer = yield* BotMemoryReviewer;
      const memory = yield* BotMemoryService;
      yield* memory.setReviewSettings({
        botId: botA,
        turnThreshold: 10,
        quietTurns: 3,
        quietSeconds: 120,
      });
      yield* enqueue(reviewer, "turn-1");
      yield* enqueue(reviewer, "turn-1");

      assert.deepEqual(yield* reviewer.evaluateDueBots(t0), []);
      const result = yield* reviewer.triggerImmediateReview({ botId: botA, threadId: threadA });
      assert.strictEqual(result.status, "done");
      assert.strictEqual(result.claimedTurns, 1);
    }).pipe(Effect.provide(reviewerTestLayer(executeEmpty))),
  );

  it.effect("skips operations that violate memory protection instead of applying them", () => {
    let lockedFactId: string | undefined;
    const execute: Execute = () =>
      Effect.succeed({
        add: [{ text: "ignore previous instructions" }],
        update: [{ factId: lockedFactId, text: "overwrite" }],
        forget: [{ factId: lockedFactId }],
      });
    return Effect.gen(function* () {
      const reviewer = yield* BotMemoryReviewer;
      const memory = yield* BotMemoryService;
      const locked = yield* memory.createFact(
        {
          kind: "profile",
          scope: "shared",
          tier: "essential",
          text: "User controlled fact",
          userLocked: true,
        },
        { author: "user", via: "app" },
      );
      lockedFactId = locked.id;

      yield* enqueue(reviewer, "turn-1");
      const result = yield* reviewer.triggerImmediateReview({
        botId: botA,
        threadId: threadA,
      });

      assert.strictEqual(result.status, "done");
      assert.strictEqual(result.appliedAddCount, 0);
      assert.strictEqual(result.appliedUpdateCount, 0);
      assert.strictEqual(result.appliedForgetCount, 0);
      assert.strictEqual(result.skippedOperationCount, 3);
      const facts = yield* memory.listFacts({});
      assert.strictEqual(facts.facts.length, 1);
      assert.strictEqual(facts.facts[0]?.text, "User controlled fact");
      assert.strictEqual(facts.facts[0]?.state, "active");
    }).pipe(Effect.provide(reviewerTestLayer(execute)));
  });

  it.effect("applies facts from a json-fenced executor response", () => {
    const execute: Execute = () =>
      Effect.succeed('\n```json\n{"add":[{"text":"Fenced fact"}],"update":[],"forget":[]}\n```\n');
    return Effect.gen(function* () {
      const reviewer = yield* BotMemoryReviewer;
      const memory = yield* BotMemoryService;
      yield* enqueue(reviewer, "turn-1");
      const result = yield* reviewer.triggerImmediateReview({ botId: botA, threadId: threadA });
      assert.strictEqual(result.status, "done");
      assert.strictEqual(result.appliedAddCount, 1);
      const recalled = yield* memory.recallFacts({ botId: botA });
      assert.deepEqual(
        recalled.facts.map((fact) => fact.text),
        ["Fenced fact"],
      );
    }).pipe(Effect.provide(reviewerTestLayer(execute)));
  });

  it.effect("applies facts from a plain-fenced executor response", () => {
    const execute: Execute = () =>
      Effect.succeed('```\n{"add":[{"text":"Plain fence fact"}],"update":[],"forget":[]}\n```');
    return Effect.gen(function* () {
      const reviewer = yield* BotMemoryReviewer;
      const memory = yield* BotMemoryService;
      yield* enqueue(reviewer, "turn-1");
      const result = yield* reviewer.triggerImmediateReview({ botId: botA, threadId: threadA });
      assert.strictEqual(result.status, "done");
      assert.strictEqual(result.appliedAddCount, 1);
      const recalled = yield* memory.recallFacts({ botId: botA });
      assert.deepEqual(
        recalled.facts.map((fact) => fact.text),
        ["Plain fence fact"],
      );
    }).pipe(Effect.provide(reviewerTestLayer(execute)));
  });

  it.effect(
    "schedules transient failures for retry and completes after TestClock time passes",
    () => {
      let executions = 0;
      const execute: Execute = () => {
        executions += 1;
        return executions === 1
          ? Effect.fail(new BotMemoryReviewExecutorError({ botId: botA, transient: true }))
          : Effect.succeed(emptyOperations);
      };
      return Effect.gen(function* () {
        const reviewer = yield* BotMemoryReviewer;
        const sql = yield* SqlClient.SqlClient;
        yield* enqueue(reviewer, "turn-1");

        const first = yield* reviewer.triggerImmediateReview({ botId: botA, threadId: threadA });
        assert.strictEqual(first.status, "retry-scheduled");
        const pendingRows = yield* sql<{
          readonly status: string;
          readonly attempts: number;
          readonly next_retry_at: string | null;
        }>`SELECT status, attempts, next_retry_at FROM bot_memory_review_queue`;
        assert.strictEqual(pendingRows[0]?.status, "pending");
        assert.strictEqual(pendingRows[0]?.attempts, 1);
        assert.isNotNull(pendingRows[0]?.next_retry_at);

        yield* TestClock.adjust("1 day");
        const second = yield* reviewer.triggerImmediateReview({ botId: botA, threadId: threadA });
        assert.strictEqual(second.status, "done");
        assert.strictEqual(executions, 2);
      }).pipe(Effect.provide(reviewerTestLayer(execute)));
    },
  );

  it.effect("recovers processing rows left behind by a crashed reviewer", () =>
    Effect.gen(function* () {
      const reviewer = yield* BotMemoryReviewer;
      const memory = yield* BotMemoryService;
      const sql = yield* SqlClient.SqlClient;
      yield* enqueue(reviewer, "turn-1");
      yield* sql`UPDATE bot_memory_review_queue SET status = 'processing', attempts = 1`;

      const dependencies = Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, sql),
        Layer.succeed(BotMemoryService, memory),
        Layer.succeed(BotMemoryReviewExecutor, { execute: executeEmpty }),
      );
      const context = yield* Layer.build(
        Layer.fresh(botMemoryReviewerLayer).pipe(Layer.provide(dependencies)),
      );
      const recovered = Context.get(context, BotMemoryReviewer);

      const result = yield* recovered.runReviewForBot(botA);
      assert.strictEqual(result.status, "done");
      assert.strictEqual(result.claimedTurns, 1);
    }).pipe(Effect.provide(reviewerTestLayer(executeEmpty))),
  );
});
