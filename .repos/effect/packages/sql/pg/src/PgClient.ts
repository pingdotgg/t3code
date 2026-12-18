/**
 * PostgreSQL support for Effect SQL, backed by the native wire protocol client.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Pool from "effect/Pool"
import type * as Queue from "effect/Queue"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Redacted from "effect/Redacted"
import type * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import * as Client from "effect/sql/SqlClient"
import type { Borrower, Connection } from "effect/sql/SqlConnection"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import type { Custom, Fragment } from "effect/sql/Statement"
import * as Statement from "effect/sql/Statement"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import type { Duplex } from "node:stream"
import type { ConnectionOptions } from "node:tls"
import { resolveConfig } from "./internal/config.ts"
import { connectionInternals } from "./internal/connection.ts"
import { validateChannelName } from "./internal/sqlError.ts"
import * as PgConnection from "./PgConnection.ts"
import * as PgPool from "./PgPool.ts"
import * as PgTypes from "./PgTypes.ts"

/**
 * The runtime type identifier for `PgClient`.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export const TypeId: TypeId = "~@effect/sql-pg/PgClient"

/**
 * The type-level identifier for `PgClient`.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export type TypeId = "~@effect/sql-pg/PgClient"

/**
 * A PostgreSQL `SqlClient` with JSON and `LISTEN`/`NOTIFY` helpers.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export interface PgClient extends Client.Base {
  readonly [TypeId]: TypeId
  readonly config: PgClientConfig
  readonly json: (_: unknown) => Fragment
  /**
   * Registers a channel listener and returns its notification queue after
   * PostgreSQL confirms `LISTEN`. The listener holds a connection until the
   * scope closes.
   * Connection failures after registration fail the queue with the original
   * `SqlError`. Intentional scope closure interrupts consumers.
   */
  readonly listen: (
    channel: string
  ) => Effect.Effect<Queue.Dequeue<PgConnection.Notification, SqlError>, SqlError, Scope.Scope>
  readonly notify: (channel: string, payload: string) => Effect.Effect<void, SqlError>
  /**
   * Returns a snapshot of connection pool occupancy. A client from `makeClient`
   * has one session that stays leased for its lifetime, so it always reports
   * `{ idle: 0, used: 1, acquiring: 0, pending: 0, min: 1, max: 1 }` regardless
   * of statement activity.
   *
   * **Gotchas**
   *
   * Zero occupancy does not guarantee that sockets have closed: connection
   * finalizers initiate socket shutdown without awaiting its completion.
   */
  readonly poolStats: Effect.Effect<Pool.Stats>
  /**
   * Runs a query and returns field metadata alongside positional rows of raw
   * PostgreSQL text values (`string | null`), bypassing result codecs
   * (including `types`), `transformResultNames`, and `Statement.CurrentTransformer`.
   *
   * **Details**
   *
   * Runs on the active transaction's connection inside `withTransaction`;
   * otherwise borrows a connection like any statement.
   *
   * **Example** (Reading values as text)
   *
   * ```ts
   * import { PgClient } from "@effect/sql-pg"
   * import { Effect } from "effect"
   *
   * const program = Effect.gen(function*() {
   *   const sql = yield* PgClient.PgClient
   *   const result = yield* sql.withTransaction(
   *     sql.queryTextValues("SELECT now() AS at, $1::numeric AS amount", ["1.50"])
   *   )
   *   // result.fields: [{ name: "at", dataTypeId: 1184 }, { name: "amount", dataTypeId: 1700 }]
   *   // result.values: [["2026-11-24 12:00:00.123456+00", "1.50"]]
   * })
   * ```
   */
  readonly queryTextValues: (
    sql: string,
    params?: ReadonlyArray<unknown>
  ) => Effect.Effect<PgConnection.TextResult, SqlError>
}

/**
 * The service tag for `PgClient`.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export const PgClient = Context.Service<PgClient, PgClient & Client.SqlClient>("@effect/sql-pg/PgClient")

/**
 * Connection and query settings for a PostgreSQL client.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface PgClientConfig<R = never> {
  readonly url?: Redacted.Redacted | undefined

  readonly host?: string | undefined
  readonly port?: number | undefined
  readonly path?: string | undefined
  readonly ssl?: boolean | ConnectionOptions | undefined
  readonly database?: string | undefined
  readonly username?: string | undefined
  /**
   * A static password or an Effect evaluated for each connection attempt.
   * Providers must handle typed errors and require no services.
   * {@link Effect.orDie} converts typed errors to defects, not retryable SQL errors.
   */
  readonly password?: Redacted.Redacted | Effect.Effect<Redacted.Redacted> | undefined

  readonly connectTimeout?: Duration.Input | undefined
  /** Idle time before TCP keepalive probes start. See `PgConnection.Config.keepAlive`. */
  readonly keepAlive?: Duration.Input | undefined

  readonly stream?: (() => Duplex) | undefined

  /**
   * Overrides `startupParameters.application_name`, the URL's `application_name`,
   * and the default `"@effect/sql-pg"`, in that order.
   */
  readonly applicationName?: string | undefined
  /**
   * Session defaults sent in every physical connection's startup packet.
   * Names are lowercased; `user`, `database`, `replication`, and `options` are
   * reserved. `client_encoding` only accepts UTF8 / UTF-8 (case-insensitive).
   * Empty names and NUL bytes fail before connecting; PostgreSQL validates
   * other settings. Do not set the same GUC here and in `startupOptions`.
   */
  readonly startupParameters?: Readonly<Record<string, string>> | undefined
  /**
   * Opaque PostgreSQL startup options, overriding the URL's `options` parameter.
   * Forwarded without parsing `-c` flags or checking for duplicate GUCs.
   */
  readonly startupOptions?: string | undefined
  readonly spanAttributes?: Record<string, unknown> | undefined

  readonly transformResultNames?: ((str: string) => string) | undefined
  readonly transformQueryNames?: ((str: string) => string) | undefined
  readonly transformJson?: boolean | undefined
  readonly types?: PgTypes.Registry | undefined
  /**
   * Pipelines queries from multiple fibers on each pooled connection.
   * Transactions, streams, and listeners still reserve a connection.
   */
  readonly multiplex?: boolean | undefined
  /**
   * How many statements may share one connection when `multiplex` is on.
   * Defaults to `32`. Higher values trade tail latency for throughput: the
   * statements sharing a connection are pipelined into one write, and they
   * also queue behind the slowest of them.
   */
  readonly multiplexConcurrency?: number | undefined
  /**
   * Caches prepared statements by name. Enabled by default. Disable it for
   * poolers that cannot preserve named statements between queries, such as
   * PgBouncer in transaction mode with `max_prepared_statements = 0`.
   *
   * **Gotchas**
   *
   * With `multiplex` enabled, PgBouncer before 1.26.0 with
   * `max_prepared_statements > 0` can misorder or drop responses to pipelined
   * `Close` messages, failing connections with
   * `Unexpected ParseComplete during close`. Set `prepare: false` or upgrade
   * PgBouncer.
   */
  readonly prepare?: boolean | undefined
  /** How many statements a connection keeps prepared. Defaults to `100`. */
  readonly preparedStatementCacheSize?: number | undefined
  /** Maximum backend message size in bytes. Defaults to 16 MiB. */
  readonly maxMessageSize?: number | undefined
  /**
   * Runs after each connection checkout, in the fiber that uses the connection.
   *
   * **Details**
   *
   * Runs once per statement or stream outside a transaction, including
   * multiplexed statements, and once per `withTransaction`, `reserve`, `listen`
   * and `notify`. Finalizers it adds run when that acquisition ends. Services it
   * requires are captured when the client is built, and the consuming fiber's
   * services take precedence.
   *
   * **Gotchas**
   *
   * Keep it cheap: it runs while holding the connection. With `makeClient` and
   * `acquireForStream`, it runs before a stream opens its own connection.
   *
   * **Example** (Reading request context on each checkout)
   *
   * ```ts
   * import { PgClient } from "@effect/sql-pg"
   * import { Context, Effect } from "effect"
   *
   * // Set by each request handler with `Effect.provideService`.
   * const KeepAlive = Context.Reference<(() => void) | undefined>("app/KeepAlive", {
   *   defaultValue: () => undefined
   * })
   *
   * const layer = PgClient.layer({
   *   onAcquire: Effect.gen(function*() {
   *     const keepAlive = yield* KeepAlive
   *     keepAlive?.()
   *   })
   * })
   * ```
   */
  readonly onAcquire?: Effect.Effect<void, never, R> | undefined
}

/**
 * PostgreSQL client settings with connection pool limits and timeouts.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface PgPoolConfig<R = never> extends PgClientConfig<R> {
  readonly idleTimeout?: Duration.Input | undefined

  readonly maxConnections?: number | undefined
  readonly minConnections?: number | undefined
  readonly connectionTTL?: Duration.Input | undefined
  /**
   * Retries a checkout that fails to open a connection. See
   * `PgPool.Config.connectRetrySchedule`. `make` rejects configuration errors
   * such as a malformed URL before any checkout, but an unreachable server is
   * retried for as long as the schedule allows, so bound the schedule or set
   * `acquireTimeout`.
   */
  readonly connectRetrySchedule?: Schedule.Schedule<unknown, SqlError> | undefined
  /** Bounds how long acquiring a pooled connection takes. See `PgPool.Config.acquireTimeout`. */
  readonly acquireTimeout?: Duration.Input | undefined
}

/**
 * Creates a scoped PostgreSQL client backed by a connection pool.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const make = <R = never>(
  options: PgPoolConfig<R>
): Effect.Effect<PgClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity | R> =>
  Effect.flatMap(PgPool.make(options), (pool) =>
    makeImpl({
      acquirer: Effect.map(pool.get, makeConnection),
      borrower: (f) => pool.use((connection) => f(makeConnection(connection))),
      transactionAcquirer: Effect.map(pool.reserve, makeConnection),
      listenAcquirer: pool.reserve,
      config: options,
      poolStats: pool.stats
    }))

/**
 * Creates a scoped PostgreSQL client backed by one connection.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const makeClient = <R = never>(
  options: PgClientConfig<R> & {
    /**
     * Opens a separate connection for each stream and listener when enabled.
     */
    readonly acquireForStream?: boolean | undefined
  }
): Effect.Effect<PgClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity | R> =>
  Effect.flatMap(PgConnection.make(options), (connection) =>
    makeImpl({
      acquirer: Effect.succeed(makeConnection(
        connection,
        options.acquireForStream ? PgConnection.make(options) : undefined
      )),
      transactionAcquirer: Effect.map(connection.pin, makeConnection),
      listenAcquirer: options.acquireForStream ? PgConnection.make(options) : connection.pin,
      config: options,
      // The one session is leased for the client's lifetime.
      poolStats: Effect.succeed({ idle: 0, used: 1, acquiring: 0, pending: 0, min: 1, max: 1 })
    }))

/**
 * Builds the shared SQL facade around native connection acquirers.
 */
const makeImpl = Effect.fnUntraced(function*<R>(
  options: {
    readonly acquirer: Effect.Effect<Connection, SqlError, Scope.Scope>
    readonly borrower?: Borrower | undefined
    readonly transactionAcquirer: Effect.Effect<Connection, SqlError, Scope.Scope>
    readonly listenAcquirer: Effect.Effect<PgConnection.PgConnection, SqlError, Scope.Scope>
    readonly config: PgClientConfig<R>
    readonly poolStats: Effect.Effect<Pool.Stats>
  }
): Effect.fn.Return<PgClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity | R> {
  // The consuming fiber's services take precedence over the captured ones.
  const hook = options.config.onAcquire
  const context = yield* Effect.context<R>()
  const onAcquire = hook &&
    Effect.updateContext(hook, (current: Context.Context<never>) => Context.merge(context, current))
  const config: PgClientConfig = { ...options.config, onAcquire }
  const resolved = yield* resolveConfig(config)
  let { acquirer, borrower, listenAcquirer, transactionAcquirer } = options
  if (onAcquire !== undefined) {
    acquirer = Effect.tap(acquirer, onAcquire)
    transactionAcquirer = Effect.tap(transactionAcquirer, onAcquire)
    listenAcquirer = Effect.tap(listenAcquirer, onAcquire)
    if (borrower !== undefined) {
      const borrow = borrower
      // Scope each statement so hook finalizers run when it ends.
      borrower = (f) => borrow((connection) => Effect.scoped(Effect.andThen(onAcquire, f(connection))))
    }
  }
  const compiler = makeCompiler(
    config.transformQueryNames,
    config.transformJson
  )
  const transformRows = config.transformResultNames ?
    Statement.defaultTransforms(
      config.transformResultNames,
      config.transformJson
    ).array :
    undefined

  const listen = (
    channel: string
  ): Effect.Effect<Queue.Dequeue<PgConnection.Notification, SqlError>, SqlError, Scope.Scope> =>
    Effect.flatMap(listenAcquirer, (connection) => connection.listen(channel))

  const spanAttributes = Object.entries({
    [ATTR_DB_SYSTEM_NAME]: "postgresql",
    // PostgreSQL connects to the database named after the user when none is given.
    [ATTR_DB_NAMESPACE]: resolved.startupParameters.database ?? resolved.username,
    [ATTR_SERVER_ADDRESS]: resolved.host,
    [ATTR_SERVER_PORT]: resolved.port,
    ...config.spanAttributes
  })

  const client = yield* Client.make({
    driver: "pg",
    acquirer,
    borrower,
    // Postgres prepares transaction control like anything else, and a client
    // with preparation turned off falls back to the unnamed path anyway.
    prepareTransactionControls: true,
    commit,
    onCommitFailure,
    // A session the server ended has nothing left to roll back.
    isTransaction: (conn) => connectionInternals((conn as ConnectionImpl).connection).deadError() === undefined,
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    transactionAcquirer,
    compiler,
    spanAttributes,
    transformRows
  })

  // Routed and traced as a statement is, without the connection wait time.
  const queryTextValues = (sql: string, params?: ReadonlyArray<unknown>) =>
    Effect.withFiber((fiber) =>
      Effect.useSpan(fiber.getRef(Statement.SpanNameGenerator)(spanAttributes), { kind: "client" }, (span) => {
        for (const [key, value] of spanAttributes) {
          span.attribute(key, value)
        }
        span.attribute(ATTR_SQL_METHOD, "executeTextValues")
        span.attribute(ATTR_DB_QUERY_TEXT, sql)
        const run = (connection: Connection) => (connection as ConnectionImpl).connection.queryTextValues(sql, params)
        const transaction = Context.getOrUndefined(fiber.context, client.transactionService)
        const execute = transaction !== undefined
          ? Effect.flatMap(Client.activeTransactionConnection(transaction), run)
          : borrower !== undefined
          ? borrower(run)
          : Effect.scoped(Effect.flatMap(acquirer, run))
        return fiber.cache.tracerEnabled && fiber.getRef(Statement.SpanPropagationEnabled)
          ? Effect.provideService(execute, Tracer.ParentSpan, span)
          : execute
      })
    )

  return Object.assign(
    client,
    {
      [TypeId]: TypeId as TypeId,
      config,
      poolStats: options.poolStats,
      json: (_: unknown) => Statement.fragment([PgJson(_)]),
      listen,
      queryTextValues,
      notify: (channel: string, payload: string) => {
        const channelError = validateChannelName(channel, "notify")
        return channelError !== undefined ?
          Effect.fail(channelError) :
          Effect.asVoid(Effect.scoped(Effect.flatMap(
            acquirer,
            (conn) => conn.executeRaw(`SELECT pg_notify($1, $2)`, [channel, payload])
          )))
      }
    }
  )
})

class ConnectionImpl implements Connection {
  readonly connection: PgConnection.PgConnection
  readonly streamAcquirer: Effect.Effect<PgConnection.PgConnection, SqlError, Scope.Scope> | undefined

  constructor(
    connection: PgConnection.PgConnection,
    streamAcquirer?: Effect.Effect<PgConnection.PgConnection, SqlError, Scope.Scope> | undefined
  ) {
    this.connection = connection
    this.streamAcquirer = streamAcquirer
  }

  private run(query: string, params: ReadonlyArray<unknown>, prepare = true) {
    return Effect.map(this.connection.query(query, params, prepare), (result) => result.rows)
  }

  execute(
    sql: string,
    params: ReadonlyArray<unknown>,
    transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
  ) {
    return transformRows
      ? Effect.map(this.run(sql, params), transformRows)
      : this.run(sql, params)
  }
  executeRaw(sql: string, params: ReadonlyArray<unknown>) {
    return this.connection.query(sql, params)
  }
  executeWithoutTransform(sql: string, params: ReadonlyArray<unknown>) {
    return this.run(sql, params)
  }
  executeValues(sql: string, params: ReadonlyArray<unknown>) {
    return this.connection.queryValues(sql, params)
  }
  executeValuesUnprepared(sql: string, params: ReadonlyArray<unknown>) {
    return this.connection.queryValues(sql, params, false)
  }
  executeUnprepared(
    sql: string,
    params: ReadonlyArray<unknown>,
    transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
  ) {
    const operation = this.run(sql, params, false)
    return transformRows
      ? Effect.map(operation, transformRows)
      : operation
  }
  executeBatch(statements: ReadonlyArray<readonly [sql: string, params: ReadonlyArray<unknown>]>) {
    return Effect.map(
      this.connection.batch(statements.map(([sql, params]) => ({ sql, params }))),
      (results) => results.map((result) => result.rows)
    )
  }
  executeStream(
    sql: string,
    params: ReadonlyArray<unknown>,
    transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
  ) {
    const stream = this.streamAcquirer === undefined
      ? this.connection.stream(sql, params)
      : Stream.unwrap(Effect.map(this.streamAcquirer, (connection) => connection.stream(sql, params)))
    return transformRows
      ? Stream.mapArray(stream, (rows) => transformRows(rows) as Arr.NonEmptyReadonlyArray<PgConnection.Row>)
      : stream
  }
}

/** PostgreSQL returns `ROLLBACK` for `COMMIT` when a transaction is aborted. */
const commit = (conn: Connection): Effect.Effect<void, SqlError> =>
  Effect.flatMap(
    conn.executeRaw("COMMIT", []) as Effect.Effect<PgConnection.Result, SqlError>,
    (result) =>
      result.command === "ROLLBACK"
        ? Effect.fail(
          new SqlError({
            reason: new UnknownError({
              cause: new Error("COMMIT rolled back an aborted transaction"),
              message: "PgClient: COMMIT rolled back an aborted transaction",
              operation: "commit"
            })
          })
        )
        : Effect.void
  )

/**
 * Rolls back a transaction left open by a `COMMIT` the backend rejected before
 * running it. Outside a transaction `ROLLBACK` only warns. Its own failure is
 * ignored so the `COMMIT` error is the one reported; a session it leaves
 * aborted is closed on pin release.
 */
const onCommitFailure = (conn: Connection): Effect.Effect<void> =>
  Effect.ignore(conn.executeUnprepared("ROLLBACK", [], undefined))

const makeConnection = (
  connection: PgConnection.PgConnection,
  streamAcquirer?: Effect.Effect<PgConnection.PgConnection, SqlError, Scope.Scope> | undefined
): Connection => new ConnectionImpl(connection, streamAcquirer)

/**
 * Provides both `PgClient` and `SqlClient` from an acquisition effect.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layerFrom = <E, R>(
  acquire: Effect.Effect<PgClient & Client.SqlClient, E, R>
): Layer.Layer<PgClient | Client.SqlClient, E, Exclude<R, Scope.Scope | Reactivity.Reactivity>> =>
  Layer.effectContext(
    Effect.map(acquire, (client) =>
      Context.make(PgClient, client).pipe(
        Context.add(Client.SqlClient, client)
      ))
  ).pipe(Layer.provide(Reactivity.layer)) as any

/**
 * Creates a client layer from wrapped pool configuration.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layerConfig = <R = never>(
  config: Config.Wrap<PgPoolConfig<R>>
): Layer.Layer<
  PgClient | Client.SqlClient,
  Config.ConfigError | SqlError,
  Exclude<R, Scope.Scope | Reactivity.Reactivity>
> =>
  layerFrom(Effect.flatMap(
    Config.unwrap(config),
    make
  ))

/**
 * Creates a client layer from pool configuration.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layer = <R = never>(
  config: PgPoolConfig<R>
): Layer.Layer<PgClient | Client.SqlClient, SqlError, Exclude<R, Scope.Scope | Reactivity.Reactivity>> =>
  layerFrom(make(config))

/**
 * Creates the PostgreSQL statement compiler.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const makeCompiler = (
  transform?: (_: string) => string,
  transformJson = true
): Statement.Compiler => {
  const transformValue = transformJson && transform
    ? Statement.defaultTransforms(transform).value
    : undefined

  return Statement.makeCompiler<PgCustom>({
    dialect: "pg",
    placeholder(_) {
      return `$${_}`
    },
    onIdentifier: transform ?
      function(value, withoutTransform) {
        return withoutTransform ? escape(value) : escape(transform(value))
      } :
      escape,
    onRecordUpdate(placeholders, valueAlias, valueColumns, values, returning) {
      return [
        `(values ${placeholders}) AS ${valueAlias}${valueColumns}${returning ? ` RETURNING ${returning[0]}` : ""}`,
        returning ?
          values.flat().concat(returning[1]) :
          values.flat()
      ]
    },
    onCustom(type, placeholder, withoutTransform) {
      switch (type.kind) {
        case "PgJson": {
          const value = withoutTransform || transformValue === undefined
            ? type.paramA
            : transformValue(type.paramA)
          return [
            placeholder(undefined),
            [PgTypes.jsonb(value)]
          ]
        }
      }
    }
  })
}

const escape = Statement.defaultEscape("\"")

/**
 * PostgreSQL-specific statement fragments.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type PgCustom = PgJson

/**
 * @category models
 * @since 4.0.0
 */
interface PgJson extends Custom<"PgJson", unknown> {}
/**
 * @category constructors
 * @since 4.0.0
 */
const PgJson = Statement.custom<PgJson>("PgJson")

const ATTR_DB_SYSTEM_NAME = "db.system.name"
const ATTR_DB_NAMESPACE = "db.namespace"
const ATTR_SERVER_ADDRESS = "server.address"
const ATTR_SERVER_PORT = "server.port"
const ATTR_DB_QUERY_TEXT = "db.query.text"
const ATTR_SQL_METHOD = "effect.sql.method"
