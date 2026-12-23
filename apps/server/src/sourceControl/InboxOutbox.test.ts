import { assert, it } from "@effect/vitest";
import { InboxError, type InboxDoneInput } from "@t3tools/contracts/inbox";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as InboxOutbox from "./InboxOutbox.ts";

const action = {
  expectedAccountId: "42",
  threadId: "700",
  updatedAt: "2026-07-01T00:00:00Z",
  repository: "example/app",
  number: 17,
} satisfies InboxDoneInput;

it.effect(
  "resumes rate-limited delivery after restart without retrying early or changing accounts",
  () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<InboxDoneInput | undefined>();
      const signal = (_accountId: string, completed?: InboxDoneInput) =>
        Queue.offer(changes, completed).pipe(Effect.asVoid);
      const sent: InboxDoneInput[] = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* InboxOutbox.make((input) => {
            sent.push(input);
            return Effect.fail(new InboxError({ reason: "rate-limited", retryAt: 120_000 }));
          }, signal);
          yield* first.done(action);
          yield* Queue.take(changes);
          yield* Queue.take(changes);
          const [entry] = yield* first.list("42");
          assert.equal(entry?.reason, "rate-limited");
          assert.equal(entry?.attempts, 1);
          assert.equal(entry?.retryAt, 120_000);
          yield* first.retry(action);
          assert.deepEqual(yield* first.list("42"), [entry]);
          assert.deepEqual(yield* first.list("43"), []);
        }),
      );

      const next = yield* InboxOutbox.make(
        (input) =>
          Effect.sync(() => {
            sent.push(input);
          }),
        signal,
      );
      yield* next.done(action);
      yield* Queue.take(changes);
      yield* TestClock.adjust("119 seconds");
      assert.deepEqual(sent, [action]);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.take(changes), action);
      assert.deepEqual(sent, [action, action]);
      assert.deepEqual(yield* next.list("42"), []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps rejected entries visible until a version-matched retry or discard", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<InboxDoneInput | undefined>();
    let calls = 0;
    const queue = yield* InboxOutbox.make(
      () => {
        calls++;
        return Effect.fail(new InboxError({ reason: "account-changed" }));
      },
      (_accountId, completed) => Queue.offer(changes, completed).pipe(Effect.asVoid),
    );
    yield* queue.done(action);
    yield* Queue.take(changes);
    yield* Queue.take(changes);
    const [entry] = yield* queue.list("42");
    assert.equal(entry?.reason, "account-changed");
    assert.isNull(entry?.retryAt);
    yield* queue.retry({ ...action, expectedAccountId: "other" });
    const stale = { ...action, updatedAt: "2026-06-30T00:00:00Z" };
    assert.equal((yield* Effect.flip(queue.discard(stale))).reason, "failed");
    yield* TestClock.adjust("1 hour");
    assert.equal(calls, 1);
    assert.deepEqual(yield* queue.list("42"), [entry]);
    yield* queue.retry(action);
    yield* TestClock.adjust(0);
    assert.equal(calls, 2);
    yield* queue.discard(action);
    assert.deepEqual(yield* queue.list("42"), []);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a late response cannot erase a newer Done for the same thread", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const completed = yield* Queue.unbounded<InboxDoneInput>();
    const newer = { ...action, updatedAt: "2026-07-02T00:00:00Z" };
    const queue = yield* InboxOutbox.make(
      (input) =>
        input.updatedAt === action.updatedAt
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      (_accountId, input) =>
        input ? Queue.offer(completed, input).pipe(Effect.asVoid) : Effect.void,
    );
    yield* queue.done(action);
    yield* Deferred.await(started);
    assert.equal((yield* Effect.flip(queue.discard(action))).reason, "failed");
    assert.lengthOf(yield* queue.list("42"), 1);
    yield* queue.done(newer);
    yield* queue.done(action);
    yield* Deferred.succeed(release, undefined);
    yield* TestClock.adjust(0);
    const [pending] = yield* queue.list("42");
    assert.equal(pending?.updatedAt, newer.updatedAt);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(yield* Queue.take(completed), newer);
    assert.deepEqual(yield* queue.list("42"), []);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
it.effect(
  "retains the action if writing the completion receipt fails and replays after the lease",
  () =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      const persisted = yield* Deferred.make<void>();
      const sql = yield* SqlClient.SqlClient;
      const receipt = sql`
      INSERT INTO github_inbox_done (account_id, thread_id, repository, number, updated_at, completed_at)
      VALUES (${action.expectedAccountId}, ${action.threadId}, ${action.repository},
              ${action.number}, ${action.updatedAt}, 1)
    `.pipe(Effect.mapError((cause) => new InboxError({ reason: "failed", cause })));
      let first = true;
      const queue = yield* InboxOutbox.make(
        () => Effect.void,
        (_, input) => {
          if (!input) return Effect.void;
          if (first) {
            first = false;
            return receipt.pipe(
              Effect.andThen(Deferred.succeed(attempted, undefined)),
              Effect.andThen(Effect.fail(new InboxError({ reason: "failed" }))),
            );
          }
          return receipt.pipe(
            Effect.andThen(Deferred.succeed(persisted, undefined)),
            Effect.asVoid,
          );
        },
      );
      yield* queue.done(action);
      yield* Deferred.await(attempted);
      yield* TestClock.adjust(0);
      assert.lengthOf(yield* queue.list("42"), 1);
      assert.lengthOf(yield* sql`SELECT * FROM github_inbox_done`, 0);
      yield* TestClock.adjust("2 minutes");
      yield* Deferred.await(persisted);
      assert.lengthOf(yield* sql`SELECT * FROM github_inbox_done`, 1);
      yield* queue.done(action);
      yield* queue.done({ ...action, updatedAt: "2026-06-30T00:00:00Z" });
      assert.deepEqual(yield* queue.list("42"), []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("never replays a row missing its activity version as a legacy mutation", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO github_inbox_outbox
      (account_id, thread_id, updated_at, created_at, retry_at)
      VALUES (${action.expectedAccountId}, ${action.threadId}, '', 0, 0)`;
    let sent = false;
    const queue = yield* InboxOutbox.make(
      () =>
        Effect.sync(() => {
          sent = true;
        }),
      () => Effect.void,
    );
    yield* TestClock.adjust(0);
    assert.isFalse(sent);
    const [failed] = yield* queue.list(action.expectedAccountId);
    assert.equal(failed?.reason, "failed");
    assert.isNull(failed?.retryAt);
    yield* queue.done(action);
    yield* TestClock.adjust("1 second");
    assert.isTrue(sent);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
