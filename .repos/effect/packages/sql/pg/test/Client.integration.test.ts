import { PgClient, type PgConnection, PgTypes } from "@effect/sql-pg"
import { assert, expect, it } from "@effect/vitest"
import {
  Cause,
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  Schedule,
  Schema,
  Stream,
  String,
  Tracer
} from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import { Model } from "effect/schema"
import { SqlClient, SqlError, SqlModel } from "effect/sql"
import * as Statement from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { PgContainer } from "./utils.ts"

const compilerTransform = PgClient.makeCompiler(String.camelToSnake)
const transformsNested = Statement.defaultTransforms(String.snakeToCamel)
const transforms = Statement.defaultTransforms(String.snakeToCamel, false)

it.layer(PgContainer.layerClient, { timeout: "30 seconds" })("PgClient", (it) => {
  it.effect("round trips Model.DateTimeInsertFromDate through a repository", () =>
    Effect.gen(function*() {
      class Entry extends Model.Class<Entry>("Entry")({
        id: Schema.Int.pipe(Model.FieldExcept(["insert"])),
        created_at: Model.DateTimeInsertFromDate
      }) {}

      const sql = yield* PgClient.PgClient
      const repo = yield* SqlModel.makeRepository(Entry, {
        tableName: "model_timestamp",
        idColumn: "id",
        spanPrefix: "EntryRepository"
      })
      const instant = new Date("2024-05-06T07:08:09.123Z")
      yield* sql.withTransaction(Effect.gen(function*() {
        yield* sql`SET LOCAL TIME ZONE 'Europe/Berlin'`
        yield* sql`CREATE TEMP TABLE model_timestamp (id SERIAL PRIMARY KEY, created_at TIMESTAMPTZ) ON COMMIT DROP`
        const inserted = yield* repo.insert(
          Entry.insert.make({ created_at: Model.Override(DateTime.makeUnsafe(instant)) })
        )
        assert.strictEqual(DateTime.toEpochMillis(inserted.created_at), instant.getTime())
        const selected = yield* repo.findById(inserted.id)
        assert.deepStrictEqual(selected, inserted)
        assert.strictEqual(DateTime.toEpochMillis(selected.created_at), instant.getTime())
      }))
    }))

  it.effect("insert helper", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const [query, params] = sql`INSERT INTO people ${sql.insert({ name: "Tim", age: 10 })}`.compile()
      expect(query).toEqual(`INSERT INTO people ("name","age") VALUES ($1,$2)`)
      expect(params).toEqual(["Tim", 10])
    }))

  it.effect("updateValues helper", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const [query, params] = sql`UPDATE people SET name = data.name FROM ${
        sql.updateValues(
          [{ name: "Tim" }, { name: "John" }],
          "data"
        )
      }`.compile()
      expect(query).toEqual(
        `UPDATE people SET name = data.name FROM (values ($1),($2)) AS "data"("name")`
      )
      expect(params).toEqual(["Tim", "John"])
    }))

  it.effect("updateValues helper returning", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const [query, params] = sql`UPDATE people SET name = data.name FROM ${
        sql.updateValues(
          [{ name: "Tim" }, { name: "John" }],
          "data"
        ).returning("*")
      }`.compile()
      expect(query).toEqual(
        `UPDATE people SET name = data.name FROM (values ($1),($2)) AS "data"("name") RETURNING *`
      )
      expect(params).toEqual(["Tim", "John"])
    }))

  it.effect("update helper", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      let result = sql`UPDATE people SET ${sql.update({ name: "Tim" })}`.compile()
      expect(result[0]).toEqual(`UPDATE people SET "name" = $1`)
      expect(result[1]).toEqual(["Tim"])

      result = sql`UPDATE people SET ${sql.update({ name: "Tim", age: 10 }, ["age"])}`.compile()
      expect(result[0]).toEqual(`UPDATE people SET "name" = $1`)
      expect(result[1]).toEqual(["Tim"])
    }))

  it.effect("update helper returning", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const result = sql`UPDATE people SET ${sql.update({ name: "Tim" }).returning("*")}`.compile()
      expect(result[0]).toEqual(`UPDATE people SET "name" = $1 RETURNING *`)
      expect(result[1]).toEqual(["Tim"])
    }))

  it.effect("binds string and empty arrays using the type inferred by PostgreSQL", () =>
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const id = "6f1c1b7e-8a37-4b8e-9d4c-1b2a3c4d5e6f"
      assert.deepStrictEqual(yield* sql`SELECT ${id}::uuid = ANY(${[id]}) AS matches`, [{ matches: true }])
      assert.deepStrictEqual(yield* sql`SELECT ${id}::uuid = ANY(${[]}) AS matches`, [{ matches: false }])
      const values = ["a\"b\\c", "NULL", null, "", "{x,y}", " padded "]
      assert.deepStrictEqual(yield* sql`SELECT ${values}::text[] AS values`, [{ values }])
      assert.deepStrictEqual(yield* sql`SELECT ${["a", PgTypes.text("b")]} AS items`, [{ items: ["a", "b"] }])
    }))

  it.effect("array helper", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const [query, params] = sql`SELECT * FROM ${sql("people")} WHERE id IN ${sql.in([1, 2, "string"])}`.compile()
      expect(query).toEqual(`SELECT * FROM "people" WHERE id IN ($1,$2,$3)`)
      expect(params).toEqual([1, 2, "string"])
    }))

  it.effect("array helper with column", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      let result = sql`SELECT * FROM ${sql("people")} WHERE ${sql.in("id", [1, 2, "string"])}`.compile()
      expect(result[0]).toEqual(`SELECT * FROM "people" WHERE "id" IN ($1,$2,$3)`)
      expect(result[1]).toEqual([1, 2, "string"])

      result = sql`SELECT * FROM ${sql("people")} WHERE ${sql.in("id", [])}`.compile()
      expect(result[0]).toEqual(`SELECT * FROM "people" WHERE 1=0`)
      expect(result[1]).toEqual([])
    }))

  it.effect("and", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const now = new Date()
      const result = sql`SELECT * FROM ${sql("people")} WHERE ${
        sql.and([
          sql.in("name", ["Tim", "John"]),
          sql`created_at < ${now}`
        ])
      }`.compile()
      expect(result[0]).toEqual(`SELECT * FROM "people" WHERE ("name" IN ($1,$2) AND created_at < $3)`)
      expect(result[1]).toEqual(["Tim", "John", now])
    }))

  it("transform nested", () => {
    assert.deepEqual(
      transformsNested.array([
        {
          a_key: 1,
          nested: [{ b_key: 2 }],
          arr_primitive: [1, "2", true]
        }
      ]) as any,
      [
        {
          aKey: 1,
          nested: [{ bKey: 2 }],
          arrPrimitive: [1, "2", true]
        }
      ]
    )
  })

  it("transform non nested", () => {
    assert.deepEqual(
      transforms.array([
        {
          a_key: 1,
          nested: [{ b_key: 2 }],
          arr_primitive: [1, "2", true]
        }
      ]) as any,
      [
        {
          aKey: 1,
          nested: [{ b_key: 2 }],
          arrPrimitive: [1, "2", true]
        }
      ]
    )

    assert.deepEqual(
      transforms.array([
        {
          json_field: {
            test_value: [1, true, null, "text"],
            test_nested: {
              test_value: [1, true, null, "text"]
            }
          }
        }
      ]) as any,
      [
        {
          jsonField: {
            test_value: [1, true, null, "text"],
            test_nested: {
              test_value: [1, true, null, "text"]
            }
          }
        }
      ]
    )
  })

  it.effect("insert fragments", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const [query, params] = sql`INSERT INTO people ${
        sql.insert({
          name: "Tim",
          age: 10,
          json: sql.json({ a: 1 })
        })
      }`.compile()
      assert.strictEqual(
        query,
        "INSERT INTO people (\"name\",\"age\",\"json\") VALUES ($1,$2,$3)"
      )
      assert.lengthOf(params, 3)
    }))

  it.effect("update fragments", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const now = new Date()
      const [query, params] = sql`UPDATE people SET json = data.json FROM ${
        sql.updateValues(
          [{ json: sql.json({ a: 1 }) }, { json: sql.json({ b: 1 }) }],
          "data"
        )
      } WHERE created_at > ${now}`.compile()
      assert.strictEqual(
        query,
        `UPDATE people SET json = data.json FROM (values ($1),($2)) AS "data"("json") WHERE created_at > $3`
      )
      assert.lengthOf(params, 3)
    }))

  it.effect("onDialect", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      assert.strictEqual(
        sql.onDialect({
          sqlite: () => "A",
          pg: () => "B",
          mysql: () => "C",
          mssql: () => "D",
          clickhouse: () => "E"
        }),
        "B"
      )
      assert.strictEqual(
        sql.onDialectOrElse({
          orElse: () => "A",
          pg: () => "B"
        }),
        "B"
      )
    }))

  it.effect("identifier transform", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const [query] = compilerTransform.compile(
        sql`SELECT * from ${sql("peopleTest")}`,
        false
      )
      expect(query).toEqual(`SELECT * from "people_test"`)
    }))

  it.effect("jsonb", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const rows = yield* sql<{ json: unknown }>`select ${sql.json({ testValue: 123 })}::jsonb as json`
      expect(rows[0].json).toEqual({ testValue: 123 })
    }))

  it.effect("reads scalar enums as strings without registering their OIDs", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      yield* sql.withTransaction(Effect.gen(function*() {
        yield* sql`CREATE TYPE capability_scalar AS ENUM ('use_key', 'manage', 'gérer')`
        const rows = yield* sql`
          SELECT 'use_key'::capability_scalar AS capability,
                 ${"gérer"}::capability_scalar AS bound,
                 NULL::capability_scalar AS nullable
        `
        yield* sql`DROP TYPE capability_scalar`
        assert.deepStrictEqual(rows, [{ capability: "use_key", bound: "gérer", nullable: null }])
      }))
    }))

  it.effect("reads anonymous records and record arrays", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const rows = yield* sql`
        SELECT ROW(1, 'a', NULL::int4, ROW(true, ARRAY[1, 2])) AS record,
               ARRAY[ROW(1, 'a'), ROW(2, 'b')] AS records
      `
      assert.deepStrictEqual(rows, [{ record: [1, "a", null, [true, [1, 2]]], records: [[1, "a"], [2, "b"]] }])
    }))

  it.effect("reads and binds built-in ranges and multiranges", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const tsLower = new Date("2026-01-01T00:00:00.000Z")
      const tsUpper = new Date("2026-01-02T12:30:00.000Z")
      const boundDateRange: PgTypes.Range<string> = {
        lower: "2026-01-01",
        upper: null,
        lowerInclusive: true,
        upperInclusive: false,
        empty: false
      }
      const boundMultirange: ReadonlyArray<PgTypes.Range<number>> = [
        { lower: 1, upper: 5, lowerInclusive: true, upperInclusive: false, empty: false },
        { lower: 10, upper: 21, lowerInclusive: true, upperInclusive: false, empty: false }
      ]
      const rows = yield* sql`
        SELECT daterange(${"2026-01-01"}::date, null) AS r,
               int4range(1, 5, '[]') AS int4_r,
               int8range(10::int8, 20::int8, '(]') AS int8_r,
               numrange(1.5, 2.5, '()') AS num_r,
               tsrange('2026-01-01 00:00:00'::timestamp, '2026-01-02 12:30:00'::timestamp, '[)') AS ts_r,
               tstzrange('2026-01-01T00:00:00Z'::timestamptz, '2026-01-02T12:30:00Z'::timestamptz, '(]') AS tstz_r,
               'empty'::int4range AS empty_r,
               int4multirange(int4range(1, 5), int4range(10, 20, '[]')) AS mr,
               ARRAY[int4range(1, 5), NULL] AS range_arr,
               ARRAY[int4multirange(int4range(1, 5)), NULL] AS mr_arr,
               ${PgTypes.daterange(boundDateRange)} AS param_r,
               ${PgTypes.int4multirange(boundMultirange)} AS param_mr
      `
      assert.deepStrictEqual(rows, [{
        r: boundDateRange,
        int4_r: { lower: 1, upper: 6, lowerInclusive: true, upperInclusive: false, empty: false },
        int8_r: { lower: 11n, upper: 21n, lowerInclusive: true, upperInclusive: false, empty: false },
        num_r: { lower: "1.5", upper: "2.5", lowerInclusive: false, upperInclusive: false, empty: false },
        ts_r: { lower: tsLower, upper: tsUpper, lowerInclusive: true, upperInclusive: false, empty: false },
        tstz_r: { lower: tsLower, upper: tsUpper, lowerInclusive: false, upperInclusive: true, empty: false },
        empty_r: { lower: null, upper: null, lowerInclusive: false, upperInclusive: false, empty: true },
        mr: boundMultirange,
        range_arr: [
          { lower: 1, upper: 5, lowerInclusive: true, upperInclusive: false, empty: false },
          null
        ],
        mr_arr: [
          [{ lower: 1, upper: 5, lowerInclusive: true, upperInclusive: false, empty: false }],
          null
        ],
        param_r: boundDateRange,
        param_mr: boundMultirange
      }])
    }))

  it.effect("reads bytea as Uint8Array", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const payload = new Uint8Array([0, 1, 254, 255])
      const rows = yield* sql`SELECT ${payload}::bytea AS payload`
      assert.instanceOf(rows[0].payload, Uint8Array)
      assert.deepStrictEqual(rows, [{ payload }])
    }))

  it.effect("stream", () =>
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql`SELECT generate_series(1, 3)`.stream.pipe(
        Stream.runCollect
      )
      expect(rows).toEqual([
        { "generate_series": 1 },
        { "generate_series": 2 },
        { "generate_series": 3 }
      ])
    }))

  it.effect("releases completed nested transaction locks", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const locks = sql`SELECT count(*)::integer AS count FROM pg_locks
        WHERE pid = pg_backend_pid() AND locktype = 'transactionid'`
      yield* sql.withTransaction(Effect.gen(function*() {
        yield* sql`CREATE TEMP TABLE savepoint_locks (value INTEGER) ON COMMIT DROP`

        yield* sql.withTransaction(sql`INSERT INTO savepoint_locks VALUES (1)`)
        assert.deepStrictEqual(yield* locks, [{ count: 1 }])

        const error = yield* sql.withTransaction(
          sql`INSERT INTO savepoint_locks VALUES (2)`.pipe(Effect.andThen(Effect.fail("rollback")))
        ).pipe(Effect.flip)
        assert.strictEqual(error, "rollback")
        assert.deepStrictEqual(yield* locks, [{ count: 1 }])

        assert.deepStrictEqual(yield* sql`SELECT value FROM savepoint_locks`, [{ value: 1 }])
      }))
    }))

  it.effect("preserves successful concurrent nested transactions", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const firstStarted = yield* Deferred.make<void>()
      const firstInserted = yield* Deferred.make<void>()

      const rows = yield* sql.withTransaction(
        Effect.gen(function*() {
          yield* sql`CREATE TEMP TABLE nested_transactions (value TEXT) ON COMMIT DROP`
          yield* Effect.all([
            sql.withTransaction(
              Effect.gen(function*() {
                yield* Deferred.succeed(firstStarted, undefined)
                yield* Effect.sleep("100 millis")
                yield* sql`INSERT INTO nested_transactions VALUES ('first')`
                yield* Deferred.succeed(firstInserted, undefined)
              })
            ),
            Deferred.await(firstStarted).pipe(
              Effect.andThen(sql.withTransaction(
                Deferred.await(firstInserted).pipe(
                  Effect.andThen(Effect.fail("rollback"))
                )
              ))
            )
          ], { concurrency: "unbounded" }).pipe(Effect.catch(() => Effect.void))
          return yield* sql<{ value: string }>`SELECT value FROM nested_transactions`
        })
      )

      assert.deepStrictEqual(rows, [{ value: "first" }])
    }).pipe(TestClock.withLive))

  it.effect("fails a transaction whose COMMIT rolls back after a caught error", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const cause = yield* sql.withTransaction(Effect.gen(function*() {
        yield* Effect.ignore(sql`SELECT 1 / 0`)
      })).pipe(Effect.sandbox, Effect.flip)

      assert.isFalse(Cause.hasDies(cause))
      assert.isTrue(Cause.hasFails(cause))
      const error = Cause.squash(cause)
      assert.instanceOf(error, SqlError.SqlError)
      assert.strictEqual(error.reason._tag, "UnknownError")
      assert.strictEqual(error.reason.operation, "commit")
    }))

  it.effect("keeps the typed error when the server ends the session in a nested transaction", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const cause = yield* sql.withTransaction(
        sql.withTransaction(sql`SELECT pg_terminate_backend(pg_backend_pid())`)
      ).pipe(Effect.sandbox, Effect.flip)

      assert.isFalse(Cause.hasDies(cause))
      assert.instanceOf(Cause.squash(cause), SqlError.SqlError)
    }))

  it.effect("afterCommit runs once other connections see the transaction's rows", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      yield* sql`CREATE TABLE after_commit_visibility (value INTEGER)`
      let seen: ReadonlyArray<{ readonly count: number }> = []

      yield* sql.withTransaction(Effect.gen(function*() {
        yield* sql`INSERT INTO after_commit_visibility VALUES (1)`
        yield* sql.afterCommit(
          sql<{ count: number }>`SELECT count(*)::integer AS count FROM after_commit_visibility`.pipe(
            Effect.map((rows) => {
              seen = rows
            }),
            Effect.orDie
          )
        )
      }))

      assert.deepStrictEqual(seen, [{ count: 1 }])
    }))

  it.effect("batch applies the current statement transformer to each statement", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const results = yield* sql.batch([sql`SELECT 1 AS value`, sql`SELECT 3 AS value`]).pipe(
        Effect.provideService(
          Statement.CurrentTransformer,
          (statement, sql) => Effect.succeed(sql.unsafe(statement.compile()[0].replace(" AS", " + 1 AS")))
        )
      )
      assert.deepStrictEqual(results, [[{ value: 2 }], [{ value: 4 }]])
    }))
})

it.layer(PgContainer.layerMakeClientUnprepared, { timeout: "30 seconds" })(
  "PgClient.makeClient without preparation",
  (it) => {
    it.effect("fails an aborted COMMIT and reuses the connection", () =>
      Effect.gen(function*() {
        const sql = yield* PgClient.PgClient
        const cause = yield* sql.withTransaction(Effect.gen(function*() {
          yield* Effect.ignore(sql`SELECT 1 / 0`)
        })).pipe(Effect.sandbox, Effect.flip)

        assert.isFalse(Cause.hasDies(cause))
        assert.isTrue(Cause.hasFails(cause))
        const error = Cause.squash(cause)
        assert.instanceOf(error, SqlError.SqlError)
        assert.strictEqual(error.reason._tag, "UnknownError")
        assert.strictEqual(error.reason.operation, "commit")

        const rows = yield* sql.withTransaction(sql<{ value: number }>`SELECT 1 AS value`)
        assert.deepStrictEqual(rows, [{ value: 1 }])
      }))
  }
)

it.layer(PgContainer.layerMakeClient, { timeout: "30 seconds" })("PgClient.makeClient", (it) => {
  it.effect("connects before executing queries", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const rows = yield* sql<{ value: number }>`SELECT 1 AS value`
      assert.deepStrictEqual(rows, [{ value: 1 }])
    }))

  it.effect("skips prepared statements for unprepared executions only", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const rows = sql<{ unprepared_row: number }>`SELECT ${1}::int4 AS unprepared_row`
      const values = sql`SELECT ${2}::int4 AS unprepared_values`
      const preparedStatements = sql<{ statement: string }>`
        SELECT statement FROM pg_prepared_statements
        WHERE statement IN (
          'SELECT $1::int4 AS unprepared_row',
          'SELECT $1::int4 AS unprepared_values'
        )
        ORDER BY statement
      `

      assert.deepStrictEqual(yield* rows.unprepared, [{ unprepared_row: 1 }])
      assert.deepStrictEqual(yield* values.valuesUnprepared, [[2]])
      assert.deepStrictEqual(yield* preparedStatements, [])

      assert.deepStrictEqual(yield* rows, [{ unprepared_row: 1 }])
      assert.deepStrictEqual(yield* values.values, [[2]])
      assert.deepStrictEqual(yield* preparedStatements, [
        { statement: "SELECT $1::int4 AS unprepared_row" },
        { statement: "SELECT $1::int4 AS unprepared_values" }
      ])
    }))

  it.effect("pins the primary connection for streams by default", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const streamStarted = yield* Deferred.make<void>()
      const releaseStream = yield* Deferred.make<void>()
      const streamFiber = yield* sql<{ value: number }>`SELECT generate_series(1, 2) AS value`.stream.pipe(
        Stream.tap(() =>
          Effect.andThen(
            Deferred.succeed(streamStarted, undefined),
            Deferred.await(releaseStream)
          )
        ),
        Stream.runCollect,
        Effect.forkScoped
      )

      yield* Deferred.await(streamStarted)
      const rows = yield* sql<{ value: number }>`SELECT 1 AS value`.pipe(
        Effect.timeoutOption("100 millis")
      )
      yield* Deferred.succeed(releaseStream, undefined)
      yield* Fiber.join(streamFiber)

      assert.isTrue(Option.isNone(rows))
    }).pipe(TestClock.withLive))

  it.effect("times out a queued stream before the transaction connection is released", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      yield* sql.withTransaction(Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holder = yield* sql`SELECT 1`.stream.pipe(
          Stream.runForEach(() => Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release))),
          Effect.forkChild
        )
        yield* Deferred.await(started)
        const queued = yield* sql`SELECT 2`.stream.pipe(Stream.runDrain, Effect.timeoutOption(10), Effect.forkChild)
        yield* TestClock.adjust(10)
        const completedWhileQueued = queued.pollUnsafe() !== undefined
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        assert.isTrue(Option.isNone(yield* Fiber.join(queued)))
        assert.isTrue(completedWhileQueued, "stream timeout waited for the connection")
        assert.deepStrictEqual(yield* sql`SELECT 3 AS value`, [{ value: 3 }])
      }))
    }))

  it.effect("serializes transactions on its single connection", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const firstBodyStarted = yield* Deferred.make<void>()
      const releaseFirstBody = yield* Deferred.make<void>()
      const secondBodyStarted = yield* Deferred.make<void>()

      const first = yield* sql.withTransaction(Effect.gen(function*() {
        yield* Deferred.succeed(firstBodyStarted, undefined)
        yield* Deferred.await(releaseFirstBody)
      })).pipe(Effect.forkScoped)
      yield* Deferred.await(firstBodyStarted)
      const second = yield* sql.withTransaction(
        Deferred.succeed(secondBodyStarted, undefined)
      ).pipe(Effect.forkScoped)

      const overlap = yield* Deferred.await(secondBodyStarted).pipe(
        Effect.timeoutOption("100 millis"),
        TestClock.withLive
      )
      yield* Deferred.succeed(releaseFirstBody, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)

      assert.isTrue(Option.isNone(overlap))
    }))

  // A transaction pooler moves the session to another server between
  // transactions, where the statements prepared on the last one do not exist.
  it.effect("ends transactions whose prepared statements went missing", () =>
    Effect.gen(function*() {
      // Its own session, so `DEALLOCATE ALL` cannot affect concurrent tests.
      const sql = yield* PgClient.makeClient((yield* PgClient.PgClient).config)
      const select = sql<{ value: number }>`SELECT ${1}::int4 AS value`
      const assertSqlFailure = (cause: Cause.Cause<unknown>) => {
        assert.isFalse(Cause.hasDies(cause))
        const error = Cause.squash(cause)
        assert.instanceOf(error, SqlError.SqlError)
        assert.propertyVal(error.reason.cause, "code", "26000")
      }
      // Prepares BEGIN, the body, ROLLBACK and COMMIT.
      yield* sql.withTransaction(Effect.andThen(select, Effect.fail("rollback"))).pipe(Effect.flip)
      yield* sql.withTransaction(select)
      yield* sql`DEALLOCATE ALL`.unprepared

      // The body fails on its lost statement, and ROLLBACK still has to run.
      assertSqlFailure(yield* sql.withTransaction(select).pipe(Effect.sandbox, Effect.flip))
      // The body succeeds, but the lost COMMIT never runs.
      assertSqlFailure(
        yield* sql.withTransaction(sql`SELECT ${2}::int4 AS fresh`).pipe(Effect.sandbox, Effect.flip)
      )

      assert.deepStrictEqual(yield* sql.withTransaction(select), [{ value: 1 }])
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)))
})

it.layer(PgContainer.layerMakeClientAcquireForStream, { timeout: "30 seconds" })(
  "PgClient.makeClient acquireForStream",
  (it) => {
    it.effect("runs queries while a stream is active", () =>
      Effect.gen(function*() {
        const sql = yield* PgClient.PgClient
        const streamStarted = yield* Deferred.make<void>()
        const releaseStream = yield* Deferred.make<void>()
        const streamFiber = yield* sql<{ value: number }>`SELECT generate_series(1, 2) AS value`.stream.pipe(
          Stream.tap(() =>
            Effect.andThen(
              Deferred.succeed(streamStarted, undefined),
              Deferred.await(releaseStream)
            )
          ),
          Stream.runCollect,
          Effect.forkScoped
        )

        yield* Deferred.await(streamStarted)
        const rows = yield* sql<{ value: number }>`SELECT 1 AS value`.pipe(
          Effect.timeoutOrElse({
            duration: "3 seconds",
            orElse: () => Effect.fail(new Error("query timed out while stream was active"))
          })
        )
        yield* Deferred.succeed(releaseStream, undefined)
        yield* Fiber.join(streamFiber)

        assert.deepStrictEqual(rows, [{ value: 1 }])
      }).pipe(TestClock.withLive))

    it.effect("uses a new session for streams", () =>
      Effect.gen(function*() {
        const sql = yield* PgClient.PgClient
        yield* sql`SET application_name = 'sticky-primary'`

        const rows = yield* sql<{ applicationName: string }>`
          SELECT current_setting('application_name') AS "applicationName"
        `.stream.pipe(Stream.runCollect)

        assert.deepStrictEqual(Array.from(rows), [{ applicationName: "side-default" }])
      }))
  }
)

it.effect("PgClient.makeClient surfaces transport creation failures", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(PgClient.makeClient({
      username: "test",
      stream: () => {
        throw new Error("connection failed")
      }
    }))

    assert.strictEqual(error.reason._tag, "ConnectionError")
    assert.strictEqual(error.reason.operation, "connect")
  }).pipe(
    Effect.scoped,
    Effect.provide(Reactivity.layer)
  ))

it.layer(PgContainer.layerClientWithTransforms, { timeout: "30 seconds" })("PgClient transforms", (it) => {
  it.effect("insert helper", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const [query, params] = sql`INSERT INTO people ${sql.insert({ firstName: "Tim", age: 10 })}`.compile()
      expect(query).toEqual(`INSERT INTO people ("first_name","age") VALUES ($1,$2)`)
      expect(params).toEqual(["Tim", 10])
    }))

  it.effect("insert helper withoutTransforms", () =>
    Effect.gen(function*() {
      const sql = (yield* PgClient.PgClient).withoutTransforms()
      const [query, params] = sql`INSERT INTO people ${sql.insert({ first_name: "Tim", age: 10 })}`.compile()
      expect(query).toEqual(`INSERT INTO people ("first_name","age") VALUES ($1,$2)`)
      expect(params).toEqual(["Tim", 10])
    }))

  it.effect("queryTextValues uses the active transaction and preserves column names", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      yield* sql`CREATE TABLE query_text (recorded_at timestamptz)`
      let inside: PgConnection.TextResult | undefined
      const rollback = yield* Effect.flip(sql.withTransaction(Effect.gen(function*() {
        yield* sql`INSERT INTO query_text VALUES ('infinity')`
        inside = yield* sql.queryTextValues("SELECT recorded_at FROM query_text")
        return yield* Effect.fail("rollback" as const)
      })))
      assert.strictEqual(rollback, "rollback")
      const outside = yield* sql.queryTextValues("SELECT recorded_at FROM query_text")
      assert.deepStrictEqual(inside?.fields, [{ name: "recorded_at", dataTypeId: PgTypes.OID.timestamptz }])
      assert.deepStrictEqual(inside?.values, [["infinity"]])
      assert.deepStrictEqual(outside.values, [])
    }))

  it.effect("rejects multi-statement queries", () =>
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient

      const error = yield* Effect.flip(sql`
        CREATE TABLE test_multi (id TEXT PRIMARY KEY, name TEXT);
        SELECT 1;
      `)

      assert.strictEqual(error.reason._tag, "SqlSyntaxError")
    }))

  it.effect("interruption", () =>
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const conn = yield* sql.reserve
      yield* conn.executeRaw("select pg_sleep(1000)", []).pipe(
        Effect.timeoutOption("50 millis"),
        TestClock.withLive
      )
      const value = yield* conn.executeValues("select 1", [])
      expect(value).toEqual([[1]])
    }))

  it.effect("batch runs on the transaction connection and transforms rows", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const setOrg = (org: string) => sql`SELECT set_config('app.org', ${org}, true)`
      const query = sql<{ readonly orgName: string }>`SELECT current_setting('app.org', true) AS org_name`

      const [, rows] = yield* sql.batch([setOrg("acme"), query])
      assert.deepStrictEqual(rows, [{ orgName: "acme" }])
      const inTransaction = yield* sql.withTransaction(Effect.gen(function*() {
        yield* sql.batch([setOrg("globex")])
        return yield* query
      }))
      assert.deepStrictEqual(inTransaction, [{ orgName: "globex" }])
    }))

  it.effect("batch compiles and transforms each statement with its own client", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const raw = sql.withoutTransforms()
      yield* raw`CREATE TABLE batch_untransformed (${raw("mixedCase")} int4)`
      const results = yield* sql.batch([
        raw`INSERT INTO batch_untransformed (${raw("mixedCase")}) VALUES (1)`,
        raw`SELECT ${raw("mixedCase")} AS org_name FROM batch_untransformed`,
        sql`SELECT ${sql("mixedCase")} AS org_name FROM (SELECT 2 AS mixed_case) AS t`
      ])
      assert.deepStrictEqual(results, [[], [{ org_name: 1 }], [{ orgName: 2 }]])
    }))

  it.effect("retains the supplied config", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient

      assert.isDefined(sql.config.url)
      expect(sql.config.transformResultNames).toEqual(String.snakeToCamel)
      expect(sql.config.transformQueryNames).toEqual(String.camelToSnake)
    }))
})

// Each listener uses one of two pool connections.
it.layer(PgContainer.layerClientForListen, { timeout: "30 seconds", concurrent: false })("PgClient listen", (it) => {
  it.effect("keeps queries available while a listener reserves one connection", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const channel = "pool_connection_listen"

      const payloads = yield* sql.listen(channel)

      const rows = yield* sql<{ value: number }>`SELECT 1 as value`.pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.fail(new Error("query timed out while listener was active"))
        })
      )
      expect(rows).toEqual([{ value: 1 }])

      yield* sql.notify(channel, "payload")
      const payload = yield* Queue.take(payloads).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.fail(new Error("listener did not receive notification in time"))
        })
      )
      expect(payload.payload).toEqual("payload")
    }).pipe(TestClock.withLive), { timeout: 20_000 })

  it.effect("notify sends payload", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const channel = "pool_connection_notify"

      const payloads = yield* sql.listen(channel)
      yield* sql.notify(channel, "payload")

      const payload = yield* Queue.take(payloads).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.fail(new Error("listener did not receive notification in time"))
        })
      )
      expect(payload.payload).toEqual("payload")
    }).pipe(TestClock.withLive), { timeout: 20_000 })

  it.effect("retries a failed listener and receives notifications on a new connection", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const channel = "retry_listener"
      const registered = yield* Queue.unbounded<void>()
      const consumer = yield* Stream.unwrap(Effect.gen(function*() {
        const notifications = yield* sql.listen(channel)
        yield* Queue.offer(registered, undefined)
        return Stream.fromQueue(notifications)
      })).pipe(
        Stream.retry(Schedule.recurs(1)),
        Stream.runHead,
        Effect.forkScoped
      )

      yield* Queue.take(registered)
      const [listener] = yield* sql<{ pid: number }>`
        SELECT pid FROM pg_stat_activity WHERE query = ${`LISTEN "${channel}"`}
      `
      assert.isDefined(listener)
      yield* sql`SELECT pg_terminate_backend(${listener.pid})`

      // Wait for registration; PostgreSQL does not replay missed notifications.
      yield* Queue.take(registered)
      const [replacement] = yield* sql<{ pid: number }>`
        SELECT pid FROM pg_stat_activity
        WHERE query = ${`LISTEN "${channel}"`} AND pid <> ${listener.pid}
      `
      assert.isDefined(replacement)
      yield* sql.notify(channel, "after reconnect")
      const notification = Option.getOrThrow(yield* Fiber.join(consumer))
      assert.strictEqual(notification.channel, channel)
      assert.strictEqual(notification.payload, "after reconnect")
    }), { timeout: 20_000 })

  it.effect("listen rejects channel names longer than 63 UTF-8 bytes", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const error = yield* Effect.flip(sql.listen("é".repeat(32)))

      assert.strictEqual(error.message, "PostgreSQL channel names must not exceed 63 UTF-8 bytes")
      assert.strictEqual(error.reason.operation, "listen")
    }))

  it.effect("notify rejects channel names longer than 63 UTF-8 bytes", () =>
    Effect.gen(function*() {
      const sql = yield* PgClient.PgClient
      const error = yield* Effect.flip(sql.notify("é".repeat(32), "payload"))

      assert.strictEqual(error.message, "PostgreSQL channel names must not exceed 63 UTF-8 bytes")
      assert.strictEqual(error.reason.operation, "notify")
    }))
})

const RequestId = Context.Reference<string>("test/RequestId", { defaultValue: () => "none" })

class Prefix extends Context.Service<Prefix, string>()("test/Prefix") {}

it.layer(PgContainer.layer, { timeout: "30 seconds" })("PgClient onAcquire", (it) => {
  it.effect("runs once per acquisition with construction services in the consuming fiber", () =>
    Effect.gen(function*() {
      const container = yield* PgContainer
      const calls: Array<string> = []
      const context = yield* Layer.build(
        PgClient.layer({
          url: Redacted.make(container.getConnectionUri()),
          onAcquire: Effect.gen(function*() {
            calls.push(`${yield* Prefix}:${yield* RequestId}`)
          })
        }).pipe(Layer.provide(Layer.succeed(Prefix, "pool")))
      )
      const sql = Context.get(context, PgClient.PgClient)

      yield* sql`SELECT 1`.pipe(Effect.provideService(RequestId, "statement"))
      yield* sql.withTransaction(Effect.andThen(sql`SELECT 1`, sql`SELECT 2`)).pipe(
        Effect.provideService(RequestId, "transaction")
      )

      assert.deepStrictEqual(calls, ["pool:statement", "pool:transaction"])
    }).pipe(Effect.scoped))

  it.effect("closes the hook's scope after each statement", () =>
    Effect.gen(function*() {
      const container = yield* PgContainer
      let finalized = 0
      const sql = yield* PgClient.make({
        url: Redacted.make(container.getConnectionUri()),
        onAcquire: Effect.addFinalizer(() =>
          Effect.sync(() => {
            finalized++
          })
        )
      })

      yield* sql`SELECT 1`
      yield* sql`SELECT 1`

      assert.strictEqual(finalized, 2)
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)))

  it.effect("batch propagates its span like a statement", () =>
    Effect.gen(function*() {
      const container = yield* PgContainer
      const spans: Array<Tracer.NativeSpan> = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        }
      })
      const sql = yield* PgClient.make({
        url: Redacted.make(container.getConnectionUri()),
        onAcquire: Effect.withSpan(Effect.void, "acquire hook")
      })
      // The span the hook runs under, and whether it recorded the connection wait.
      const hookParent = Effect.fnUntraced(function*(statement: Effect.Effect<unknown, SqlError.SqlError>) {
        spans.length = 0
        yield* statement.pipe(Effect.withSpan("caller"))
        const hook = spans.find((span) => span.name === "acquire hook")!
        const parent = spans.find((span) => span.spanId === Option.getOrThrow(hook.parent).spanId)!
        return [parent.name === "caller", parent.attributes.has("db.client.connection.wait_time_ms")]
      })

      for (const propagate of [false, true]) {
        const traced = <A, E>(effect: Effect.Effect<A, E>) =>
          effect.pipe(Effect.withTracer(tracer), Effect.provideService(Statement.SpanPropagationEnabled, propagate))
        assert.deepStrictEqual(
          yield* traced(hookParent(sql.batch([sql`SELECT 1`]))),
          yield* traced(hookParent(sql`SELECT 1`)),
          `propagate: ${propagate}`
        )
      }
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)))
})
