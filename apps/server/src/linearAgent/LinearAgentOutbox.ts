/**
 * Ordered, durable delivery of agent activities to Linear. One row in flight per session, FIFO by
 * sequence, retried with backoff, paced by a per-workspace token bucket. Rows carry a
 * deterministic activity id, so a retry after a crash between "Linear accepted" and "marked
 * done" names the same activity.
 */
import { LinearAgentApi } from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import { activityId, type MappedActivity } from "./activityMapping.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";
import { TokenBucket } from "../issueAgent/tokenBucket.ts";
import { patchTestProgress } from "./testProgress.ts";

export const WRITES_PER_SECOND = 2;
export const WRITE_BURST = 5;
const EPHEMERAL_MIN_GAP_MS = 3_000;
const MAX_ATTEMPTS = 12;
const PLAN_MAX_ATTEMPTS = 4;
/** Linear refused the request itself; trying the same thing again will not help. */
const PERMANENT_MAX_ATTEMPTS = 2;
/** A head that is due but was not delivered (a defect) is not retried in a busy loop. */
const MIN_IDLE_MS = 1_000;

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const alreadyExists = (detail: string) => /already|exists|unique|duplicate/iu.test(detail);

export class LinearAgentOutbox extends Context.Service<
  LinearAgentOutbox,
  {
    /** False when `mirrorKey` was already mirrored, so nothing was written. */
    readonly activity: (
      sessionId: string,
      mapped: MappedActivity,
      mirrorKey?: string,
    ) => Effect.Effect<boolean>;
    readonly plan: (
      sessionId: string,
      plan: ReadonlyArray<{ readonly content: string; readonly status: string }>,
      mirrorKey?: string,
    ) => Effect.Effect<boolean>;
    readonly externalUrls: (
      sessionId: string,
      urls: {
        readonly set?: ReadonlyArray<{ readonly label: string; readonly url: string }>;
        readonly added?: ReadonlyArray<{ readonly label: string; readonly url: string }>;
      },
      mirrorKey?: string,
    ) => Effect.Effect<boolean>;
    /** Delivers what is due now, once. */
    readonly drain: Effect.Effect<void>;
    /** Starts the delivery worker if it is not running and has it look at the queue. */
    readonly start: Effect.Effect<void>;
  }
>()("t3/linearAgent/LinearAgentOutbox") {}

const make = Effect.gen(function* () {
  const store = yield* LinearAgentStore.LinearAgentStore;
  const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
  const api = yield* LinearAgentApi;
  const scope = yield* Effect.scope;
  const drainLock = yield* Semaphore.make(1);
  const buckets = new Map<string, TokenBucket>();
  const lastEphemeral = new Map<string, number>();

  const wait = Effect.fn("LinearAgentOutbox.bucketWait")(function* (organizationId: string) {
    const now = yield* Clock.currentTimeMillis;
    let bucket = buckets.get(organizationId);
    if (bucket === undefined) {
      bucket = new TokenBucket(WRITES_PER_SECOND, WRITE_BURST, now);
      buckets.set(organizationId, bucket);
    }
    return bucket.take(now);
  });

  const deliverRow = Effect.fn("LinearAgentOutbox.deliverRow")(function* (
    row: LinearAgentStore.OutboxRow,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const session = yield* store.getSession(row.sessionId);
    if (session === null) {
      yield* store.markOutboxDone(row.sessionId, row.seq, null);
      return;
    }
    const install = yield* store.getInstall(session.organizationId);
    if (install === null || install.status !== "connected") {
      // Parked, not lost: a reconnect resumes the queue.
      yield* store.rescheduleOutbox(row.sessionId, row.seq, row.attempts, now + 60_000);
      return;
    }
    const payload = row.payload;
    const ephemeral = payload.kind === "activity" && payload.ephemeral === true;
    if (ephemeral) {
      const gap = (lastEphemeral.get(row.sessionId) ?? -Infinity) + EPHEMERAL_MIN_GAP_MS - now;
      if (gap > 0) {
        yield* store.rescheduleOutbox(row.sessionId, row.seq, row.attempts, now + gap);
        return;
      }
    }
    const pause = yield* wait(session.organizationId);
    if (pause > 0) {
      yield* store.rescheduleOutbox(row.sessionId, row.seq, row.attempts, now + pause);
      return;
    }
    const call = oauth.withAccessToken(session.organizationId, (token) => {
      switch (payload.kind) {
        case "activity":
          return api.createActivity(token, {
            agentSessionId: row.sessionId,
            content: payload.content as never,
            ...(payload.ephemeral === undefined ? {} : { ephemeral: payload.ephemeral }),
            ...(payload.signal === undefined ? {} : { signal: payload.signal }),
            ...(payload.signalMetadata === undefined
              ? {}
              : { signalMetadata: payload.signalMetadata }),
            id: activityId(row.sessionId, row.seq),
          });
        case "plan":
          return api
            .updateSession(token, row.sessionId, { plan: payload.plan as never })
            .pipe(Effect.as(null));
        case "externalUrls":
          return api
            .updateSession(token, row.sessionId, {
              ...(payload.set === undefined ? {} : { externalUrls: payload.set }),
              ...(payload.added === undefined ? {} : { addedExternalUrls: payload.added }),
            })
            .pipe(Effect.as(null));
      }
    });
    const result = yield* call.pipe(Effect.result);
    const after = yield* Clock.currentTimeMillis;
    if (result._tag === "Success") {
      yield* store.markOutboxDone(row.sessionId, row.seq, result.success);
      if (ephemeral) lastEphemeral.set(row.sessionId, after);
      if (payload.kind === "activity") {
        yield* store.updateSession(row.sessionId, { lastActivityAt: isoNow(after) }, isoNow(after));
        if (payload.content["type"] === "thought") {
          yield* patchTestProgress(store, row.sessionId, { thoughtPosted: true });
        }
      }
      return;
    }
    const error = result.failure;
    const attempts = row.attempts + 1;
    if (error._tag === "LinearAgentError") {
      // The workspace needs a reconnect (or is unreachable); keep the row for when it is back.
      const delay =
        error.code === "needs-reconnect" ? 300_000 : Math.min(300_000, 2 ** attempts * 1000);
      yield* store.rescheduleOutbox(row.sessionId, row.seq, row.attempts, after + delay);
      return;
    }
    if (error._tag === "LinearAgentApiError" && error.reason === "rate-limited") {
      const retryAt = error.retryAt ?? after + Math.min(60_000, 2 ** attempts * 1000);
      yield* store.rescheduleOutbox(row.sessionId, row.seq, row.attempts, retryAt);
      return;
    }
    if (error._tag === "LinearAgentApiError" && alreadyExists(error.detail)) {
      yield* store.markOutboxDone(row.sessionId, row.seq, null);
      return;
    }
    const limit =
      error._tag === "LinearAgentApiError" && error.reason === "permanent"
        ? PERMANENT_MAX_ATTEMPTS
        : payload.kind === "plan"
          ? PLAN_MAX_ATTEMPTS
          : MAX_ATTEMPTS;
    if (attempts >= limit) {
      // The plan API is a tech preview: a plan Linear keeps rejecting is dropped, not retried forever.
      yield* Effect.logWarning("Dropping a Linear agent outbox row after repeated failures", {
        sessionId: row.sessionId,
        kind: payload.kind,
        detail: error instanceof Error ? error.message : String(error),
      });
      yield* store.markOutboxDone(row.sessionId, row.seq, null);
      return;
    }
    yield* store.rescheduleOutbox(
      row.sessionId,
      row.seq,
      attempts,
      after + Math.min(300_000, 2 ** attempts * 1000),
    );
  });

  const drainSession = Effect.fn("LinearAgentOutbox.drainSession")(function* (sessionId: string) {
    // FIFO: only the head runs, and only once it is due.
    for (;;) {
      const head = yield* store.headOfOutbox(sessionId);
      if (head === null) return;
      const now = yield* Clock.currentTimeMillis;
      if (head.nextAttemptAt > now) return;
      yield* deliverRow(head);
      const next = yield* store.headOfOutbox(sessionId);
      if (next === null || next.seq === head.seq) return;
    }
  });

  const drain: LinearAgentOutbox["Service"]["drain"] = drainLock.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      // An entry past the gap no longer delays anything, so ended sessions do not pile up here.
      for (const [sessionId, sentAt] of lastEphemeral) {
        if (now - sentAt >= EPHEMERAL_MIN_GAP_MS) lastEphemeral.delete(sessionId);
      }
      const sessions = yield* store.sessionsWithPending;
      yield* Effect.forEach(
        sessions,
        (sessionId) =>
          drainSession(sessionId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Linear agent outbox delivery failed", { sessionId, cause }),
            ),
          ),
        { concurrency: 4, discard: true },
      );
    }),
  );

  // One worker, woken by enqueues (coalesced in a one-slot queue) or by a timer set to the
  // earliest due head. It starts with the first enqueue, so an unused agent runs nothing.
  const wake = yield* Queue.sliding<void>(1);
  let running = false;

  const waitForWork = Effect.gen(function* () {
    const dueAt = yield* store.nextOutboxAttemptAt;
    if (dueAt === null) return yield* Queue.take(wake);
    const now = yield* Clock.currentTimeMillis;
    yield* Queue.take(wake).pipe(
      Effect.timeoutOption(Duration.millis(Math.max(dueAt - now, MIN_IDLE_MS))),
    );
  });

  const worker = Effect.forever(
    drain.pipe(
      Effect.andThen(waitForWork),
      Effect.catchDefect((defect) =>
        Effect.logWarning("Linear agent outbox worker failed", { defect }),
      ),
    ),
  );

  const start: LinearAgentOutbox["Service"]["start"] = Effect.gen(function* () {
    yield* Queue.offer(wake, undefined);
    if (running) return;
    running = true;
    yield* Effect.forkIn(worker, scope);
  });

  const enqueue = Effect.fn("LinearAgentOutbox.enqueue")(function* (
    sessionId: string,
    payload: LinearAgentStore.OutboxPayload,
    mirrorKey: string | undefined,
  ) {
    const written = yield* store.enqueue({ sessionId, payload, mirrorKey });
    if (written) yield* start;
    return written;
  });

  const activity: LinearAgentOutbox["Service"]["activity"] = (sessionId, mapped, mirrorKey) =>
    enqueue(
      sessionId,
      {
        kind: "activity",
        content: mapped.content,
        ...(mapped.ephemeral === undefined ? {} : { ephemeral: mapped.ephemeral }),
        ...(mapped.signal === undefined ? {} : { signal: mapped.signal }),
        ...(mapped.signalMetadata === undefined ? {} : { signalMetadata: mapped.signalMetadata }),
      },
      mirrorKey,
    );
  const plan: LinearAgentOutbox["Service"]["plan"] = (sessionId, items, mirrorKey) =>
    enqueue(sessionId, { kind: "plan", plan: items }, mirrorKey);
  const externalUrls: LinearAgentOutbox["Service"]["externalUrls"] = (sessionId, urls, mirrorKey) =>
    enqueue(sessionId, { kind: "externalUrls", ...urls }, mirrorKey);

  return LinearAgentOutbox.of({ activity, plan, externalUrls, drain, start });
});

export const layer = Layer.effect(LinearAgentOutbox, make);
