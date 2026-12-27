import { assert } from "@effect/vitest"
import type { Vitest } from "@effect/vitest"
import { Clock, type Duration, Effect, Fiber, Latch, Layer, Option, Predicate, Schedule, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"

const makeQueue = Effect.fnUntraced(
  function*(tableName: string, { lockRefreshInterval, pollInterval = "10 millis", retrySchedule }: {
    readonly pollInterval?: Duration.Input
    readonly lockRefreshInterval?: Duration.Input
    readonly retrySchedule?: Schedule.Schedule<any, number>
  } = {}) {
    const store = yield* PersistedQueue.makeStoreSql({ tableName, pollInterval, lockRefreshInterval })
    const factory = yield* PersistedQueue.makeFactory.pipe(
      Effect.provideService(PersistedQueue.PersistedQueueStore, store)
    )
    return yield* factory.make({ name: tableName, schema: Schema.String, retrySchedule })
  }
)

// waits until mid-way through a wall-clock second, so a whole-second database
// clock drops about half a second while a slow write still lands in the same
// second
const awaitMidSecond = Effect.gen(function*() {
  while (true) {
    const millis = (yield* Clock.currentTimeMillis) % 1000
    if (millis >= 500 && millis < 600) return
    yield* Effect.sleep(10)
  }
})

// allowed lag of the database clock, far below the half-second and
// multi-second errors these tests guard against
const clockTolerance = 100

// Delayed-offer timing checks that depend on how each SQL dialect reads the
// database clock. They measure with the test process's clock, which the
// database clock can trail by a few milliseconds: SQL Server's SYSDATETIME()
// advances in coarse ticks, for example. The tests run one at a time, since a
// transaction on a single-connection database would hold up the other test's
// offer.
export const suiteWith = (
  testApi: Vitest.MethodsNonLive<SqlClient.SqlClient>,
  options?: {
    /**
     * Run the SQL claim tests concurrently. Disable on dialects where parallel
     * table creation deadlocks the system catalog (e.g. SQL Server).
     */
    readonly concurrentClaims?: boolean | undefined
  }
) => {
  testApi.layer(Layer.empty, { concurrent: false, timeout: "90 seconds" })("PersistedQueue SQL delays", (it) => {
    it.effect("never delivers a delayed offer early at a second boundary", () =>
      Effect.gen(function*() {
        const queue = yield* makeQueue("effect_queue_delay_boundary")
        yield* awaitMidSecond

        const offeredAt = yield* Clock.currentTimeMillis
        yield* queue.offer("delayed", { delay: "1 second" })
        yield* queue.take(Effect.succeed)

        assert.isAtLeast((yield* Clock.currentTimeMillis) - offeredAt, 1000 - clockTolerance)
      }).pipe(TestClock.withLive), { timeout: 30000 })

    it.effect("never retries a failed job early at a second boundary", () =>
      Effect.gen(function*() {
        const queue = yield* makeQueue("effect_queue_retry_boundary", { retrySchedule: Schedule.spaced("1 second") })
        yield* queue.offer("job")

        // time both handlers, leaving out the acknowledgement writes
        const failedAt = yield* queue.take(() =>
          awaitMidSecond.pipe(Effect.andThen(Clock.currentTimeMillis), Effect.flatMap(Effect.fail))
        ).pipe(Effect.catchIf(Predicate.isNumber, Effect.succeed))
        const retriedAt = yield* queue.take(() => Clock.currentTimeMillis)

        assert.isAtLeast(retriedAt - failedAt, 1000 - clockTolerance)
      }).pipe(TestClock.withLive), { timeout: 30000 })

    it.effect("measures the delay from an offer made inside a transaction", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const queue = yield* makeQueue("effect_queue_delay_transaction")

        // the transaction starts well before the offer
        const offeredAt = yield* Effect.gen(function*() {
          yield* Effect.sleep("2 seconds")
          const offeredAt = yield* Clock.currentTimeMillis
          yield* queue.offer("delayed", { delay: "3 seconds" })
          return offeredAt
        }).pipe(sql.withTransaction)
        yield* queue.take(Effect.succeed)

        assert.isAtLeast((yield* Clock.currentTimeMillis) - offeredAt, 3000 - clockTolerance)
      }).pipe(TestClock.withLive), { timeout: 30000 })

    it.effect("wakes a waiting taker once an offer made inside a transaction commits", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        // no test waits out this poll interval: only the offer's wake-up can
        // deliver the element
        const queue = yield* makeQueue("effect_queue_commit_wake", { pollInterval: "1 hour" })
        const taken = yield* queue.take(Effect.succeed).pipe(Effect.forkScoped)

        // the transaction stays open after the offer, long enough for a wake-up
        // sent before the commit to find nothing
        yield* queue.offer("committed").pipe(
          Effect.andThen(Effect.sleep("500 millis")),
          sql.withTransaction
        )

        const value = yield* Fiber.join(taken).pipe(Effect.timeoutOption("5 seconds"))
        assert.deepStrictEqual(value, Option.some("committed"))
      }).pipe(TestClock.withLive), { timeout: 30000 })
  })

  testApi.layer(Layer.empty, { concurrent: false, timeout: "90 seconds" })("PersistedQueue SQL offers", (it) => {
    it.effect(
      "untilExecuted offers of the same new id from concurrent transactions succeed",
      () =>
        Effect.gen(function*() {
          const sql = yield* SqlClient.SqlClient
          const queue = yield* makeQueue("effect_queue_until_executed_transactions")

          // each round's id is new, so both transactions find no row for it
          for (let round = 0; round < 10; round++) {
            yield* Effect.all(
              [1, 2].map((n) =>
                queue.offer(`offer-${n}`, { id: `job-${round}`, deduplicate: "untilExecuted" }).pipe(
                  sql.withTransaction
                )
              ),
              { concurrency: "unbounded", discard: true }
            )
          }
        }).pipe(TestClock.withLive),
      { timeout: 30000 }
    )

    it.effect("an untilExecuted re-offer is atomic with concurrent default offers", () =>
      Effect.gen(function*() {
        const queue = yield* makeQueue("effect_queue_until_executed_mixed")
        const id = "mixed-id"
        yield* queue.offer("first", { id })
        yield* queue.take(Effect.succeed)

        // default offers either see the completed element or the re-offer, so
        // none of them is stored
        const reoffer = yield* queue.offer("reoffer", { id, deduplicate: "untilExecuted" }).pipe(Effect.forkChild)
        while (reoffer.pollUnsafe() === undefined) {
          yield* queue.offer("retry", { id })
        }
        yield* Fiber.join(reoffer)

        assert.strictEqual(yield* queue.take(Effect.succeed), "reoffer")
      }).pipe(TestClock.withLive), { timeout: 30000 })
  })

  // Each test isolates its table and TestClock. Backdating expires locks;
  // advancing TestClock triggers refreshes.
  testApi.layer(Layer.empty, {
    concurrent: options?.concurrentClaims ?? true,
    timeout: "90 seconds"
  })("PersistedQueue SQL claims", (it) => {
    const makeOwnershipQueue = (tableName: string) =>
      makeQueue(tableName, { lockRefreshInterval: "100 millis", retrySchedule: Schedule.spaced(0) })

    for (const [settlement, sameStore] of [["failure", true], ["failure", false], ["success", true]] as const) {
      it.effect(
        `a stale ${settlement} preserves a newer claim from ${sameStore ? "the same" : "another"} store`,
        () =>
          Effect.gen(function*() {
            const sql = (yield* SqlClient.SqlClient).withoutTransforms()
            const tableName = `effect_queue_stale_${settlement}_${sameStore ? "same" : "other"}`
            const table = sql(tableName)
            const stale = yield* makeOwnershipQueue(tableName)
            const queue = sameStore ? stale : yield* makeOwnershipQueue(tableName)
            const expireLock = sql`UPDATE ${table} SET acquired_at = '2000-01-01 00:00:00'`
            const liveLocks = sql`SELECT id FROM ${table} WHERE acquired_at > '2000-01-01 00:00:00'`
            yield* stale.offer("job", { id: "job-1" })

            const aTaken = Latch.makeUnsafe()
            const aRelease = Latch.makeUnsafe()
            const aFiber = yield* stale.take(() =>
              aTaken.open.pipe(
                Effect.andThen(aRelease.await),
                Effect.andThen(settlement === "failure" ? Effect.fail("boom") : Effect.void)
              )
            ).pipe(Effect.forkScoped)
            yield* aTaken.await.pipe(Effect.timeout("5 seconds"), TestClock.withLive)
            yield* expireLock

            const bTaken = Latch.makeUnsafe()
            const replacement = yield* queue.take(() => Effect.andThen(bTaken.open, Effect.never)).pipe(
              Effect.forkScoped
            )
            yield* bTaken.await.pipe(Effect.timeout("5 seconds"), TestClock.withLive)

            yield* aRelease.open
            yield* Fiber.await(aFiber)

            // A cleared acquired_at would allow another take despite acquired_by.
            assert.strictEqual((yield* liveLocks).length, 1)

            // Refreshing the backdated lock proves the replacement is still registered.
            yield* expireLock
            let rounds = 0
            while ((yield* liveLocks).length === 0) {
              assert.isBelow(rounds++, 100, "the replacement's lock was not refreshed")
              yield* TestClock.adjust("100 millis")
              yield* Effect.sleep("50 millis").pipe(TestClock.withLive)
            }

            // Interrupting the replacement must return the job without consuming an attempt.
            yield* Fiber.interrupt(replacement)
            const redelivered = yield* queue.take((value, metadata) => Effect.succeed({ value, ...metadata })).pipe(
              Effect.timeout("5 seconds"),
              TestClock.withLive
            )
            assert.deepStrictEqual(redelivered, { value: "job", id: "job-1", attempts: 2 })
          }).pipe(Effect.provide(TestClock.layer())),
        { timeout: 30000 }
      )
    }
  })
}
