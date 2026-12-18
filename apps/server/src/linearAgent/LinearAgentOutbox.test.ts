import { assert, describe, it } from "@effect/vitest";
import type { LinearAgentInstall } from "@t3tools/contracts";
import {
  LinearAgentApiError,
  type AgentActivityInput,
} from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { thought } from "./activityMapping.ts";
import * as LinearAgentOutbox from "./LinearAgentOutbox.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";
import { fakeApi, fakeOAuth, memoryStore } from "./testKit.ts";

const ORG = "org-1";
const SESSION = "session-1";
const NOW = "2026-10-01T10:00:00.000Z";

interface Posted {
  readonly at: number;
  readonly id: string | undefined;
  readonly body: string;
}

/** Outbox over a real store; `respond` decides what Linear answers to each activity. */
const harness = (
  respond: (call: number, input: AgentActivityInput) => Effect.Effect<void, LinearAgentApiError>,
) => {
  const posted: Array<Posted> = [];
  const layer = LinearAgentOutbox.layer.pipe(
    Layer.provideMerge(memoryStore),
    Layer.provide(fakeOAuth()),
    Layer.provide(
      fakeApi({
        createActivity: (_token, input) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((at) => {
              const call = posted.length;
              posted.push({
                at,
                id: input.id,
                body: "body" in input.content ? input.content.body : "",
              });
              return respond(call, input);
            }),
            Effect.as(input.id ?? null),
          ),
      }),
    ),
  );
  return { layer, posted };
};

const seed = Effect.gen(function* () {
  const store = yield* LinearAgentStore.LinearAgentStore;
  const install = {
    organizationId: ORG,
    organizationName: "Acme",
    urlKey: null,
    appUserId: "app",
    appUserName: "J4",
    scopes: [],
    status: "connected",
    installedAt: NOW,
    updatedAt: NOW,
  } as LinearAgentInstall;
  yield* store.upsertInstall(install);
  yield* store.insertSession({
    sessionId: SESSION,
    organizationId: ORG,
    issueId: "issue-1",
    issueIdentifier: "ENG-1",
    issueUrl: "https://linear.app/acme/issue/ENG-1",
    teamId: null,
    kind: "thread",
    threadId: null,
    pipelineRunId: null,
    environmentId: null,
    state: "working",
    origin: "mention",
    pending: [],
    prUrls: [],
    lastActivityAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return { store, outbox: yield* LinearAgentOutbox.LinearAgentOutbox };
});

describe("LinearAgentOutbox", () => {
  it.effect("paces a burst of 200 under the bucket, in order, none lost", () => {
    const { layer, posted } = harness(() => Effect.void);
    return Effect.gen(function* () {
      const { outbox, store } = yield* seed;
      for (let n = 0; n < 200; n += 1) yield* outbox.activity(SESSION, thought(`step ${n}`));
      for (let tick = 0; tick < 150 && (yield* store.pendingOutboxCount(SESSION)) > 0; tick += 1) {
        yield* outbox.drain;
        // Never more than the burst plus the refill earned so far.
        const elapsedSeconds = (yield* Clock.currentTimeMillis) / 1000;
        assert.isAtMost(
          posted.length,
          LinearAgentOutbox.WRITE_BURST + LinearAgentOutbox.WRITES_PER_SECOND * elapsedSeconds,
        );
        yield* TestClock.adjust("1 second");
      }
      assert.strictEqual(posted.length, 200);
      assert.deepStrictEqual(
        posted.map((entry) => entry.body),
        Array.from({ length: 200 }, (_, n) => `step ${n}`),
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("waits out a 429 Retry-After before the next call, keeping order", () => {
    const { layer, posted } = harness((call) =>
      call === 0
        ? Effect.fail(
            new LinearAgentApiError({
              operation: "agentActivityCreate",
              reason: "rate-limited",
              detail: "slow down",
              retryAt: 30_000,
            }),
          )
        : Effect.void,
    );
    return Effect.gen(function* () {
      const { outbox } = yield* seed;
      yield* outbox.activity(SESSION, thought("first"));
      yield* outbox.activity(SESSION, thought("second"));
      yield* outbox.drain;
      assert.strictEqual(posted.length, 1);
      yield* TestClock.adjust("29 seconds");
      yield* outbox.drain;
      assert.strictEqual(posted.length, 1);
      yield* TestClock.adjust("1 second");
      yield* outbox.drain;
      assert.deepStrictEqual(
        posted.map((entry) => entry.body),
        ["first", "first", "second"],
      );
      assert.isAtLeast(posted[1]?.at ?? 0, 30_000);
    }).pipe(Effect.provide(layer));
  });

  it.effect("retries with the same activity id and does not resend what is done", () => {
    const { layer, posted } = harness((call) =>
      call === 0
        ? Effect.fail(
            new LinearAgentApiError({
              operation: "agentActivityCreate",
              reason: "unreachable",
              detail: "connection reset after the request was sent",
            }),
          )
        : Effect.void,
    );
    return Effect.gen(function* () {
      const { outbox, store } = yield* seed;
      yield* outbox.activity(SESSION, thought("once"), "mirror-key");
      // The same mirror key is written only once.
      assert.isFalse(yield* outbox.activity(SESSION, thought("once"), "mirror-key"));
      yield* outbox.drain;
      yield* TestClock.adjust("5 seconds");
      yield* outbox.drain;
      assert.strictEqual(posted.length, 2);
      assert.strictEqual(posted[0]?.id, posted[1]?.id);
      assert.strictEqual(yield* store.pendingOutboxCount(SESSION), 0);
      // A drain after "restart" finds nothing to send.
      yield* TestClock.adjust("1 minute");
      yield* outbox.drain;
      assert.strictEqual(posted.length, 2);
    }).pipe(Effect.provide(layer));
  });
});
