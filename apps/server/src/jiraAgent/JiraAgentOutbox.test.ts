import { assert, it } from "@effect/vitest";
import { fail } from "@t3tools/issue-tracker-jira/server/JiraApi";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  jiraApiLayer,
  makeState,
  seedAccount,
  type FakeState,
} from "../../testkit/JiraAgentFakes.ts";
import { OUTBOX_PROPERTY, textMarker } from "./JiraAgentComments.ts";
import * as JiraAgentOutbox from "./JiraAgentOutbox.ts";
import * as JiraAgentSiteLimiter from "./JiraAgentSiteLimiter.ts";
import { JiraAgentStore } from "./JiraAgentStore.ts";
import { finalSpec, infoSpec } from "./mirrorPlan.ts";
import { memoryStore } from "./testKit.ts";

const SESSION = "s-1";

const run = <A>(
  state: FakeState,
  body: (
    outbox: JiraAgentOutbox.JiraAgentOutbox["Service"],
    store: JiraAgentStore["Service"],
  ) => Effect.Effect<A, never, never>,
) =>
  Effect.gen(function* () {
    const store = yield* JiraAgentStore;
    const outbox = yield* JiraAgentOutbox.JiraAgentOutbox;
    yield* seedAccount();
    yield* store.insertSession({
      sessionId: SESSION,
      accountId: null,
      issueKey: "ENG-1",
      issueId: "10001",
      projectKey: "ENG",
      kind: "thread",
      threadId: null,
      pipelineRunId: null,
      state: "working",
      startedBy: "assignment",
      triggerPersonId: "user-1",
      triggerPersonName: "Ada",
      pending: [],
      meta: {},
      lastActivityAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    return yield* body(outbox, store);
  }).pipe(
    Effect.provide(
      JiraAgentOutbox.layer.pipe(
        Layer.provideMerge(jiraApiLayer(state)),
        Layer.provideMerge(JiraAgentSiteLimiter.layer),
        Layer.provideMerge(Layer.fresh(memoryStore)),
      ),
    ),
  );

const dueNow = (store: JiraAgentStore["Service"], attempts: number, seq: number) =>
  store.rescheduleOutbox(SESSION, seq, attempts, 0);

it.live("posts a queued comment once and stores its id as the agent's own", () => {
  const state = makeState();
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      yield* outbox.comment(SESSION, finalSpec("All done.", null), "final:1");
      yield* outbox.drain;
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 1);
      assert.strictEqual(state.comments[0]?.properties[OUTBOX_PROPERTY] !== undefined, true);
      const own = yield* store.ownCommentIds(null, [state.comments[0]!.id]);
      assert.isTrue(own.has(state.comments[0]!.id));
      assert.isNull(yield* store.headOfOutbox(SESSION));
    }),
  );
});

it.live("does not post twice after a restart that finds the row still pending", () => {
  const state = makeState();
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      yield* outbox.comment(SESSION, infoSpec("Hello"));
      state.loseNextAnswer = true;
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 1);
      const head = yield* store.headOfOutbox(SESSION);
      assert.isNotNull(head);
      assert.isAbove(head!.attempts, 0);

      yield* dueNow(store, head!.attempts, head!.seq);
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 1);
      assert.isNull(yield* store.headOfOutbox(SESSION));
      const own = yield* store.ownCommentIds(null, [state.comments[0]!.id]);
      assert.isTrue(own.has(state.comments[0]!.id));
    }),
  );
});

it.live("recovers a comment of a lost answer by its text marker on Data Center", () => {
  const state = makeState();
  state.dataCenter = true;
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      yield* outbox.comment(SESSION, infoSpec("Hello"));
      state.loseNextAnswer = true;
      yield* outbox.drain;
      assert.include(String(state.comments[0]?.body), "ref j4-");

      const head = yield* store.headOfOutbox(SESSION);
      yield* dueNow(store, head!.attempts, head!.seq);
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 1);
    }),
  );
});

it.live("never adopts a person's comment that carries the row's marker", () => {
  const state = makeState();
  state.dataCenter = true;
  state.addCommentFailures.push(fail("addComment", "failed", "boom"));
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      yield* outbox.comment(SESSION, infoSpec("Hello"));
      yield* outbox.drain;
      const head = yield* store.headOfOutbox(SESSION);
      const forged = { accountId: "user-1" } as const;
      state.comments.push(
        {
          id: "1",
          body: textMarker(head!.markerId),
          audience: undefined,
          properties: {},
          author: forged,
        },
        {
          id: "2",
          body: "x",
          audience: undefined,
          properties: { [OUTBOX_PROPERTY]: head!.markerId },
          author: forged,
        },
        { id: "3", body: `see ${textMarker(head!.markerId)}`, audience: undefined, properties: {} },
      );

      yield* dueNow(store, head!.attempts, head!.seq);
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 4);
      const own = yield* store.ownCommentIds(null, ["1", "2", "3", state.comments[3]!.id]);
      assert.deepStrictEqual([...own], [state.comments[3]!.id]);
    }),
  );
});

it.live("settle stores a posted comment as the agent's own before a poll could read it", () => {
  const state = makeState();
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      yield* outbox.comment(SESSION, infoSpec("Hello"));
      state.loseNextAnswer = true;
      yield* outbox.drain;
      yield* outbox.settle(null, "ENG-1");
      const own = yield* store.ownCommentIds(null, [state.comments[0]!.id]);
      assert.isTrue(own.has(state.comments[0]!.id));
    }),
  );
});

it.live("keeps the queue in order: nothing goes out behind a row that is not due", () => {
  const state = makeState();
  state.addCommentFailures.push(fail("addComment", "failed", "boom"));
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      yield* outbox.comment(SESSION, infoSpec("first"));
      yield* outbox.comment(SESSION, infoSpec("second"));
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 0);
      const head = yield* store.headOfOutbox(SESSION);
      assert.isAbove(head!.nextAttemptAt, yield* Clock.currentTimeMillis);

      yield* dueNow(store, head!.attempts, head!.seq);
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 2);
    }),
  );
});

it.live("parks the queue on a rate limit until retryAt", () => {
  const state = makeState();
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      const retryAt = (yield* Clock.currentTimeMillis) + 120_000;
      // The site limiter retries a 429 three times itself; the fourth reaches the outbox. No
      // failure is left after it, so a retry before retryAt would post the comment.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        state.addCommentFailures.push(
          fail("addComment", "rate-limited", "slow down", { retryAt: 1 }),
        );
      }
      state.addCommentFailures.push(fail("addComment", "rate-limited", "slow down", { retryAt }));
      yield* outbox.comment(SESSION, infoSpec("Hello"));
      yield* outbox.drain;
      yield* outbox.drain;
      assert.strictEqual(state.comments.length, 0);
      assert.strictEqual(state.addCommentFailures.length, 0);
      assert.strictEqual((yield* store.headOfOutbox(SESSION))?.nextAttemptAt, retryAt);
    }),
  );
});

it.live("marks the account as needing a reconnect on a 401 and keeps the row", () => {
  const state = makeState();
  state.addCommentFailures.push(fail("addComment", "unauthenticated", "bad token"));
  return run(state, (outbox, store) =>
    Effect.gen(function* () {
      yield* outbox.comment(SESSION, infoSpec("Hello"));
      yield* outbox.drain;
      assert.strictEqual((yield* store.getAccount(null))?.status, "needs-reconnect");
      assert.isNotNull(yield* store.headOfOutbox(SESSION));
    }),
  );
});
