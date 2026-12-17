import * as BrowserPersistence from "@effect/platform-browser/BrowserPersistence"
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Persistence from "effect/persistence/Persistence"
import * as Scheduler from "effect/Scheduler"
import { TestClock } from "effect/testing"
import { IDBVersionChangeEvent, indexedDB as fakeIndexedDb } from "fake-indexeddb"

const defaultDatabase = "effect_persistence"
const customDatabase = "effect_persistence_custom"

interface EntryRow {
  readonly storeId: string
  readonly id: string
  readonly value: object
  readonly expires: number | null
}

let previousIndexedDb: unknown

beforeEach(() => {
  previousIndexedDb = Reflect.get(globalThis, "indexedDB")
  Reflect.set(globalThis, "indexedDB", fakeIndexedDb)
})

afterEach(() => {
  fakeIndexedDb.deleteDatabase(defaultDatabase)
  fakeIndexedDb.deleteDatabase(customDatabase)
  if (previousIndexedDb === undefined) {
    Reflect.deleteProperty(globalThis, "indexedDB")
    return
  }
  Reflect.set(globalThis, "indexedDB", previousIndexedDb)
})

describe("BrowserPersistence", { concurrent: false }, () => {
  it.effect("set + get", () =>
    Effect.gen(function*() {
      const backing = yield* Persistence.BackingPersistence
      const store = yield* backing.make("users")

      yield* store.set("key1", { name: "Alice" }, undefined)

      const value = yield* store.get("key1")
      assert.deepStrictEqual(value, { name: "Alice" })
    }).pipe(
      Effect.provide(BrowserPersistence.layerBackingIndexedDb())
    ))

  it.effect("reports open failures as PersistenceError", () =>
    Effect.gen(function*() {
      Reflect.deleteProperty(globalThis, "indexedDB")
      const error = yield* Effect.flip(
        Effect.provide(Persistence.Persistence, BrowserPersistence.layerIndexedDb())
      )
      assert.instanceOf(error, Persistence.PersistenceError)
    }))

  it.effect("closes the connection on versionchange and reports later reads as PersistenceError", () =>
    withStore("users", undefined, (store) =>
      Effect.gen(function*() {
        yield* store.set("key1", { name: "Alice" }, undefined)
        yield* deleteDatabase(defaultDatabase)
        const error = yield* Effect.flip(store.get("key1"))
        assert.instanceOf(error, Persistence.PersistenceError)
        assert.propertyVal(error.cause, "name", "InvalidStateError")
      })))

  it.effect("waits after blocked and succeeds once the blocking connection closes", () =>
    withDatabase(customDatabase, (held) =>
      Effect.gen(function*() {
        let openRequest: IDBOpenDBRequest | undefined
        const indexedDB = Object.assign(Object.create(fakeIndexedDb), {
          open: (name: string, version?: number) => {
            openRequest = fakeIndexedDb.open(name, version)
            return openRequest
          }
        })
        Reflect.set(globalThis, "indexedDB", indexedDB)

        const deleted = yield* startBlockedDelete(customDatabase)
        const opening = yield* Effect.forkChild(
          withStore("users", { database: customDatabase }, (store) =>
            store.set("key1", { name: "Alice" }, undefined).pipe(Effect.andThen(store.get("key1"))))
        )
        yield* Effect.yieldNow
        assert.isDefined(openRequest)
        openRequest.dispatchEvent(new IDBVersionChangeEvent("blocked"))
        yield* Effect.yieldNow
        assert.isUndefined(opening.pollUnsafe())

        held.close()
        yield* deleted
        assert.deepStrictEqual(yield* Fiber.join(opening), { name: "Alice" })
      })))

  it.effect("interrupts acquisition and closes connections delivered after or during cancellation", () =>
    Effect.gen(function*() {
      const baseScheduler = yield* Scheduler.Scheduler
      let yieldNext = false
      const scheduler: Scheduler.Scheduler = {
        executionMode: baseScheduler.executionMode,
        makeDispatcher: () => baseScheduler.makeDispatcher(),
        shouldYield: (fiber) => {
          if (yieldNext) {
            yieldNext = false
            return true
          }
          return baseScheduler.shouldYield(fiber)
        }
      }

      const startPendingOpen = Effect.gen(function*() {
        let closed = false
        const request = {
          result: undefined as IDBDatabase | undefined,
          onsuccess: null as (() => void) | null
        }
        const db = {
          close: () => {
            closed = true
          }
        } as IDBDatabase
        Reflect.set(globalThis, "indexedDB", { open: () => request })

        const opening = yield* Effect.provide(
          Effect.void,
          BrowserPersistence.layerBackingIndexedDb({ database: customDatabase })
        ).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        assert.isFunction(request.onsuccess)
        return {
          opening,
          deliver: () => {
            request.result = db
            request.onsuccess?.()
          },
          isClosed: () => closed
        }
      })

      const afterCancel = yield* startPendingOpen
      yield* Fiber.interrupt(afterCancel.opening)
      assert.isFalse(afterCancel.isClosed())
      afterCancel.deliver()
      assert.isTrue(afterCancel.isClosed())

      const duringHandoff = yield* startPendingOpen
      yieldNext = true
      duringHandoff.deliver()
      assert.isFalse(yieldNext)
      yield* Fiber.interrupt(duringHandoff.opening)
      assert.isTrue(Exit.isFailure(yield* Fiber.await(duringHandoff.opening)))
      assert.isTrue(duringHandoff.isClosed())
    }))

  it.effect("rolls back setMany when a request throws synchronously", () =>
    withStore("users", undefined, (store) =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(store.setMany([
          ["key1", { name: "Alice" }, undefined],
          ["key2", { notCloneable: () => "Bob" }, undefined]
        ]))

        assert.instanceOf(error, Persistence.PersistenceError)
        assert.propertyVal(error.cause, "name", "DataCloneError")
        assert.isUndefined(yield* store.get("key1"))
      })))

  it.effect("setMany + getMany preserves order, missing keys, and duplicates", () =>
    Effect.gen(function*() {
      const backing = yield* Persistence.BackingPersistence
      const store = yield* backing.make("users")

      yield* store.setMany([
        ["key1", { name: "Alice" }, undefined],
        ["key2", { name: "Bob" }, undefined],
        ["key3", { name: "Charlie" }, undefined]
      ])

      const values = yield* store.getMany(["key3", "missing", "key1", "key1", "key2"])
      assert.deepStrictEqual(values, [
        { name: "Charlie" },
        undefined,
        { name: "Alice" },
        { name: "Alice" },
        { name: "Bob" }
      ])
    }).pipe(
      Effect.provide(BrowserPersistence.layerBackingIndexedDb())
    ))

  it.effect("remove", () =>
    Effect.gen(function*() {
      const backing = yield* Persistence.BackingPersistence
      const store = yield* backing.make("users")

      yield* store.setMany([
        ["key1", { name: "Alice" }, undefined],
        ["key2", { name: "Bob" }, undefined]
      ])

      yield* store.remove("key1")

      const values = yield* store.getMany(["key1", "key2"])
      assert.deepStrictEqual(values, [undefined, { name: "Bob" }])
    }).pipe(
      Effect.provide(BrowserPersistence.layerBackingIndexedDb())
    ))

  it.effect("clear only affects the current storeId", () =>
    Effect.gen(function*() {
      const backing = yield* Persistence.BackingPersistence
      const storeA = yield* backing.make("store-a")
      const storeB = yield* backing.make("store-b")

      yield* storeA.set("shared", { owner: "A" }, undefined)
      yield* storeA.set("only-a", { owner: "A" }, undefined)
      yield* storeB.set("shared", { owner: "B" }, undefined)

      yield* storeA.clear

      assert.deepStrictEqual(yield* storeA.get("shared"), undefined)
      assert.deepStrictEqual(yield* storeA.get("only-a"), undefined)
      assert.deepStrictEqual(yield* storeB.get("shared"), { owner: "B" })
    }).pipe(
      Effect.provide(BrowserPersistence.layerBackingIndexedDb())
    ))

  it.effect("TTL expiry performs lazy deletion", () =>
    Effect.gen(function*() {
      const backing = yield* Persistence.BackingPersistence
      const store = yield* backing.make("users")

      yield* store.set("ttl-key", { name: "expiring" }, Duration.seconds(10))

      const rowBefore = yield* getRawEntry(defaultDatabase, "users", "ttl-key").pipe(Effect.orDie)
      assert.isTrue(rowBefore !== undefined)

      yield* TestClock.adjust(Duration.seconds(11))

      const expired = yield* store.get("ttl-key")
      assert.deepStrictEqual(expired, undefined)

      const rowAfter = yield* getRawEntry(defaultDatabase, "users", "ttl-key").pipe(Effect.orDie)
      assert.deepStrictEqual(rowAfter, undefined)
    }).pipe(
      Effect.provide(BrowserPersistence.layerBackingIndexedDb())
    ))

  it.effect("store isolation across storeIds", () =>
    Effect.gen(function*() {
      const backing = yield* Persistence.BackingPersistence
      const storeA = yield* backing.make("store-a")
      const storeB = yield* backing.make("store-b")

      yield* storeA.set("same-key", { value: "A" }, undefined)
      yield* storeB.set("same-key", { value: "B" }, undefined)

      yield* storeA.remove("same-key")

      assert.deepStrictEqual(yield* storeA.get("same-key"), undefined)
      assert.deepStrictEqual(yield* storeB.get("same-key"), { value: "B" })
    }).pipe(
      Effect.provide(BrowserPersistence.layerBackingIndexedDb())
    ))

  it.effect("custom database option", () =>
    Effect.gen(function*() {
      yield* withStore("users", undefined, (store) => store.set("shared", { database: "default" }, undefined))

      yield* withStore("users", { database: customDatabase }, (store) =>
        store.set("shared", { database: "custom" }, undefined))

      const fromDefault = yield* withStore("users", undefined, (store) =>
        store.get("shared"))
      const fromCustom = yield* withStore("users", { database: customDatabase }, (store) =>
        store.get("shared"))

      assert.deepStrictEqual(fromDefault, { database: "default" })
      assert.deepStrictEqual(fromCustom, { database: "custom" })
    }))
})

const withStore = <A, E>(
  storeId: string,
  options: {
    readonly database?: string | undefined
  } | undefined,
  f: (store: Persistence.BackingPersistenceStore) => Effect.Effect<A, E>
) =>
  Effect.gen(function*() {
    const backing = yield* Persistence.BackingPersistence
    const store = yield* backing.make(storeId)
    return yield* f(store)
  }).pipe(Effect.provide(BrowserPersistence.layerBackingIndexedDb(options)))

const withDatabase = <A, R>(
  database: string,
  f: (db: IDBDatabase) => Effect.Effect<A, unknown, R>
): Effect.Effect<A, unknown, R> =>
  Effect.acquireUseRelease(
    idbRequest(() => globalThis.indexedDB.open(database, 1)),
    f,
    (db) => Effect.sync(() => db.close())
  )

const getRawEntry = (database: string, storeId: string, id: string): Effect.Effect<EntryRow | undefined, unknown> =>
  withDatabase(
    database,
    (db) => idbRequest(() => db.transaction("entries", "readonly").objectStore("entries").get([storeId, id]))
  )

const idbRequest = <A>(evaluate: () => IDBRequest<A>): Effect.Effect<A, unknown> =>
  Effect.flatMap(
    Effect.try({
      try: evaluate,
      catch: (cause) => cause
    }),
    (request) =>
      Effect.callback<A, unknown>((resume) => {
        if (request.readyState === "done") {
          resume(Effect.succeed(request.result))
          return
        }
        request.onsuccess = () => resume(Effect.succeed(request.result))
        request.onerror = () => resume(Effect.fail(request.error))
      })
  )

const deleteDatabase = (database: string): Effect.Effect<void, Error> =>
  Effect.callback((resume) => {
    const request = globalThis.indexedDB.deleteDatabase(database)
    request.onsuccess = () => resume(Effect.void)
    request.onerror = () => resume(Effect.fail(new Error("Could not delete the database", { cause: request.error })))
    request.onblocked = () => resume(Effect.fail(new Error("A connection blocked database deletion")))
  })

const startBlockedDelete = (database: string): Effect.Effect<Effect.Effect<void>> =>
  Effect.callback((resume) => {
    const request = fakeIndexedDb.deleteDatabase(database)
    const deleted = new Promise<void>((resolve) => {
      request.onsuccess = () => resolve()
    })
    request.onblocked = () => resume(Effect.succeed(Effect.promise(() => deleted)))
  })
