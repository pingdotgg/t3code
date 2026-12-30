import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  type Context,
  Deferred,
  type Duration,
  Effect,
  Equal,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Stream
} from "effect"
import { AsyncResult } from "effect/reactivity"
import { TestClock } from "effect/testing"
import { Query } from "effect/ui"
import { redactAST } from "effect/ui/internal/schemaRedact"
import { TestQuery } from "effect/ui/testing"

const User = Schema.Struct({ id: Schema.String, name: Schema.String })
type User = typeof User.Type
const Users = Query.Tag("users")

const flush = Effect.promise(async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
})
const advance = (duration: Duration.Input) =>
  flush.pipe(Effect.andThen(TestClock.adjust(duration)), Effect.andThen(flush))

const makeUsers = (staleTime: Duration.Input = 0) => {
  const db = { calls: 0, name: "Ann" }
  class GetUser extends Query.Service<GetUser>()(
    "users/GetUser",
    {
      args: { id: Schema.String },
      success: User,
      error: Schema.String,
      staleTime,
      tags: [Users]
    }
  ) {
    static readonly layer = this.toLayer(Effect.fnUntraced(function*({ id }) {
      db.calls++
      yield* Effect.sleep(10)
      if (id === "404") return yield* Effect.fail("not found")
      return { id, name: db.name }
    }))
  }
  return { db, GetUser }
}

/** The server's per-request cache, with its problems collected. */
const settleOnce = (problems: Array<Query.Problem.Any>) =>
  Layer.effect(
    Query.Cache,
    Effect.map(
      Query.makeCache({
        idleMs: 300_000,
        visibility: Query.makeSignal(true),
        connectivity: Query.makeSignal(true),
        report: (problem) => problems.push(problem),
        settleOnce: true
      }),
      (cache) => cache as unknown as Context.Service.Shape<typeof Query.Cache>
    )
  )

const cache = Query.Cache.useSync(Query.internals)

/** The Schema of a query result holding a snapshot of `query`, as the effect/ui runtime builds it. */
const resultSchema = (query: Query.Query.Any, label: string) =>
  Query.snapshotSchema(query, label) as Schema.Codec<unknown, unknown>

const fetchLog = Effect.map(
  TestQuery.fetches,
  (fetches) => fetches.map((fetch) => fetch.trigger)
)

describe("Query snapshots", () => {
  const { GetUser } = makeUsers()
  const def = Query.defOf(GetUser)
  const at = { args: { id: "1" }, argsKey: def.argsKey({ id: "1" }) }
  const json = Schema.toCodecJson(resultSchema(GetUser, "user"))

  it("encodes as a tuple through the query's own Schemas, and decodes to an equal snapshot", () => {
    const success = Query.makeSnapshot(
      def,
      "user",
      at,
      AsyncResult.success({ id: "1", name: "Ann" }, { timestamp: 5 })
    )
    const encoded = Schema.encodeUnknownSync(json)(success)
    assert.deepStrictEqual(encoded, [
      `{"id":"1"}`,
      0,
      { id: "1", name: "Ann" },
      5,
      false
    ])
    assert.isTrue(
      Equal.equals(Schema.decodeUnknownSync(json)(encoded), success)
    )

    const failure = Query.makeSnapshot(
      def,
      "user",
      at,
      AsyncResult.failure(Cause.fail("nope"), {
        previousSuccess: Option.some(
          AsyncResult.success({ id: "1", name: "Ann" }, { timestamp: 5 })
        )
      })
    )
    const failureEncoded = Schema.encodeUnknownSync(json)(failure)
    assert.deepStrictEqual(failureEncoded, [`{"id":"1"}`, 1, ["nope"], [{
      id: "1",
      name: "Ann"
    }, 5]])
    assert.isTrue(
      Equal.equals(Schema.decodeUnknownSync(json)(failureEncoded), failure)
    )

    const empty = Query.makeSnapshot(def, "user", undefined, undefined)
    assert.deepStrictEqual(Schema.encodeUnknownSync(json)(empty), [])
    assert.isTrue(Equal.equals(Schema.decodeUnknownSync(json)([]), empty))
  })

  it("never carries waiting, and records the patched flag only over a Success", () => {
    const waiting = Query.makeSnapshot(
      def,
      "user",
      at,
      AsyncResult.success({ id: "1", name: "Ann" }, {
        timestamp: 5,
        waiting: true
      }),
      true
    )
    const decoded = Query.snapshotData(
      Schema.decodeUnknownSync(json)(Schema.encodeUnknownSync(json)(waiting))
    )
    assert.deepStrictEqual([
      decoded?.result?.waiting,
      decoded?.patched,
      decoded?.argsKey
    ], [false, true, `{"id":"1"}`])
  })

  it("keeps waiting in memory through the type side, so a results struct built with make carries it", () => {
    const waiting = Query.makeSnapshot(
      def,
      "user",
      at,
      AsyncResult.success({ id: "1", name: "Ann" }, {
        timestamp: 5,
        waiting: true
      })
    )
    const Results = Schema.Struct({ user: resultSchema(GetUser, "user") })
    const made = Results.make({ user: waiting })
    assert.isTrue(Query.snapshotData(made.user)?.result?.waiting)
    const failing = Query.makeSnapshot(
      def,
      "user",
      at,
      AsyncResult.failure(Cause.fail("nope"), { waiting: true })
    )
    const decoded = Schema.decodeUnknownSync(resultSchema(GetUser, "user"))(
      failing
    )
    assert.isTrue(Query.snapshotData(decoded)?.result?.waiting)
  })

  it("accepts a patched value as it is, so make doesn't throw on a value PatchInvalid reported", () => {
    const patched = Query.makeSnapshot(
      def,
      "user",
      at,
      AsyncResult.success({ id: "1", name: 42 }, { timestamp: 5 }),
      true
    )
    const schema = resultSchema(GetUser, "user")
    assert.isTrue(
      Equal.equals(Schema.decodeUnknownSync(schema)(patched), patched)
    )
    const unpatched = Query.makeSnapshot(
      def,
      "user",
      at,
      AsyncResult.success({ id: "1", name: 42 }, { timestamp: 5 })
    )
    assert.throws(() => Schema.decodeUnknownSync(schema)(unpatched))
  })

  it("is branded by read and label", () => {
    class Other extends Query.Service<Other>()("users/Other", {
      args: { id: Schema.String },
      success: User,
      error: Schema.String,
      staleTime: 0
    }) {}
    const snapshot = Query.makeSnapshot(def, "user", undefined, undefined)
    assert.isTrue(Schema.is(resultSchema(GetUser, "user"))(snapshot))
    assert.isFalse(Schema.is(resultSchema(GetUser, "users"))(snapshot))
    assert.isFalse(Schema.is(resultSchema(Other, "user"))(snapshot))
    assert.isFalse(Schema.is(resultSchema(GetUser, "user"))({ user: "forged" }))
  })

  it("a Schema.Redacted in a query's args and success is redacted by the log's walk, and kept in the clear otherwise", () => {
    class GetSecret extends Query.Service<GetSecret>()("secrets/GetSecret", {
      args: { token: Schema.Redacted(Schema.String) },
      success: Schema.Struct({ value: Schema.Redacted(Schema.String) }),
      error: Schema.Never,
      staleTime: 0
    }) {}
    const secretDef = Query.defOf(GetSecret)
    const args = { token: Redacted.make("t") }
    const snapshot = Query.makeSnapshot(
      secretDef,
      "secret",
      { args, argsKey: secretDef.argsKey(args) },
      AsyncResult.success({ value: Redacted.make("v") }, { timestamp: 1 })
    )
    // The results of a component with a `secret` query, as the runtime and the log build them.
    const Results = Schema.Struct({ secret: resultSchema(GetSecret, "secret") })
    const logged = Schema.encodeUnknownSync(
      Schema.toCodecJson(
        Schema.make<Schema.Codec<unknown, unknown>>(redactAST(Results.ast))
      )
    )({ secret: snapshot })
    assert.deepStrictEqual(logged, {
      secret: [
        `{"token":{"~redacted":true}}`,
        0,
        { value: { "~redacted": true } },
        1,
        false
      ]
    })
    // Page state and history.state keep the real key and value.
    const page = Schema.encodeUnknownSync(Schema.toCodecJson(Results))({
      secret: snapshot
    })
    assert.deepStrictEqual(page, {
      secret: [`{"token":"t"}`, 0, { value: "v" }, 1, false]
    })
  })
})

describe("Query hydration", () => {
  it.effect("the server cache settles once, stores every settle and serialises it", () => {
    const { GetUser, db } = makeUsers("1 minute")
    const problems: Array<Query.Problem.Any> = []
    return Effect.gen(function*() {
      const ok = yield* GetUser.get({ id: "1" }).pipe(Effect.forkScoped)
      const missing = yield* GetUser.get({ id: "404" }).pipe(Effect.forkScoped)
      yield* advance(10)
      yield* Fiber.join(ok)
      assert.deepStrictEqual(
        yield* Fiber.await(missing),
        Exit.fail("not found")
      )
      // Never stale after, and a bare Failure nobody watches is stored.
      yield* advance("2 minutes")
      assert.deepStrictEqual(
        yield* Effect.exit(GetUser.get({ id: "404" })),
        Exit.fail("not found")
      )
      assert.deepStrictEqual(yield* GetUser.get({ id: "1" }), {
        id: "1",
        name: "Ann"
      })
      assert.strictEqual(db.calls, 2)
      yield* GetUser.invalidate({ id: "1" })
      assert.deepStrictEqual(
        problems.map((p) => [p._tag, (p as Query.InvalidateIgnored).query]),
        [
          ["InvalidateIgnored", "users/GetUser"]
        ]
      )
      assert.deepStrictEqual((yield* cache).dehydrate(), {
        "users/GetUser": [[`{"id":"1"}`, 0, { id: "1", name: "Ann" }, 10], [
          `{"id":"404"}`,
          1,
          ["not found"],
          10
        ]]
      })
    }).pipe(Effect.provide(Layer.merge(GetUser.layer, settleOnce(problems))))
  })

  it.effect("misses lists the entries still in flight, and a dead fetcher isn't one", () => {
    const { GetUser } = makeUsers("1 minute")
    class Dead extends Query.Service<Dead>()("users/Dead", {
      args: {},
      success: Schema.String,
      error: Schema.Never,
      staleTime: 0
    }) {
      static readonly layer = this.toLayer(() => Effect.die("boom"))
    }
    return Effect.gen(function*() {
      yield* GetUser.get({ id: "1" }).pipe(Effect.forkScoped)
      yield* Dead.get({}).pipe(Effect.exit, Effect.forkScoped)
      yield* flush
      assert.deepStrictEqual((yield* cache).misses(), [{
        query: "users/GetUser",
        logKey: `{"id":"1"}`
      }])
      yield* advance(10)
      assert.deepStrictEqual((yield* cache).misses(), [])
    }).pipe(
      Effect.provide(Layer.mergeAll(GetUser.layer, Dead.layer, settleOnce([])))
    )
  })

  it.effect("checkWire passes what dehydrate shipped, and names an entry that doesn't round-trip", () => {
    const { GetUser } = makeUsers("1 minute")
    return Effect.gen(function*() {
      yield* GetUser.get({ id: "1" }).pipe(Effect.forkScoped)
      yield* advance(10)
      const internals = yield* cache
      const shipped = JSON.parse(JSON.stringify(internals.dehydrate()))
      assert.deepStrictEqual(internals.checkWire(shipped), [])
      assert.deepStrictEqual(
        internals.checkWire({
          "users/GetUser": [[`{"id":"1"}`, 0, { id: 1 }, 10]]
        }),
        [
          `the entry of "users/GetUser" at {"id":"1"} failed to decode or encode again`
        ]
      )
      assert.deepStrictEqual(
        internals.checkWire({
          "users/GetUser": [[`{ "id": "1" }`, 0, { id: "1", name: "Ann" }, 10]]
        }),
        [
          `an entry of "users/GetUser" at {"id":"1"} has args that key differently once decoded`
        ]
      )
      assert.deepStrictEqual(
        internals.checkWire({ Unknown: [["{}", 0, 1, 0]] }),
        [
          `the query "Unknown" shipped entries, and this cache doesn't know it`
        ]
      )
      assert.deepStrictEqual(internals.checkWire([1]), [
        "the ~query state isn't the tuple shape"
      ])
    }).pipe(Effect.provide(Layer.merge(GetUser.layer, settleOnce([]))))
  })

  it.effect("an entry that doesn't encode is left out and reported", () => {
    class GetCount extends Query.Service<GetCount>()("counts/GetCount", {
      args: {},
      success: Schema.Number,
      error: Schema.Never,
      staleTime: 0
    }) {
      static readonly layer = this.toLayer(() => Effect.succeed("x" as unknown as number))
    }
    const problems: Array<Query.Problem.Any> = []
    return Effect.gen(function*() {
      yield* GetCount.get({})
      assert.deepStrictEqual((yield* cache).dehydrate(), {})
      assert.deepStrictEqual(problems.map((p) => p._tag), ["EncodeFailed"])
    }).pipe(Effect.provide(Layer.merge(GetCount.layer, settleOnce(problems))))
  })

  it.effect("inside the fetch-free window a hydrated entry isn't fetched, and closing it drops unwatched Failures", () => {
    const { GetUser, db } = makeUsers(0)
    return Effect.gen(function*() {
      const query = yield* cache
      yield* advance(1000)
      // Raw until the query registers.
      query.hydrate({
        "users/GetUser": [[`{"id":"1"}`, 0, { id: "1", name: "Server" }, 7], [
          `{"id":"404"}`,
          1,
          ["not found"],
          7
        ]]
      })
      assert.isTrue(query.isWindowOpen())
      const seen: Array<unknown> = []
      const watcher = yield* GetUser.changes({ id: "1" }).pipe(
        runForEach((result) => seen.push(result)),
        Effect.forkScoped
      )
      yield* advance(10)
      // The wire timestamp is display-only: the first emission equals the server's snapshot.
      assert.deepStrictEqual(seen, [
        AsyncResult.success({ id: "1", name: "Server" }, { timestamp: 7 })
      ])
      assert.deepStrictEqual(
        yield* Effect.exit(GetUser.get({ id: "404" })),
        Exit.fail("not found")
      )
      yield* GetUser.prefetch({ id: "1" })
      assert.strictEqual(db.calls, 0)

      query.closeWindow()
      assert.isUndefined(yield* TestQuery.entry(GetUser, { id: "404" }))
      // After it the entry is ordinary: stale at staleTime 0, so a get fetches.
      const fresh = yield* GetUser.get({ id: "1" }).pipe(Effect.forkScoped)
      yield* advance(10)
      assert.strictEqual((yield* Fiber.join(fresh)).name, "Ann")
      assert.deepStrictEqual(yield* fetchLog, ["get"])
      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(Layer.merge(GetUser.layer, TestQuery.layer())))
  })

  it.effect("an invalidation still fetches inside the window, and a tag drops every raw entry", () => {
    const { GetUser } = makeUsers("1 minute")
    return Effect.gen(function*() {
      const query = yield* cache
      query.hydrate({
        "users/GetUser": [[`{"id":"1"}`, 0, { id: "1", name: "Server" }, 7]],
        "other/Read": [["{}", 0, 1, 7]]
      })
      const watcher = yield* GetUser.changes({ id: "1" }).pipe(
        runForEach(() => {}),
        Effect.forkScoped
      )
      yield* advance(1)
      query.invalidate([Users])
      yield* advance(10)
      assert.deepStrictEqual(yield* fetchLog, ["invalidation"])
      // The raw entry of a query the cache never saw is gone: registering it later finds nothing.
      class Other extends Query.Service<Other>()("other/Read", {
        args: {},
        success: Schema.Number,
        error: Schema.Never,
        staleTime: "1 minute"
      }) {}
      assert.isUndefined(yield* TestQuery.entry(Other, {}))
      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(Layer.merge(GetUser.layer, TestQuery.layer())))
  })

  it.effect("static hydration has no window, and every entry has an unknown age", () => {
    const { GetUser } = makeUsers("1 minute")
    class Forever extends Query.Service<Forever>()("forever/Read", {
      args: {},
      success: Schema.Number,
      error: Schema.Never,
      staleTime: "Infinity"
    }) {
      static readonly layer = this.toLayer(() => Effect.succeed(2))
    }
    return Effect.gen(function*() {
      const query = yield* cache
      query.hydrate(
        {
          "users/GetUser": [[`{"id":"1"}`, 0, { id: "1", name: "Server" }, 7]],
          "forever/Read": [["{}", 0, 1, 7]]
        },
        { static: true }
      )
      assert.isFalse(query.isWindowOpen())
      assert.isTrue((yield* TestQuery.entry(GetUser, { id: "1" }))?.stale)
      assert.isFalse((yield* TestQuery.entry(Forever, {}))?.stale)
      assert.strictEqual(yield* Forever.get({}), 1)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(GetUser.layer, Forever.layer, TestQuery.layer())
      )
    )
  })

  it.effect("a malformed payload is ignored whole, and an entry that fails to decode is cold", () => {
    const { GetUser } = makeUsers("1 minute")
    return Effect.gen(function*() {
      const query = yield* cache
      query.hydrate({ "users/GetUser": [["{}", 2, null, 0]] })
      assert.deepStrictEqual(
        (yield* TestQuery.expectProblem("HydrationMalformed")).length,
        1
      )
      query.hydrate({
        "users/GetUser": [
          [`{"id":"1"}`, 0, { id: "1" }, 0],
          [`{"id":2}`, 0, { id: "2", name: "Bob" }, 0],
          ["not json", 0, { id: "3", name: "Cid" }, 0]
        ]
      })
      assert.isUndefined(yield* TestQuery.entry(GetUser, { id: "1" }))
      const failed = yield* TestQuery.expectProblem("HydrationDecodeFailed")
      assert.deepStrictEqual(failed.map((p) => [p.part, p.logKey]), [
        ["value", `{"id":"1"}`],
        ["args", undefined],
        ["args", undefined]
      ])
    }).pipe(Effect.provide(Layer.merge(GetUser.layer, TestQuery.layer())))
  })

  it.effect("a stream query dehydrates its first element on the server, closes the stream, and starts on the client once the window closes", () => {
    const Note = Schema.Struct({ id: Schema.String, title: Schema.String })
    type Note = typeof Note.Type
    interface StreamHandle {
      readonly emit: (title: string) => void
      closed: boolean
    }
    const streams: Array<StreamHandle> = []
    // Holds the server stream's unsubscribe, as a slow network close would.
    let unsubscribed = Effect.void
    class GetNote extends Query.StreamService<GetNote>()("notes/GetNote", {
      args: { id: Schema.String },
      success: Note,
      error: Schema.Never
    }) {
      static readonly layer = this.toLayer(({ id }) =>
        Stream.callback<Note>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const handle: StreamHandle = {
                emit: (title) => {
                  Queue.offerUnsafe(queue, { id, title })
                },
                closed: false
              }
              streams.push(handle)
              return handle
            }),
            (handle) =>
              Effect.suspend(() => {
                handle.closed = true
                return unsubscribed
              })
          )
        )
      )
    }

    return Effect.gen(function*() {
      const shipped = yield* Effect.gen(function*() {
        const release = yield* Deferred.make<void>()
        unsubscribed = Deferred.await(release)
        const got = yield* GetNote.get({ id: "1" }).pipe(Effect.forkScoped)
        yield* flush
        assert.strictEqual(streams.length, 1)
        streams[0].emit("Server")
        yield* flush
        // Stored and shipped while the unsubscribe is still running.
        assert.deepStrictEqual(yield* Fiber.join(got), {
          id: "1",
          title: "Server"
        })
        assert.isTrue(streams[0].closed)
        const out = (yield* cache).dehydrate()
        yield* Deferred.succeed(release, undefined)
        unsubscribed = Effect.void
        return out
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(GetNote.layer, settleOnce([])))
      )

      assert.deepStrictEqual(shipped, {
        "notes/GetNote": [[`{"id":"1"}`, 0, { id: "1", title: "Server" }, 0]]
      })

      yield* Effect.gen(function*() {
        const query = yield* cache
        query.hydrate(shipped)
        const watchers: Array<string | undefined> = []
        query.onFetch((event) => watchers.push(event.watcher))
        const note = query.watch(
          Query.defOf(GetNote),
          { id: "1" },
          (yield* GetNote) as never,
          () => {},
          undefined,
          { watcher: "/Note" }
        )
        const seen: Array<string> = []
        const watcher = yield* GetNote.changes({ id: "1" }).pipe(
          runForEach((result) =>
            seen.push(
              (AsyncResult.isSuccess(result)
                ? result.value.title
                : result._tag) +
                (result.waiting ? " waiting" : "")
            )
          ),
          Effect.forkScoped
        )
        yield* flush
        assert.deepStrictEqual(seen, ["Server"])
        assert.strictEqual(streams.length, 1)

        query.closeWindow()
        yield* flush
        assert.strictEqual(streams.length, 2)
        assert.deepStrictEqual(seen, ["Server", "Server waiting"])
        assert.deepStrictEqual(watchers, ["/Note"])

        streams[1].emit("Live")
        yield* flush
        assert.deepStrictEqual(seen, ["Server", "Server waiting", "Live"])
        yield* Fiber.interrupt(watcher)
        note.unregister()
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(GetNote.layer, TestQuery.layer()))
      )
    })
  })
})

describe("Query history restore", () => {
  const snapshotOf = (read: Query.Query.Any, name: string, patched = false) => {
    const def = Query.defOf(read)
    return Query.makeSnapshot(
      def,
      "user",
      { args: { id: "1" }, argsKey: def.argsKey({ id: "1" }) },
      AsyncResult.success({ id: "1", name }, { timestamp: 3 }),
      patched
    )
  }

  it.effect("a cold entry is seeded stale from a snapshot, and refetches once", () => {
    const { GetUser } = makeUsers("1 minute")
    return Effect.gen(function*() {
      const query = yield* cache
      // Never from a snapshot taken under a patch.
      assert.isFalse(query.seed(snapshotOf(GetUser, "Patched", true)))
      assert.isUndefined(yield* TestQuery.entry(GetUser, { id: "1" }))
      assert.isTrue(query.seed(snapshotOf(GetUser, "Restored")))
      // Seeding only fills a cold entry.
      assert.isFalse(query.seed(snapshotOf(GetUser, "Again")))
      const seen: Array<string> = []
      const watcher = yield* GetUser.changes({ id: "1" }).pipe(
        runForEach((result) =>
          seen.push(
            (AsyncResult.isSuccess(result) ? result.value.name : result._tag) +
              (result.waiting ? " waiting" : "")
          )
        ),
        Effect.forkScoped
      )
      yield* advance(10)
      assert.deepStrictEqual(seen, ["Restored waiting", "Ann"])
      assert.deepStrictEqual(yield* fetchLog, ["watch"])
      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(Layer.merge(GetUser.layer, TestQuery.layer())))
  })
})

describe("Query snapshot identity", () => {
  it.effect("a snapshot keeps its entry's args key through JSON text, -0 included, and seeds that entry", () => {
    class GetPoint extends Query.Service<GetPoint>()(
      "points/GetPoint",
      {
        args: { n: Schema.Number },
        success: Schema.String,
        error: Schema.Never,
        staleTime: "1 minute"
      }
    ) {
      static readonly layer = this.toLayer(({ n }) => Effect.succeed(Object.is(n, -0) ? "minus zero" : "zero"))
    }
    const def = Query.defOf(GetPoint)
    const json = Schema.toCodecJson(resultSchema(GetPoint, "point"))
    const snapshot = Query.makeSnapshot(
      def,
      "point",
      { args: { n: -0 }, argsKey: def.argsKey({ n: -0 }) },
      AsyncResult.success("restored", { timestamp: 1 })
    )
    // Through text, as page state and history.state carry it: JSON text has no -0 in an args object.
    const text = JSON.stringify(Schema.encodeUnknownSync(json)(snapshot))
    const decoded = Schema.decodeUnknownSync(json)(JSON.parse(text))
    assert.strictEqual(Query.snapshotData(decoded)?.argsKey, `{"n":-0}`)
    assert.isTrue(Equal.equals(decoded, snapshot))
    // A key that doesn't key back to itself is rejected, not seeded under another entry.
    assert.isTrue(
      Exit.isFailure(
        Schema.decodeUnknownExit(json)([`{ "n": 0 }`, 0, "x", 1, false])
      )
    )
    return Effect.gen(function*() {
      const query = yield* cache
      assert.isTrue(query.seed(decoded))
      assert.strictEqual(
        (yield* TestQuery.entry(GetPoint, { n: -0 }))?.stored?._tag,
        "Success"
      )
      assert.isUndefined(yield* TestQuery.entry(GetPoint, { n: 0 }))
    }).pipe(Effect.provide(Layer.merge(GetPoint.layer, TestQuery.layer())))
  })

  it("a decoded snapshot's key must be the key of its args decoded all the way", () => {
    class GetTrimmed extends Query.Service<GetTrimmed>()(
      "trimmed/GetTrimmed",
      {
        args: { s: Schema.Trim },
        success: Schema.String,
        error: Schema.Never,
        staleTime: "1 minute"
      }
    ) {}
    const def = Query.defOf(GetTrimmed)
    const json = Schema.toCodecJson(resultSchema(GetTrimmed, "trimmed"))
    // " a " decodes to "a", whose key is {"s":"a"}: the snapshot would name an entry it wasn't taken from.
    assert.isTrue(
      Exit.isFailure(
        Schema.decodeUnknownExit(json)([`{"s":" a "}`, 0, "cached", 1, false])
      )
    )
    const decoded = Schema.decodeUnknownSync(json)([
      `{"s":"a"}`,
      0,
      "cached",
      1,
      false
    ])
    assert.deepStrictEqual(Query.snapshotData(decoded)?.args, { s: "a" })
    assert.strictEqual(
      Query.snapshotData(decoded)?.argsKey,
      def.argsKey({ s: "a" })
    )
  })

  it("a snapshot of an entry keyed with an optional undefined dropped encodes as the key does", () => {
    // Accepts a missing page, and rejects one that is present and undefined.
    const Args = Schema.Struct({
      id: Schema.String,
      page: Schema.optional(Schema.Number)
    }).check(
      Schema.makeFilter((args) => !("page" in args) || args.page !== undefined)
    )
    class GetPage extends Query.Service<GetPage>()(
      "pages/GetPage",
      {
        args: Args,
        success: Schema.String,
        error: Schema.Never,
        staleTime: "1 minute"
      }
    ) {}
    const def = Query.defOf(GetPage)
    const json = Schema.toCodecJson(resultSchema(GetPage, "page"))
    const args = { id: "1", page: undefined }
    const snapshot = Query.makeSnapshot(
      def,
      "page",
      { args, argsKey: def.argsKey(args) },
      AsyncResult.success("one", { timestamp: 1 })
    )
    const encoded = Schema.encodeUnknownSync(json)(snapshot)
    assert.deepStrictEqual(encoded, [`{"id":"1"}`, 0, "one", 1, false])
    const decoded = Schema.decodeUnknownSync(json)(
      JSON.parse(JSON.stringify(encoded))
    )
    assert.strictEqual(Query.snapshotData(decoded)?.argsKey, def.argsKey(args))
  })
})

// `Stream.runForEach` with a synchronous callback.
function runForEach<A>(f: (a: A) => void) {
  return <E, R>(self: Stream.Stream<A, E, R>) => Stream.runForEach(self, (a) => Effect.sync(() => f(a)))
}
