import { PgClient, PgConnection, PgPool } from "@effect/sql-pg"
import { assert, describe, it } from "@effect/vitest"
import { Cause, Clock, Effect, Fiber, Latch, Option, Queue, Redacted, References, Schedule, Tracer } from "effect"
import type * as Duration from "effect/Duration"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import type { SqlError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import * as TestClock from "effect/testing/TestClock"
import { Duplex, type DuplexOptions } from "node:stream"

const backendMessage = (tag: string, payload: Buffer): Buffer => {
  const length = Buffer.allocUnsafe(4)
  length.writeInt32BE(payload.length + 4)
  return Buffer.concat([Buffer.from(tag), length, payload])
}

const ready = Buffer.concat([
  backendMessage("R", Buffer.alloc(4)),
  backendMessage("K", Buffer.alloc(8)),
  backendMessage("Z", Buffer.from("I"))
])

const emptyQueryResult = Buffer.concat([
  backendMessage("1", Buffer.alloc(0)),
  backendMessage("2", Buffer.alloc(0)),
  backendMessage("n", Buffer.alloc(0)),
  backendMessage("C", Buffer.from("SELECT 0\0")),
  backendMessage("Z", Buffer.from("I"))
])

const completed = (tag: string, status: string) =>
  Buffer.concat([
    backendMessage("1", Buffer.alloc(0)),
    backendMessage("2", Buffer.alloc(0)),
    backendMessage("n", Buffer.alloc(0)),
    backendMessage("C", Buffer.from(`${tag}\0`)),
    backendMessage("Z", Buffer.from(status))
  ])

const waitFor = (predicate: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 100 && !predicate(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(predicate(), "background acquisition did not start")
  })

describe("PgPool failed startup", () => {
  it.live(
    "retries a stale background acquisition rather than failing an unrelated checkout",
    () =>
      Effect.scoped(Effect.gen(function*() {
        let attempts = 0
        let backgroundStarted = false
        const pool = yield* PgPool.make({
          username: "test",
          connectTimeout: "250 millis",
          minConnections: 2,
          maxConnections: 2,
          stream: () => {
            attempts++
            const attempt = attempts
            let startup = true
            const socket = new Duplex({
              read() {},
              write(_chunk: Buffer, _encoding, callback) {
                if (startup) {
                  startup = false
                  if (attempt === 2) backgroundStarted = true
                  else queueMicrotask(() => socket.push(ready))
                }
                callback()
              }
            })
            return socket
          }
        })

        // Keep the healthy session leased so the failure becomes a placeholder.
        const healthy = yield* pool.get
        yield* waitFor(() => backgroundStarted)
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 400)))

        const replacement = yield* pool.get
        assert.notStrictEqual(replacement, healthy)
        assert.strictEqual(attempts, 3)
      })),
    10_000
  )

  it.live(
    "reports a caller-owned connect failure instead of retrying indefinitely",
    () =>
      Effect.scoped(Effect.gen(function*() {
        let attempts = 0
        const pool = yield* PgPool.make({
          username: "test",
          maxConnections: 1,
          stream: () => {
            attempts++
            const socket = new Duplex({ read() {}, write() {} })
            queueMicrotask(() => socket.destroy())
            return socket
          }
        })
        const result = yield* Effect.result(pool.get)
        assert.strictEqual(result._tag, "Failure")
        if (result._tag === "Failure") {
          assert.strictEqual(result.failure.reason._tag, "ConnectionError")
          assert.strictEqual(result.failure.reason.operation, "connect")
        }
        assert.strictEqual(attempts, 1)
      })),
    10_000
  )

  it.effect("connectRetrySchedule retries connect failures until one is not retryable", () =>
    Effect.scoped(Effect.gen(function*() {
      let attempts = 0
      const pool = yield* PgPool.make({
        username: "test",
        maxConnections: 1,
        connectRetrySchedule: Schedule.recurs(5),
        stream: () => {
          // The first connect drops the socket, the second fails authentication.
          const attempt = ++attempts
          const socket = new Duplex({ read() {}, write() {} })
          queueMicrotask(() =>
            attempt === 1
              ? socket.destroy()
              : socket.push(backendMessage("E", Buffer.from("SFATAL\0C28P01\0Mpassword authentication failed\0\0")))
          )
          return socket
        }
      })
      const error = yield* Effect.flip(pool.get)
      assert.strictEqual(error.reason._tag, "AuthenticationError")
      assert.strictEqual(attempts, 2)
    })))
})

describe("PgPool acquireTimeout", () => {
  // The timeouts run on the TestClock, so opening the first connection on a
  // busy machine cannot use up the acquireTimeout before the pool is exhausted.
  it.effect("fails a checkout that waits on an exhausted pool past acquireTimeout", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.make({
        username: "test",
        maxConnections: 1,
        acquireTimeout: "100 millis",
        stream: () => {
          const socket = new Duplex({
            read() {},
            write(_chunk: Buffer, _encoding, callback) {
              queueMicrotask(() => socket.push(ready))
              callback()
            }
          })
          return socket
        }
      })
      yield* sql.reserve

      const statement = yield* Effect.forkChild(Effect.flip(sql`SELECT 1`))
      const transaction = yield* Effect.forkChild(Effect.flip(sql.withTransaction(sql`SELECT 1`)))
      yield* TestClock.adjust("100 millis")
      for (const error of [yield* Fiber.join(statement), yield* Fiber.join(transaction)]) {
        assert.strictEqual(error.reason._tag, "ConnectionError")
        assert.strictEqual(error.reason.operation, "acquireConnection")
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Reactivity.layer)
    ), 10_000)

  it.effect(
    "fails a multiplexed reservation that waits on a busy pipeline past acquireTimeout",
    () =>
      Effect.gen(function*() {
        let socket!: Duplex
        let writes = 0
        const statementSent = Latch.makeUnsafe()
        const sql = yield* PgClient.make({
          username: "test",
          maxConnections: 1,
          multiplex: true,
          acquireTimeout: "100 millis",
          stream: () => {
            socket = new Duplex({
              read() {},
              write(_chunk: Buffer, _encoding, callback) {
                if (++writes === 1) queueMicrotask(() => socket.push(ready))
                else statementSent.openUnsafe()
                callback()
              }
            })
            return socket
          }
        })
        // The shared statement stays on the wire until the backend answers it.
        const busy = yield* Effect.forkChild(sql`SELECT 1`)
        yield* statementSent.await

        // The failed reservation shares the test scope, which stays open.
        const reservation = yield* Effect.forkChild(Effect.flip(sql.reserve))
        yield* TestClock.adjust("100 millis")
        const error = yield* Fiber.join(reservation)
        assert.strictEqual(error.reason._tag, "ConnectionError")
        assert.strictEqual(error.reason.operation, "acquireConnection")

        socket.push(emptyQueryResult)
        yield* Fiber.join(busy)
        yield* Effect.scoped(sql.reserve)
      }).pipe(
        Effect.scoped,
        Effect.provide(Reactivity.layer)
      ),
    10_000
  )
})

describe("PgPool connection spans", () => {
  // A server that holds each connection's startup until the test answers it, so
  // the test decides when a connect finishes and the TestClock decides how long
  // it took.
  const heldServer = Effect.map(Queue.unbounded<Effect.Effect<void>>(), (startups) => ({
    startups,
    stream: () => {
      let startup = true
      const socket = new Duplex({
        read() {},
        write(_chunk: Buffer, _encoding, callback) {
          if (startup) {
            startup = false
            Queue.offerUnsafe(startups, Effect.sync(() => socket.push(ready)))
          }
          callback()
        }
      })
      return socket
    }
  }))

  const recording = () => {
    const spans: Array<Tracer.NativeSpan> = []
    const roots = new WeakSet<Tracer.NativeSpan>()
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        if (options.root) roots.add(span)
        return span
      }
    })
    return {
      tracer,
      spans,
      named: (name: string) => spans.filter((span) => span.name === name),
      isRoot: (span: Tracer.NativeSpan) => roots.has(span)
    }
  }

  const emptyQueryStream = () => {
    let startup = true
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        if (startup) {
          startup = false
          queueMicrotask(() => socket.push(ready))
        } else if (chunk[0] === 0x50) {
          queueMicrotask(() => socket.push(emptyQueryResult))
        }
        callback()
      }
    })
    return socket
  }

  it.effect.each([
    {
      name: "pooled URL-only",
      make: PgClient.make,
      config: { url: Redacted.make("postgres://postgres:postgres@127.0.0.1:55415/app") },
      expected: ["app", "app", "127.0.0.1", 55415]
    },
    {
      name: "single-connection URL-only",
      make: PgClient.makeClient,
      config: { url: Redacted.make("postgres://postgres:postgres@127.0.0.1:55415/app") },
      expected: ["app", "app", "127.0.0.1", 55415]
    },
    {
      name: "URL query parameters override authority and path",
      make: PgClient.make,
      config: { url: Redacted.make("postgres://test@original:5433/original?host=query&port=55416&dbname=query_db") },
      expected: ["query_db", "query_db", "query", 55416]
    },
    {
      name: "explicit options override URL query parameters",
      make: PgClient.make,
      config: {
        url: Redacted.make("postgres://test@original:5433/original?host=query&port=55416&dbname=query_db"),
        host: "explicit",
        port: 55417,
        database: "explicit_db"
      },
      expected: ["explicit_db", "explicit_db", "explicit", 55417]
    },
    {
      name: "omitted database defaults to URL username",
      make: PgClient.make,
      config: { url: Redacted.make("postgres:///?user=app_user") },
      expected: ["app_user", "app_user", "localhost", 5432]
    },
    {
      name: "spanAttributes override connection defaults while preserving statement attributes",
      make: PgClient.make,
      config: {
        url: Redacted.make("postgres://app@pooler.internal:6432/postgres"),
        spanAttributes: {
          "db.namespace": "orders",
          "server.address": "orders-db",
          "db.query.text": "override"
        }
      },
      expected: ["orders", "orders", "orders-db", 6432]
    }
  ])("query span metadata: $name", ({ config, expected, make }) => {
    const { spans, tracer } = recording()
    return Effect.gen(function*() {
      const sql = yield* make({
        ...config,
        prepare: false,
        stream: emptyQueryStream
      })
      yield* sql`SELECT 1`
      const span = spans.find((span) => span.attributes.has("db.query.text"))!
      assert.ok(span)
      assert.deepStrictEqual([
        span.name,
        span.attributes.get("db.namespace"),
        span.attributes.get("server.address"),
        span.attributes.get("server.port")
      ], expected)
      assert.strictEqual(span.attributes.get("db.query.text"), "SELECT 1")
    }).pipe(Effect.withTracer(tracer), Effect.provide(Reactivity.layer))
  })

  it.effect.each([true, false])(
    "parents a connection opened by a pooled password provider under the provider's span (pool traced: %s)",
    (poolTraced) => {
      const { isRoot, named, tracer } = recording()
      return Effect.scoped(Effect.gen(function*() {
        const nested = Effect.scoped(PgConnection.make({ username: "test", stream: emptyQueryStream }))
        const pool = yield* PgPool.make({
          username: "test",
          stream: emptyQueryStream,
          password: nested.pipe(
            Effect.orDie,
            Effect.as(Redacted.make("pw")),
            Effect.withSpan("resolve password"),
            Effect.withTracerEnabled(true)
          )
        }).pipe(Effect.withTracerEnabled(poolTraced))
        yield* pool.get
        const [provider] = named("resolve password")
        const attempts = named("sql.connect")
        const inner = attempts[attempts.length - 1]
        assert.strictEqual(attempts.length, poolTraced ? 2 : 1)
        if (poolTraced) assert.isTrue(isRoot(attempts[0]))
        assert.isFalse(isRoot(inner))
        assert.strictEqual(Option.getOrThrow(inner.parent).spanId, provider.spanId)
      })).pipe(Effect.withTracer(tracer))
    }
  )

  it.effect("overrides queryTextValues span names with SpanNameGenerator while keeping attributes", () => {
    const { spans, tracer } = recording()
    return Effect.gen(function*() {
      const sql = yield* PgClient.make({
        url: Redacted.make("postgres://postgres:postgres@127.0.0.1:55415/app"),
        prepare: false,
        stream: emptyQueryStream
      })
      yield* sql.queryTextValues("SELECT 1")
      yield* sql.queryTextValues("SELECT 1").pipe(
        Effect.provideService(Statement.SpanNameGenerator, () => "sql.execute")
      )
      assert.deepStrictEqual(
        spans
          .filter((span) => span.attributes.has("db.query.text"))
          .map((span) => [
            span.name,
            span.attributes.get("db.namespace"),
            span.attributes.get("server.address"),
            span.attributes.get("server.port")
          ]),
        [
          ["app", "app", "127.0.0.1", 55415],
          ["sql.execute", "app", "127.0.0.1", 55415]
        ]
      )
    }).pipe(Effect.withTracer(tracer), Effect.provide(Reactivity.layer))
  })

  const traced = <A, E, R>(effect: Effect.Effect<A, E, R>, tracer: Tracer.Tracer, propagate: boolean) =>
    effect.pipe(Effect.withTracer(tracer), Effect.provideService(Statement.SpanPropagationEnabled, propagate))

  // Runs a statement whose checkout opens the pool's first session, answers the
  // connect after 40 ms, then runs a second statement on the same session.
  const firstCheckout = (
    checkout: (pool: PgPool.PgPool) => Effect.Effect<unknown, SqlError, Scope.Scope>,
    options: {
      readonly acquireTimeout?: Duration.Input | undefined
      readonly propagate?: boolean
      readonly timing?: boolean
    } = {}
  ) => {
    const { isRoot, named, tracer } = recording()
    return Effect.scoped(Effect.gen(function*() {
      const server = yield* heldServer
      const pool = yield* PgPool.make({
        username: "test",
        maxConnections: 1,
        acquireTimeout: options.acquireTimeout,
        stream: server.stream
      }).pipe(Effect.withSpan("pool startup"))
      const first = yield* Effect.forkChild(Effect.scoped(checkout(pool)).pipe(Effect.withSpan("first statement")))
      const answer = yield* Queue.take(server.startups)
      yield* TestClock.adjust("40 millis")
      yield* answer
      yield* Fiber.join(first)
      yield* Effect.scoped(pool.get).pipe(Effect.withSpan("second statement"))
      return {
        attempts: named("sql.connect"),
        connects: named("db.connect"),
        first: named("first statement")[0],
        isRoot
      }
    })).pipe(
      Effect.provideService(References.TracerTimingEnabled, options.timing ?? true),
      (effect) => traced(effect, tracer, options.propagate ?? true)
    )
  }

  it.effect("reports the connect a statement waited for under its span, only with propagation and timing", () =>
    Effect.gen(function*() {
      const use = (pool: PgPool.PgPool) => pool.use(() => Effect.void)
      for (
        const [checkout, acquireTimeout] of [
          [use, undefined],
          [use, "1 second"],
          [(pool: PgPool.PgPool) => pool.reserve, undefined]
        ] as const
      ) {
        const { attempts, connects, first, isRoot } = yield* firstCheckout(checkout, { acquireTimeout })
        assert.strictEqual(attempts.length, 1)
        assert.isTrue(isRoot(attempts[0]))
        assert.strictEqual(connects.length, 1)
        const [connect] = connects
        assert.strictEqual(Option.getOrThrow(connect.parent).spanId, first.spanId)
        assert.strictEqual(connect.status.startTime, first.status.startTime)
        assert.strictEqual(connect.attributes.get("db.client.connection.connect_time_ms"), 40)
        assert.strictEqual(connect.links[0].span.spanId, attempts[0].spanId)
      }
      const noPropagate = yield* firstCheckout(use, { propagate: false })
      assert.strictEqual(noPropagate.connects.length, 0)
      assert.strictEqual(noPropagate.attempts.length, 1)
      assert.strictEqual((yield* firstCheckout(use, { timing: false })).connects.length, 0)
    }))

  it.live("reports no connect for a session that was ready before the statement", () => {
    const { named, tracer } = recording()
    return traced(
      Effect.scoped(Effect.gen(function*() {
        const server = yield* heldServer
        const pool = yield* PgPool.make({
          username: "test",
          minConnections: 1,
          maxConnections: 2,
          stream: server.stream
        })
        yield* Effect.flatten(Queue.take(server.startups))
        // A background session gives no signal when its handshake lands, so this
        // waits for it the way the failed-startup tests above do.
        yield* Effect.sleep("50 millis")
        yield* Effect.scoped(Effect.gen(function*() {
          yield* pool.get.pipe(Effect.withSpan("ready statement"))
          const waiting = yield* Effect.forkChild(Effect.scoped(pool.get).pipe(Effect.withSpan("waiting statement")))
          yield* Effect.flatten(Queue.take(server.startups))
          yield* Fiber.join(waiting)
        }))

        const connects = named("db.connect")
        assert.strictEqual(connects.length, 1)
        assert.strictEqual(Option.getOrThrow(connects[0].parent).spanId, named("waiting statement")[0].spanId)
      })),
      tracer,
      true
    )
  })

  it.effect("reports a cold transaction's connect and control statements under its transaction span", () => {
    const { named, tracer } = recording()
    // A backend that accepts every BEGIN and COMMIT.
    const stream = () => {
      let startup = true
      const socket = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, callback) {
          if (startup) {
            startup = false
            queueMicrotask(() => socket.push(ready))
          } else if (chunk[0] === 0x50) {
            const response = chunk.includes("BEGIN") ? completed("BEGIN", "T") : completed("COMMIT", "I")
            queueMicrotask(() => socket.push(response))
          }
          callback()
        }
      })
      return socket
    }
    return traced(
      Effect.gen(function*() {
        const sql = yield* PgClient.make({
          username: "test",
          database: "app",
          maxConnections: 1,
          prepare: false,
          stream
        })
        yield* sql.withTransaction(Effect.void).pipe(Effect.withSpan("outer"))

        const [transaction] = named("sql.transaction")
        assert.deepStrictEqual(
          ["db.connect", "BEGIN app", "COMMIT app"].map((name) =>
            named(name).map((span) => Option.getOrThrow(span.parent).spanId)
          ),
          [[transaction.spanId], [transaction.spanId], [transaction.spanId]]
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(Reactivity.layer)
      ),
      tracer,
      true
    )
  })
})

describe("PgClient failed transaction cleanup", () => {
  const failed = (code: string) =>
    Buffer.concat([
      backendMessage("E", Buffer.from(`SERROR\0C${code}\0Mfailed\0\0`)),
      backendMessage("Z", Buffer.from("E"))
    ])

  // A backend whose COMMIT is rejected before it runs, as when a pooler has
  // lost the prepared statement, and whose ROLLBACK is cancelled. Both leave
  // the transaction aborted, and an aborted session rejects everything else.
  const abortingBackend = () => {
    let startup = true
    let aborted = false
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        if (startup) {
          startup = false
          queueMicrotask(() => socket.push(ready))
        } else if (chunk[0] === 0x50) {
          let response: Buffer
          if (chunk.includes("ROLLBACK") || chunk.includes("COMMIT")) {
            aborted = true
            response = failed(chunk.includes("COMMIT") ? "26000" : "57014")
          } else if (aborted) {
            response = failed("25P02")
          } else if (chunk.includes("BEGIN")) {
            response = completed("BEGIN", "T")
          } else {
            response = completed("SELECT 0", "I")
          }
          queueMicrotask(() => socket.push(response))
        }
        callback()
      }
    })
    return socket
  }

  it.effect("does not reuse a session left in an aborted transaction", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.make({ username: "test", maxConnections: 1, prepare: false, stream: abortingBackend })

      const commit = yield* sql.withTransaction(Effect.void).pipe(Effect.sandbox, Effect.flip)
      assert.isFalse(Cause.hasDies(commit))
      assert.propertyVal(Cause.squash(commit), "_tag", "SqlError")
      yield* sql`SELECT 1`

      yield* Effect.exit(sql.withTransaction(Effect.fail("body")))
      yield* sql`SELECT 1`
    }).pipe(
      Effect.scoped,
      Effect.provide(Reactivity.layer)
    ))

  it.effect("retires a session left in a pin-owned transaction without retiring closed or caller-owned ones", () =>
    Effect.scoped(Effect.gen(function*() {
      let opened = 0
      let status = "I"
      const pool = yield* PgPool.make({
        username: "test",
        maxConnections: 1,
        prepare: false,
        stream: () => {
          opened++
          status = "I"
          let startup = true
          const socket = new Duplex({
            read() {},
            write(chunk: Buffer, _encoding, callback) {
              if (startup) {
                startup = false
                queueMicrotask(() => socket.push(ready))
              } else if (chunk[0] === 0x50) {
                status = chunk.includes("BEGIN") ? "T" : "I"
                queueMicrotask(() => socket.push(completed(status === "T" ? "BEGIN" : "COMMIT", status)))
              }
              callback()
            }
          })
          return socket
        }
      })

      yield* Effect.scoped(
        Effect.flatMap(pool.reserve, (conn) => Effect.andThen(conn.query("BEGIN"), conn.query("COMMIT")))
      )

      // Caller-owned transaction: status stays T and COMMIT fails if the pin retired the session.
      yield* Effect.scoped(Effect.gen(function*() {
        const conn = yield* pool.get
        yield* conn.query("BEGIN")
        yield* Effect.scoped(conn.pin)
        assert.strictEqual(status, "T")
        yield* conn.query("COMMIT")
      }))
      assert.strictEqual(opened, 1)

      yield* Effect.scoped(Effect.flatMap(pool.reserve, (conn) => conn.query("BEGIN")))
      yield* Effect.scoped(pool.get)
      assert.strictEqual(opened, 2)
      assert.strictEqual(status, "I")
    })))
})

const readyStream = () => {
  const socket = new Duplex({
    read() {},
    write(_chunk: Buffer, _encoding, callback) {
      queueMicrotask(() => socket.push(ready))
      callback()
    }
  })
  return socket
}

describe("pool stats", () => {
  it.effect("counts a multiplexed session once however many fibers share it", () =>
    Effect.scoped(Effect.gen(function*() {
      const pool = yield* PgPool.make({ username: "test", multiplex: true, maxConnections: 2, stream: readyStream })
      yield* pool.get
      yield* pool.get
      yield* pool.get
      assert.deepStrictEqual(yield* pool.stats, { idle: 0, used: 1, acquiring: 0, pending: 0, min: 0, max: 2 })
    })))

  it.effect("PgClient.make reports the occupancy of its pool", () =>
    Effect.scoped(Effect.gen(function*() {
      const sql = yield* PgClient.make({ username: "test", maxConnections: 3, stream: readyStream })
      assert.deepStrictEqual(yield* sql.poolStats, { idle: 0, used: 0, acquiring: 0, pending: 0, min: 0, max: 3 })
      yield* Effect.scoped(Effect.gen(function*() {
        yield* sql.reserve
        assert.deepStrictEqual(yield* sql.poolStats, { idle: 0, used: 1, acquiring: 0, pending: 0, min: 0, max: 3 })
      }))
      assert.deepStrictEqual(yield* sql.poolStats, { idle: 1, used: 0, acquiring: 0, pending: 0, min: 0, max: 3 })
    })).pipe(Effect.provide(Reactivity.layer)))

  it.effect("PgClient.makeClient reports its one session as permanently leased", () =>
    Effect.scoped(Effect.gen(function*() {
      const sql = yield* PgClient.makeClient({ username: "test", stream: readyStream })
      // The snapshot describes the session, not statement activity, so it does
      // not change while work runs on it.
      const leased = { idle: 0, used: 1, acquiring: 0, pending: 0, min: 1, max: 1 }
      assert.deepStrictEqual(yield* sql.poolStats, leased)
      yield* Effect.scoped(Effect.gen(function*() {
        yield* sql.reserve
        assert.deepStrictEqual(yield* sql.poolStats, leased)
      }))
    })).pipe(Effect.provide(Reactivity.layer)))
})

describe("PgPool transport capacity", () => {
  const copyInResponse = backendMessage("G", Buffer.alloc(3))

  // A backend that completes startup and answers every Parse with `response`.
  const backend = (response: Buffer, options?: Pick<DuplexOptions, "destroy">) => {
    let startup = true
    const socket: Duplex = new Duplex({
      ...options,
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        if (startup) {
          startup = false
          queueMicrotask(() => socket.push(ready))
        } else if (chunk[0] === 0x50) {
          queueMicrotask(() => socket.push(response))
        }
        callback()
      }
    })
    return socket
  }

  it.effect.each([
    {
      name: "pool.use",
      runFirst: (pool: PgPool.PgPool) => pool.use((conn) => conn.query("SELECT 1", [], false))
    },
    {
      name: "held pool.get",
      runFirst: (pool: PgPool.PgPool) => Effect.flatMap(pool.get, (conn) => conn.query("SELECT 1", [], false))
    }
  ])("keeps physical pool capacity occupied until a retired transport closes ($name)", ({ runFirst }) => {
    let opened = 0
    let firstSocket: Duplex | undefined
    let finishDestroy: (() => void) | undefined
    const releaseClose = () => {
      const finish = finishDestroy
      finishDestroy = undefined
      finish?.()
    }

    return Effect.gen(function*() {
      const pool = yield* PgPool.make({
        username: "test",
        maxConnections: 1,
        prepare: false,
        stream: () =>
          ++opened > 1 ? backend(emptyQueryResult) : (firstSocket = backend(copyInResponse, {
            destroy(error, callback) {
              finishDestroy = () => callback(error)
            }
          }))
      })

      const failed = yield* Effect.flip(runFirst(pool))
      assert.strictEqual(failed.reason._tag, "ConnectionError")

      const successor = yield* Effect.forkChild(pool.use((conn) => conn.query("SELECT 2", [], false)))
      yield* Effect.sleep("20 millis").pipe(TestClock.withLive)

      assert.isTrue(firstSocket?.destroyed)
      assert.isFalse(firstSocket?.closed)
      assert.strictEqual(opened, 1)

      releaseClose()
      yield* Fiber.join(successor)
      assert.strictEqual(opened, 2)
    }).pipe(Effect.ensuring(Effect.sync(releaseClose)))
  })

  it.live.each([
    { name: "pool.get", checkOut: (pool: PgPool.PgPool): Effect.Effect<unknown, SqlError, Scope.Scope> => pool.get },
    { name: "pool.use", checkOut: (pool: PgPool.PgPool) => pool.use(() => Effect.void) }
  ])(
    "does not strand an expired lease when a TTL checkout is interrupted at the expiry check ($name)",
    ({ checkOut }) =>
      Effect.gen(function*() {
        let opened = 0
        let onExpiryCheck: (() => void) | undefined
        const baseClock = yield* Clock.Clock
        const hookedClock: Clock.Clock = Object.assign(Object.create(baseClock), {
          currentTimeMillisUnsafe() {
            const hook = onExpiryCheck
            onExpiryCheck = undefined
            hook?.()
            return baseClock.currentTimeMillisUnsafe()
          }
        })
        const pool = yield* PgPool.make({
          username: "test",
          maxConnections: 1,
          connectionTTL: 0,
          prepare: false,
          stream: () => {
            opened++
            return backend(emptyQueryResult)
          }
        }).pipe(Effect.provideService(Clock.Clock, hookedClock))

        yield* pool.use((conn) => conn.query("SELECT 1", [], false))

        let interruptedAtExpiry = false
        let checkout!: Fiber.Fiber<unknown, unknown>
        onExpiryCheck = () => {
          interruptedAtExpiry = true
          checkout.interruptUnsafe()
        }
        checkout = yield* Effect.forkChild(checkOut(pool))
        yield* Fiber.await(checkout)
        assert.isTrue(interruptedAtExpiry)

        yield* pool.use((conn) => conn.query("SELECT 2", [], false)).pipe(Effect.timeout("250 millis"))
        assert.strictEqual(opened, 2)
      })
  )

  it.live("closes a pool.use callback's scope with the callback on a TTL pool", () =>
    Effect.gen(function*() {
      const pool = yield* PgPool.make({
        username: "test",
        maxConnections: 1,
        connectionTTL: "1 day",
        prepare: false,
        stream: () => backend(emptyQueryResult)
      })
      // Left to the test's scope, the pin would block the next statement.
      yield* pool.use((conn) => conn.pin)
      yield* pool.use((conn) => conn.query("SELECT 1", [], false)).pipe(Effect.timeout("250 millis"))
    }))
})

describe("PgPool unconfirmed cancellation", () => {
  const cancelRequestCode = 80_877_102

  const withCancelSession = <A, E, R>(
    f: (ctx: {
      readonly held: PgConnection.PgConnection
      readonly queryStarted: Latch.Latch
      readonly cancelStarted: Latch.Latch
      readonly postStartupWrites: () => number
      readonly completeUnconfirmed: () => void
    }) => Effect.Effect<A, E, R>
  ) => {
    const queryStarted = Latch.makeUnsafe()
    const cancelStarted = Latch.makeUnsafe()
    const sockets: Array<Duplex> = []
    let session!: Duplex
    let cancel!: Duplex
    let postStartupWrites = 0

    return Effect.scoped(Effect.gen(function*() {
      const pool = yield* PgPool.make({
        username: "test",
        maxConnections: 1,
        prepare: false,
        stream: () => {
          let startup = true
          const socket = new Duplex({
            read() {},
            write(chunk: Buffer, _encoding, callback) {
              if (startup) {
                startup = false
                if (chunk.length >= 8 && chunk.readInt32BE(4) === cancelRequestCode) {
                  cancel = socket
                  cancelStarted.openUnsafe()
                } else {
                  session = socket
                  queueMicrotask(() => socket.push(ready))
                }
              } else {
                postStartupWrites++
                if (postStartupWrites === 1) queryStarted.openUnsafe()
                else if (chunk[0] !== 0x58) queueMicrotask(() => socket.push(emptyQueryResult))
              }
              callback()
            }
          })
          sockets.push(socket)
          return socket
        }
      })
      return yield* f({
        held: yield* pool.get,
        queryStarted,
        cancelStarted,
        postStartupWrites: () => postStartupWrites,
        completeUnconfirmed: () => {
          session.push(emptyQueryResult)
          cancel.destroy()
        }
      })
    })).pipe(
      Effect.ensuring(Effect.sync(() => {
        for (const socket of sockets) socket.destroy()
      })),
      Effect.timeout("5 seconds")
    )
  }

  it.live("rejects queued and follow-up queries on a held checkout after an unconfirmed cancel", () =>
    withCancelSession(Effect.fnUntraced(function*({
      cancelStarted,
      completeUnconfirmed,
      held,
      postStartupWrites,
      queryStarted
    }) {
      const original = yield* Effect.forkChild(held.query("SELECT 1"))
      yield* queryStarted.await
      const queued = yield* Effect.forkChild(Effect.flip(held.query("SELECT 2")), { startImmediately: true })
      const interruption = yield* Effect.forkChild(Fiber.interrupt(original))
      yield* cancelStarted.await

      completeUnconfirmed()
      yield* Fiber.join(interruption)

      const queuedError = yield* Fiber.join(queued)
      const followUpError = yield* Effect.flip(held.query("SELECT 3"))

      assert.strictEqual(postStartupWrites(), 1)
      assert.strictEqual(queuedError.reason._tag, "ConnectionError")
      assert.strictEqual(followUpError.reason._tag, "ConnectionError")
    })))

  it.live("preserves a completed query result and blocks an immediate follow-up after connection.interrupt", () =>
    withCancelSession(Effect.fnUntraced(function*({
      cancelStarted,
      completeUnconfirmed,
      held,
      postStartupWrites,
      queryStarted
    }) {
      const sequence = yield* Effect.forkChild(Effect.gen(function*() {
        const first = yield* held.query("SELECT 1")
        const second = yield* Effect.flip(held.query("SELECT 2"))
        return { first, second }
      }))
      yield* queryStarted.await
      const interrupting = yield* Effect.forkChild(held.interrupt)
      yield* cancelStarted.await

      completeUnconfirmed()
      yield* Fiber.join(interrupting)

      const { first, second } = yield* Fiber.join(sequence)
      assert.strictEqual(first.command, "SELECT")
      assert.strictEqual(postStartupWrites(), 1)
      assert.strictEqual(second.reason._tag, "ConnectionError")
    })))
})
