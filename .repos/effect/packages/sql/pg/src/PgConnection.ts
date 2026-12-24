/**
 * Native PostgreSQL sessions built on the `PgProtocol` wire codec.
 *
 * **Details**
 *
 * Sessions support queries, streaming, `LISTEN`/`NOTIFY`, cancellation, and
 * exclusive ownership for transactions.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Channel from "effect/Channel"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Queue from "effect/Queue"
import type * as Redacted from "effect/Redacted"
import { TracerTimingEnabled } from "effect/References"
import * as EffectResult from "effect/Result"
import * as Scheduler from "effect/Scheduler"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { AuthenticationError, ConnectionError, SqlError, type SqlErrorReason, UnknownError } from "effect/sql/SqlError"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import { Buffer } from "node:buffer"
import { randomBytes } from "node:crypto"
import * as Net from "node:net"
import type { Duplex } from "node:stream"
import * as Tls from "node:tls"
import type { ConnectionOptions } from "node:tls"
import { resolveConfig, type ResolvedConfig } from "./internal/config.ts"
import { type ConnectionInternals, internalsKey, rootConnectSpan } from "./internal/connection.ts"
import * as PasswordInternal from "./internal/password.ts"
import { classifySqlState, validateChannelName } from "./internal/sqlError.ts"
import * as PgAuth from "./PgAuth.ts"
import * as PgProtocol from "./PgProtocol.ts"
import * as PgTypes from "./PgTypes.ts"

/**
 * The runtime type identifier for `PgConnection`.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export const TypeId: TypeId = "~@effect/sql-pg/PgConnection"

/**
 * The type-level identifier for `PgConnection`.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export type TypeId = "~@effect/sql-pg/PgConnection"

/**
 * Connection settings for a PostgreSQL session.
 *
 * **Details**
 *
 * A `url` is parsed as a libpq URI (`postgres://` or `postgresql://`);
 * explicit fields win over anything the URL carries. A `stream` factory wins
 * over `host`, `port`, and `path`. A `path` is used verbatim as the unix
 * socket path, while a `host` beginning with `/` is treated as a socket
 * directory and expands to `${host}/.s.PGSQL.${port}`.
 *
 * URL modes `sslmode=prefer` and `sslmode=allow` try TLS first, falling back
 * to plaintext only when the server answers `SSLRequest` with `N`. Unlike
 * libpq, `allow` also tries TLS first. Certificate verification stays enabled
 * unless explicitly disabled through `ssl` options.
 *
 * Prepared statements are enabled by default and limited by
 * `preparedStatementCacheSize`. Disable them for poolers that drop named
 * statements, such as PgBouncer with `max_prepared_statements = 0`, or for
 * workloads that generate unique SQL. Streams always use unnamed statements.
 * With `multiplex`, PgBouncer before 1.26.0 with `max_prepared_statements > 0`
 * can misorder or drop responses to pipelined `Close` messages and fail
 * connections with `Unexpected ParseComplete during close`; set
 * `prepare: false` or upgrade PgBouncer.
 *
 * With `multiplex` enabled, unpinned queries from multiple fibers are
 * pipelined. Transactions, streams, and listeners remain exclusive. An
 * unpinned multiplexed connection cannot be interrupted because cancellation
 * could affect another fiber's query.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface Config {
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
  /**
   * Enables TCP keepalive on native TCP connections after this idle time.
   *
   * **Details**
   *
   * The duration is truncated to whole seconds (minimum 1 second). With Node's
   * defaults, the connection errors after 10 unanswered probes sent 1 second
   * apart. Disabled when omitted; Unix sockets and custom streams are unaffected.
   *
   * This is not a query timeout. Probes only run while no sent data is awaiting
   * acknowledgement, so use `Effect.timeout` to bound a write to a dead peer.
   */
  readonly keepAlive?: Duration.Input | undefined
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
  /**
   * Custom streams must emit `close` when their transport closes. Streams
   * created with `emitClose: false` are unsupported; without the event, a pool
   * slot can remain occupied indefinitely.
   */
  readonly stream?: (() => Duplex) | undefined
  readonly types?: PgTypes.Registry | undefined
  readonly multiplex?: boolean | undefined
  readonly prepare?: boolean | undefined
  readonly preparedStatementCacheSize?: number | undefined
  /** Maximum backend message size in bytes. Defaults to 16 MiB. */
  readonly maxMessageSize?: number | undefined
}

/**
 * Builds the prepared-statement cache a session should use, or `undefined`
 * when `prepare` is off or the cache is sized to nothing.
 */
const preparedCacheFor = (config: Config): PreparedCache | undefined => {
  if (config.prepare === false) return undefined
  const max = config.preparedStatementCacheSize ?? defaultPreparedStatements
  return max > 0 ? new PreparedCache(max) : undefined
}

/**
 * An object result row keyed by column name.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface Row {
  readonly [column: string]: unknown
}

/**
 * Metadata for one result column.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface Field {
  readonly name: string
  readonly dataTypeId: number
}

/**
 * The result of a query.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface Result {
  readonly command: string
  readonly rowCount: number
  readonly oid: number | null
  readonly rows: ReadonlyArray<Row>
  readonly fields: ReadonlyArray<Field>
}

/**
 * The result of `queryTextValues`: positional rows holding each value as the
 * server's text, or `null` for SQL `NULL`.
 *
 * @stability unstable
 * @category models
 * @since 4.1.6
 */
export interface TextResult {
  readonly command: string
  readonly rowCount: number
  readonly oid: number | null
  readonly fields: ReadonlyArray<Field>
  readonly values: ReadonlyArray<ReadonlyArray<string | null>>
}

/**
 * A `NOTIFY` message received while listening on a channel.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface Notification {
  readonly processId: number
  readonly channel: string
  readonly payload: string
}

/**
 * One statement of a `batch`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface BatchStatement {
  readonly sql: string
  readonly params?: ReadonlyArray<unknown> | undefined
}

/**
 * A connected and authenticated PostgreSQL session.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface PgConnection {
  readonly [TypeId]: TypeId
  readonly config: Config
  readonly processId: number
  /**
   * Reserves the session for exclusive use until the scope closes. Pinning is
   * reentrant. Calls through the returned connection skip the
   * ownership queue, while calls through the original connection wait.
   *
   * **Details**
   *
   * After release, queries, streams and listeners through the returned
   * connection fail, and its `interrupt` does nothing. Releasing a pin with
   * an in-flight statement, an open listener, or an unfinished transaction it
   * began closes the session and fails any listener queues. Transactions
   * already open before the pin are left to the caller.
   */
  readonly pin: Effect.Effect<PgConnection, never, Scope.Scope>
  /**
   * Runs a query and returns rows keyed by column name. Pass `false` to skip
   * the prepared statement cache.
   *
   * **Details**
   *
   * On interruption, the connection drains to `ReadyForQuery` and sends a
   * `CancelRequest` if needed. Unless the backend confirms cancellation with
   * `57014`, the session is retired so neither the pool nor the current handle
   * can send another statement on it. `statement_timeout` also reports `57014`
   * and can be mistaken for confirmation.
   */
  readonly query: (
    sql: string,
    params?: ReadonlyArray<unknown>,
    prepare?: boolean
  ) => Effect.Effect<Result, SqlError>
  /**
   * Runs a query and returns positional rows. Pass `false` to skip the
   * prepared statement cache. Interruption behaves as for `query`.
   */
  readonly queryValues: (
    sql: string,
    params?: ReadonlyArray<unknown>,
    prepare?: boolean
  ) => Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError>
  /**
   * Runs a query and returns field metadata alongside positional rows of raw
   * PostgreSQL text values (`string | null`), bypassing result codecs
   * (including `Config.types`). Pass `false` to skip the prepared statement
   * cache. Interruption behaves as for `query`.
   */
  readonly queryTextValues: (
    sql: string,
    params?: ReadonlyArray<unknown>,
    prepare?: boolean
  ) => Effect.Effect<TextResult, SqlError>
  /**
   * Sends the statements in one write closed by a single `Sync` and returns
   * each statement's result. Interruption behaves as for `query`.
   *
   * **Details**
   *
   * Outside an explicit transaction the batch is one implicit transaction:
   * transaction-local settings such as `set_config(..., true)` last until it
   * ends, and a failing statement fails the batch and keeps nothing. Inside
   * an explicit transaction a failing statement aborts it.
   *
   * Statements are unnamed, so a batch skips the prepared statement cache and
   * is never retried. An empty batch returns `[]` without touching the
   * session. A multiplexed connection pipelines the batch without pinning.
   */
  readonly batch: (statements: ReadonlyArray<BatchStatement>) => Effect.Effect<ReadonlyArray<Result>, SqlError>
  /**
   * Streams rows without collecting the full result. The session is pinned for
   * the lifetime of the stream. An early abort behaves like an interrupted
   * `query`.
   */
  readonly stream: (
    sql: string,
    params?: ReadonlyArray<unknown>
  ) => Stream.Stream<Row, SqlError>
  /**
   * Registers a channel listener and returns its notification queue after
   * PostgreSQL confirms `LISTEN`. The session stays pinned until the scope
   * closes, when it runs `UNLISTEN` and shuts down the queue. A session that
   * does not confirm `UNLISTEN` within 5 seconds is closed. PostgreSQL
   * registration errors fail the acquiring effect.
   * Connection failures after registration fail the queue with the original
   * `SqlError`. Intentional scope closure interrupts consumers.
   */
  readonly listen: (
    channel: string
  ) => Effect.Effect<Queue.Dequeue<Notification, SqlError>, SqlError, Scope.Scope>
  /**
   * Attempts to cancel the active query through a side connection. This is a
   * no-op for an unpinned multiplexed connection because the active
   * query may belong to another fiber. The effect never fails.
   */
  readonly interrupt: Effect.Effect<void>
}

/**
 * The service tag for `PgConnection`.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export const PgConnection = Context.Service<PgConnection>("@effect/sql-pg/PgConnection")

/**
 * Connects and authenticates a single PostgreSQL session.
 *
 * **Details**
 *
 * Password resolution, transport, optional `SSLRequest`, startup, and
 * authentication run under `connectTimeout` (5 seconds by default). The effect
 * resolves when the backend sends `ReadyForQuery`. Closing the scope sends
 * `Terminate`, ends the socket, and destroys the transport (a custom `stream`
 * included) once the message has flushed, or after one second if the flush
 * stalls. Release does not wait for the peer.
 *
 * Use `sslmode=require` or explicit `ssl: true` to require encryption.
 * Unix sockets and custom streams should set `ssl.servername` explicitly.
 *
 * When tracing is enabled, each session attempt emits a `sql.connect` client
 * span with `error.type` on non-interrupt failures and `db.response.status_code`
 * when the server supplies a valid SQLSTATE.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const make = (options: Config): Effect.Effect<PgConnection, SqlError, Scope.Scope> =>
  Effect.flatMap(resolveConfig(options), (config) =>
    Effect.withFiber((fiber) => {
      const failure: ConnectFailure = {}
      const attempt = Effect.acquireRelease(
        Effect.gen(function*() {
          const password = yield* PasswordInternal.resolve(config.password)
          const session = yield* connect(config, password, failure)
          return new PgConnectionImpl(options, config, session, options.types)
        }),
        (connection) => Effect.sync(() => connection.closeUnsafe()),
        { interruptible: true }
      ).pipe(
        Effect.timeoutOrElse({
          duration: config.connectTimeout,
          orElse: () => {
            failure.type = "timeout"
            failure.sqlState = undefined
            return Effect.fail(
              new SqlError({
                reason: new ConnectionError({
                  cause: new Error("Connection timed out"),
                  message: "PgConnection: Connection timed out",
                  operation: "connect"
                })
              })
            )
          }
        }),
        // Let nested connections inherit their caller's span.
        Effect.provideService(rootConnectSpan, false)
      )
      if (!fiber.cache.tracerEnabled) return attempt

      const clock = fiber.getRef(Clock.Clock)
      const timingEnabled = fiber.getRef(TracerTimingEnabled)
      return Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(
          Effect.makeSpan("sql.connect", { kind: "client", root: fiber.getRef(rootConnectSpan) }),
          (span) => {
            span.attribute("db.system.name", "postgresql")
            span.attribute("db.namespace", config.startupParameters.database ?? config.username)
            if (config.path === undefined && config.stream === undefined) {
              span.attribute("server.address", config.host)
              span.attribute("server.port", config.port)
            }
            return Effect.onExit(restore(Effect.withParentSpan(attempt, span)), (exit) => {
              // Keep raw error text out of the span's exit.
              let spanExit: Exit.Exit<unknown, unknown> = Exit.void
              if (Exit.isSuccess(exit)) {
                exit.value[internalsKey].connectSpan = Tracer.externalSpan({
                  spanId: span.spanId,
                  traceId: span.traceId,
                  sampled: span.sampled
                })
              } else if (Cause.hasInterruptsOnly(exit.cause)) {
                spanExit = exit
              } else {
                const { type = "other", sqlState } = failure
                span.attribute("error.type", type)
                if (sqlState !== undefined) span.attribute("db.response.status_code", sqlState)
                spanExit = Exit.fail(new Error(`PgConnection: connect failed (${type})`))
              }
              span.end(timingEnabled ? clock.currentTimeNanosUnsafe() : bigint0, spanExit)
              return Effect.void
            })
          }
        )
      )
    }))

type ConnectFailureType = "timeout" | "refused" | "auth" | "other"

interface ConnectFailure {
  type?: ConnectFailureType | undefined
  sqlState?: string | undefined
}

const sqlStatePattern = /^[0-9A-Z]{5}$/
const bigint0 = BigInt(0)

interface Session {
  readonly socket: Duplex
  readonly encrypted: boolean
  readonly parser: PgProtocol.Parser<unknown>
  readonly processId: number
  readonly secretKey: number
}

/**
 * The active protocol consumer: the state machine of the statement currently
 * on the wire. Messages the pump does not handle itself are forwarded here.
 */
interface Consumer {
  readonly onMessage: (message: PgProtocol.BackendMessage<unknown>) => void
  /** A `DataRow` its field reader rejected; the row itself is dropped. */
  readonly onDecodeFailure: (error: SqlError) => void
  readonly onBatchEnd?: (() => void) | undefined
  readonly onFatal: (error: SqlError) => void
}

/** One statement waiting in, or travelling through, a multiplexed pipeline. */
interface PipelineEntry {
  readonly plan: Plan
  readonly deferred: Deferred.Deferred<QueryOutput, SqlError>
  readonly machine: QueryMachine
  abandoned: boolean
}

const abortDrainTimeoutMillis = 5000
const abortDrainGraceMillis = 10
/** PostgreSQL `query_canceled` SQLSTATE. */
const queryCanceledCode = "57014"
const cancelRequestTimeoutMillis = 5000
const terminateTimeoutMillis = 1000
const unlistenTimeoutMillis = 5000
/** How many statements a multiplexed session keeps on the wire at once. */
const maxPipelineDepth = 128
const streamPauseThreshold = 512

class PgConnectionImpl implements PgConnection {
  readonly [TypeId]: TypeId = TypeId
  readonly config: Config
  readonly processId: number
  readonly session: Session
  /** The custom codec registry, or `undefined` for the builtin catalogue. */
  readonly registry: PgTypes.Registry | undefined
  readonly bindEncoder: BindEncoder
  /** The statements this session has named, or `undefined` when disabled. */
  readonly prepared: PreparedCache | undefined
  readonly resolved: ResolvedConfig
  readonly multiplex: boolean
  /** Serializes statements: one in-flight extended-query cycle. */
  readonly wire = Semaphore.makeUnsafe(1)
  /** Exclusive-ownership queue used by `pin` and unpinned statements. */
  readonly owner = Semaphore.makeUnsafe(1)
  pinned = false
  consumer: Consumer | undefined
  deadWith: SqlError | undefined
  closed = false
  cancelPending = false
  /** Reported by the latest `ReadyForQuery`. */
  transactionStatus: PgProtocol.TransactionStatus = "I"
  readonly channels = new Map<string, Set<Queue.Queue<Notification, SqlError>>>()
  readonly retireHooks = new Set<() => void>()
  /** Queued but not yet written; drained into `pipelineInFlight` on flush. */
  readonly pipelinePending: Array<PipelineEntry> = []
  /** Written and awaiting their `ReadyForQuery`, oldest first. */
  readonly pipelineInFlight: Array<PipelineEntry> = []
  pipelineHead = 0
  pipelineFlushScheduled = false
  readonly pipelineIdleWaiters = new Set<() => void>()
  readonly [internalsKey]: ConnectionInternals

  constructor(config: Config, resolved: ResolvedConfig, session: Session, registry: PgTypes.Registry | undefined) {
    this.config = config
    this.resolved = resolved
    this.session = session
    this.processId = session.processId
    this.registry = registry
    this.bindEncoder = makeBindEncoder(registry)
    this.prepared = preparedCacheFor(config)
    this.multiplex = config.multiplex ?? false
    this[internalsKey] = {
      base: this,
      deadError: () => this.deadWith,
      retireHooks: this.retireHooks,
      onTransportClose: (f) => {
        if (session.socket.closed) f()
        else session.socket.once("close", f)
      }
    }
    session.parser.onFieldError = this.onFieldError
    session.socket.on("data", this.onData)
    session.socket.on("error", this.onSocketError)
    session.socket.on("close", this.onSocketClose)
  }

  private readonly onData = (chunk: Uint8Array): void => {
    try {
      this.session.parser.pushEach(chunk, this.dispatch)
    } catch (cause) {
      // Field-reader errors go to `onFieldError`, so a `ParseError` means the
      // framing is broken; anything else was thrown while handling a message.
      return this.fatal(
        cause instanceof PgProtocol.ParseError
          ? connectionQueryError(cause, "PgConnection: Failed to parse server messages")
          : queryError(cause, "PgConnection: Failed to decode row")
      )
    }
    if (this.deadWith === undefined) this.consumer?.onBatchEnd?.()
  }

  /**
   * Codecs are pure and the parser has consumed the whole row, so a value that
   * cannot be decoded fails only the statement that read it.
   */
  private readonly onFieldError = (cause: unknown): void => {
    if (this.deadWith !== undefined) return
    const error = queryError(cause, "PgConnection: Failed to decode row")
    if (this.consumer !== undefined) return this.consumer.onDecodeFailure(error)
    this.fatal(error)
  }

  private readonly onSocketError = (cause: Error): void =>
    this.fatal(connectionQueryError(cause, "PgConnection: Socket error"))

  private readonly onSocketClose = (): void =>
    this.fatal(connectionQueryError(new Error("Connection closed"), "PgConnection: Connection closed"))

  private readonly dispatch = (message: PgProtocol.BackendMessage<unknown>): void => {
    if (this.deadWith !== undefined) return
    switch (message._tag) {
      case "ErrorResponse":
        if (message.fields.code === queryCanceledCode) this.cancelPending = false
        break
      case "ReadyForQuery": {
        this.transactionStatus = message.status
        if (!this.cancelPending) break
        // Without a 57014 response, a late cancel could interrupt the next statement.
        // Retire before waking the caller, which may immediately submit another query.
        const consumer = this.consumer
        this.consumer = undefined
        this.fatal(unconfirmedCancelError())
        return consumer?.onMessage(message)
      }
      case "NotificationResponse": {
        const queues = this.channels.get(message.channel)
        if (queues !== undefined) {
          const notification: Notification = {
            processId: message.pid,
            channel: message.channel,
            payload: message.payload
          }
          for (const queue of queues) Queue.offerUnsafe(queue, notification)
        }
        return
      }
      case "ParameterStatus":
      case "NoticeResponse":
        return
    }
    if (this.consumer !== undefined) return this.consumer.onMessage(message)
    if (message._tag === "ErrorResponse") {
      return this.fatal(
        new SqlError({
          reason: classifyFields(message.fields, "PgConnection: The server reported an error", "query")
        })
      )
    }
    this.fatal(
      connectionQueryError(
        new Error(`Unexpected ${message._tag} while idle`),
        `PgConnection: Unexpected ${message._tag} while idle`
      )
    )
  }

  fatal(error: SqlError, destroySocket = true): void {
    if (this.deadWith !== undefined) return
    this.deadWith = error
    if (destroySocket) this.session.socket.destroy()
    const consumer = this.consumer
    this.consumer = undefined
    if (!this.closed) {
      for (const hook of this.retireHooks) hook()
    }
    consumer?.onFatal(error)
    const sets = Array.from(this.channels.values())
    this.channels.clear()
    const cause = this.closed ? Cause.interrupt() : Cause.fail(error)
    for (const set of sets) {
      for (const queue of set) Queue.failCauseUnsafe(queue, cause)
    }
  }

  closeUnsafe(): void {
    this.closed = true
    const socket = this.session.socket
    let destroySocket = true
    if (this.deadWith === undefined && socket.writable) {
      try {
        // Once Terminate and our FIN have reached the kernel there is nothing
        // left to read, so the descriptor is released without waiting for the
        // peer's FIN, which a half-open proxy may never send.
        const timeout = setTimeout(() => socket.destroy(), terminateTimeoutMillis)
        timeout.unref()
        socket.once("finish", () => socket.destroy())
        socket.once("close", () => clearTimeout(timeout))
        socket.end(PgProtocol.encodeTerminate())
        destroySocket = false
      } catch {
        // Fall back to the fatal path's immediate destroy below.
      }
    }
    this.fatal(
      new SqlError({
        reason: new ConnectionError({
          cause: new Error("Connection is closed"),
          message: "PgConnection: Connection is closed",
          operation: "query"
        })
      }),
      destroySocket
    )
    socket.off("data", this.onData)
    socket.off("error", this.onSocketError)
    socket.off("close", this.onSocketClose)
    this.retireHooks.clear()
  }

  /** Plans one execution. `cache` is `undefined` to force the unnamed path. */
  readonly encodeQuery = (
    sql: string,
    params: ReadonlyArray<unknown>,
    cache: PreparedCache | undefined,
    output: Output = "rows"
  ): Plan => encodeQuery(sql, params, this.registry, this.bindEncoder, cache, output === "text")

  readonly queryCycle = (sql: string, params: ReadonlyArray<unknown>): EncodeCycle => (cache, output) =>
    this.encodeQuery(sql, params, cache, output)

  readonly batchCycle = (statements: ReadonlyArray<BatchStatement>): EncodeCycle => () =>
    encodeBatch(statements, this.registry, this.bindEncoder)

  /**
   * Routes backend messages to the oldest statement still on the wire.
   *
   * Every cycle carries its own `Sync`, so the backend answers them in order
   * and finishes each with a `ReadyForQuery`. That boundary is what advances
   * the queue, and it is also why a statement the backend rejects only skips
   * the rest of its own cycle: the ones queued behind it still run.
   */
  private readonly pipelineConsumer: Consumer = {
    onMessage: (message) => {
      const entry = this.pipelineInFlight[this.pipelineHead]
      if (entry === undefined) {
        return this.fatal(connectionQueryError(
          new Error(`Unexpected ${message._tag} without an in-flight query`),
          `PgConnection: Unexpected ${message._tag} without an in-flight query`
        ))
      }
      entry.machine.onMessage(message)
    },
    onDecodeFailure: (error) => {
      const entry = this.pipelineInFlight[this.pipelineHead]
      if (entry === undefined) return this.fatal(error)
      entry.machine.onDecodeFailure(error)
    },
    onBatchEnd: () => this.flushPipeline(),
    onFatal: (error) => {
      const entries = [
        ...this.pipelineInFlight.slice(this.pipelineHead),
        ...this.pipelinePending
      ]
      this.pipelineInFlight.length = 0
      this.pipelineHead = 0
      this.pipelinePending.length = 0
      this.pipelineFlushScheduled = false
      for (const entry of entries) {
        if (!entry.abandoned) Deferred.doneUnsafe(entry.deferred, Effect.fail(error))
      }
      this.notifyPipelineIdle()
    }
  }

  private readonly pipelineDepth = (): number => this.pipelineInFlight.length - this.pipelineHead

  private readonly pipelineIsIdle = (): boolean => this.pipelineDepth() === 0 && this.pipelinePending.length === 0

  private readonly notifyPipelineIdle = (): void => {
    if (!this.pipelineIsIdle()) return
    this.consumer = undefined
    this.session.parser.readField = undefined
    const waiters = Array.from(this.pipelineIdleWaiters)
    this.pipelineIdleWaiters.clear()
    for (const waiter of waiters) waiter()
  }

  /** Resolves once nothing is on the wire, so `pin` can take the connection. */
  readonly waitPipelineIdle: Effect.Effect<void> = Effect.callback((resume) => {
    if (this.pipelineIsIdle()) return resume(Effect.void)
    const waiter = () => resume(Effect.void)
    this.pipelineIdleWaiters.add(waiter)
    return Effect.sync(() => this.pipelineIdleWaiters.delete(waiter))
  })

  private readonly finishPipelineEntry = (
    entry: PipelineEntry,
    result: Effect.Effect<QueryOutput, SqlError>
  ): void => {
    if (this.pipelineInFlight[this.pipelineHead] !== entry) {
      return this.fatal(connectionQueryError(
        new Error("A pipelined query completed out of order"),
        "PgConnection: A pipelined query completed out of order"
      ))
    }
    this.pipelineHead++
    // The next statement's rows can be in this same chunk, so its reader has to
    // be in place before the parser reads on.
    this.session.parser.readField = this.pipelineInFlight[this.pipelineHead]?.machine.readField
    if (!entry.abandoned) Deferred.doneUnsafe(entry.deferred, result)
    // Compact once half consumed so a continuously busy pipeline stays bounded.
    if (this.pipelineHead * 2 >= this.pipelineInFlight.length) {
      this.pipelineInFlight.splice(0, this.pipelineHead)
      this.pipelineHead = 0
    }
  }

  /** Writes everything queued since the last flush as one batch. */
  private readonly flushPipeline = (): void => {
    this.pipelineFlushScheduled = false
    if (this.deadWith !== undefined) return
    let capacity = maxPipelineDepth - this.pipelineDepth()
    if (capacity <= 0) return
    const wasEmpty = this.pipelineDepth() === 0
    const batch: Array<PipelineEntry> = []
    let index = 0
    while (capacity > 0 && index < this.pipelinePending.length) {
      const entry = this.pipelinePending[index++]
      if (entry.abandoned) {
        if (entry.plan.parses && entry.plan.prepared !== undefined) {
          entry.plan.prepared.parsing = false
        }
        continue
      }
      batch.push(entry)
      this.pipelineInFlight.push(entry)
      capacity--
    }
    this.pipelinePending.splice(0, index)
    if (batch.length === 0) {
      this.notifyPipelineIdle()
      return
    }
    if (wasEmpty) this.session.parser.readField = batch[0].machine.readField
    const frame = batch.length === 1
      ? batch[0].plan.frame
      : concat(batch.map((entry) => entry.plan.frame))
    try {
      this.session.socket.write(frame)
    } catch (cause) {
      this.fatal(connectionQueryError(cause, "PgConnection: Failed to write query batch"))
    }
  }

  private readonly schedulePipelineFlush = (): void => {
    if (this.pipelineFlushScheduled || this.pipelineDepth() >= maxPipelineDepth) return
    this.pipelineFlushScheduled = true
    // A microtask is what lets fibers submitted in the same tick share a write.
    queueMicrotask(this.flushPipeline)
  }

  /**
   * One cycle on a multiplexed connection. The `owner` permit is only taken to
   * queue the statement, so a pin still orders against submissions without
   * serializing them.
   */
  private readonly pipelineCycle = (
    encode: EncodeCycle,
    output: Output,
    cache: PreparedCache | undefined
  ): Effect.Effect<QueryOutput, SqlError> =>
    Effect.flatMap(
      this.owner.withPermit(Effect.suspend(() => {
        if (this.deadWith !== undefined) return Effect.fail(this.deadWith)
        let plan: Plan
        try {
          plan = encode(cache, output)
        } catch (cause) {
          return Effect.fail(queryError(cause, "PgConnection: Failed to encode query"))
        }
        const deferred = Deferred.makeUnsafe<QueryOutput, SqlError>()
        let entry: PipelineEntry
        const machine = new QueryMachine(this, plan, output, (result) => this.finishPipelineEntry(entry, result))
        entry = { plan, deferred, machine, abandoned: false }
        this.pipelinePending.push(entry)
        this.consumer = this.pipelineConsumer
        this.schedulePipelineFlush()
        return Effect.succeed(entry)
      })),
      (entry) => {
        const awaited = Deferred.await(entry.deferred).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              entry.abandoned = true
            })
          )
        )
        if (cache === undefined || entry.plan.parses) return awaited
        return retryStale(entry.plan, cache, awaited, () => this.pipelineCycle(encode, output, undefined))
      }
    )

  /**
   * Runs one cycle for a caller that owns the session. No wire permit is needed
   * because competing pinned work and streams must acquire `owner` first.
   */
  readonly cycleOwned = (
    encode: EncodeCycle,
    output: Output,
    cache: PreparedCache | undefined
  ): Effect.Effect<QueryOutput, SqlError> => Effect.suspend(() => this.attempt(encode, output, cache))

  /**
   * Runs one cycle. A reused statement the backend has since dropped, or whose
   * plan no longer matches its columns, is parsed again on a second attempt;
   * that attempt skips the cache, so it cannot loop.
   */
  private readonly attempt = (
    encode: EncodeCycle,
    output: Output,
    cache: PreparedCache | undefined
  ): Effect.Effect<QueryOutput, SqlError> => {
    if (this.deadWith !== undefined) return Effect.fail(this.deadWith)
    let plan: Plan
    try {
      plan = encode(cache, output)
    } catch (cause) {
      return Effect.fail(queryError(cause, "PgConnection: Failed to encode query"))
    }
    const run = runQuery(this, plan, output)
    if (cache === undefined || plan.parses) return run
    return retryStale(plan, cache, run, () => this.attempt(encode, output, undefined))
  }

  /** Sends a `CancelRequest` for this session on a side connection. */
  readonly cancel: Effect.Effect<void> = Effect.suspend(() => {
    if (this.deadWith !== undefined) return Effect.void
    if (this.consumer === undefined) this.fatal(unconfirmedCancelError())
    else this.cancelPending = true
    return sendCancelRequest(this.resolved, this.session)
  })

  readonly pin: Effect.Effect<PinnedPgConnection, never, Scope.Scope> = Effect.suspend(() => {
    const reserve = this[internalsKey].reserve
    return reserve === undefined ? this.pinExclusive : Effect.andThen(reserve, this.pinExclusive)
  })

  // Only the waits are interruptible, so a caller can bound how long it waits
  // for the connection without leaking the `owner` permit.
  private readonly pinExclusive: Effect.Effect<PinnedPgConnection, never, Scope.Scope> = Effect.acquireRelease(
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(restore(this.owner.take(1)), () =>
        // Holding `owner` stops new submissions; a pipeline already on the wire
        // still has to drain before this fiber owns the connection.
        Effect.map(
          Effect.onInterrupt(restore(this.waitPipelineIdle), () => this.owner.release(1)),
          () => {
            this.pinned = true
            return new PinnedPgConnection(this)
          }
        ))
    ),
    (view) =>
      Effect.flatMap(
        Effect.suspend(() => {
          view.released = true
          this.pinned = false
          // An `UNLISTEN` that took the wire before the release is bounded by its
          // own timeout, so wait for it rather than treating it as leaked work.
          return view.unlistening > 0 ? Effect.as(this.wire.take(1), true) : this.wire.takeIfAvailable(1)
        }),
        (idle) => {
          // Retire rather than wait indefinitely for leaked work to finish.
          if (!idle || view.listeners > 0) {
            this.fatal(connectionQueryError(
              new Error("Pinned connection released with work outstanding"),
              "PgConnection: Pinned connection released with work outstanding"
            ))
          } else if (view.startedIdle && this.transactionStatus !== "I") {
            // An unfinished transaction the pin began would leak into the next
            // checkout; transactions open before the pin belong to the caller.
            this.fatal(connectionQueryError(
              new Error("Pinned connection released inside a transaction"),
              "PgConnection: Pinned connection released inside a transaction"
            ))
          }
          return idle ? Effect.andThen(this.wire.release(1), this.owner.release(1)) : this.owner.release(1)
        }
      ),
    { interruptible: true }
  )

  private readonly run = (
    encode: EncodeCycle,
    output: Output,
    cache: PreparedCache | undefined
  ): Effect.Effect<QueryOutput, SqlError> =>
    this.multiplex
      ? this.pipelineCycle(encode, output, cache)
      : this.owner.withPermit(this.cycleOwned(encode, output, cache))

  readonly query = (sql: string, params?: ReadonlyArray<unknown>, prepare = true): Effect.Effect<Result, SqlError> =>
    Effect.map(
      this.run(this.queryCycle(sql, params ?? emptyParams), "rows", prepare ? this.prepared : undefined),
      takeResult
    )

  readonly queryValues = (
    sql: string,
    params?: ReadonlyArray<unknown>,
    prepare = true
  ): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError> =>
    Effect.map(
      this.run(this.queryCycle(sql, params ?? emptyParams), "values", prepare ? this.prepared : undefined),
      takeValues
    )

  readonly queryTextValues = (
    sql: string,
    params?: ReadonlyArray<unknown>,
    prepare = true
  ): Effect.Effect<TextResult, SqlError> =>
    Effect.map(
      this.run(this.queryCycle(sql, params ?? emptyParams), "text", prepare ? this.prepared : undefined),
      takeText
    )

  readonly batch = (statements: ReadonlyArray<BatchStatement>): Effect.Effect<ReadonlyArray<Result>, SqlError> =>
    Effect.suspend(() => {
      const snapshot = statements.slice()
      return snapshot.length === 0
        ? Effect.succeed([])
        : Effect.map(this.run(this.batchCycle(snapshot), "rows", undefined), takeResults)
    })

  readonly stream = (sql: string, params?: ReadonlyArray<unknown>): Stream.Stream<Row, SqlError> =>
    streamRows(this, this.pin, sql, params ?? emptyParams)

  readonly listen = (
    channel: string
  ): Effect.Effect<Queue.Dequeue<Notification, SqlError>, SqlError, Scope.Scope> =>
    listenChannel(this, this.pin, channel)

  readonly interrupt: Effect.Effect<void> = Effect.suspend(() =>
    this.multiplex && !this.pinned ? Effect.void : this.cancel
  )
}

/**
 * The view of a session returned by `pin`: statements skip the ownership
 * queue and re-pinning is a no-op, making `pin` reentrant for `stream` and
 * `listen` running inside a transaction.
 */
class PinnedPgConnection implements PgConnection {
  readonly [TypeId]: TypeId = TypeId
  readonly base: PgConnectionImpl
  readonly [internalsKey]: ConnectionInternals
  readonly pin: Effect.Effect<PinnedPgConnection, never, Scope.Scope>
  released = false
  listeners = 0
  unlistening = 0
  /** No transaction was open when the pin took the session. */
  readonly startedIdle: boolean

  constructor(base: PgConnectionImpl) {
    this.base = base
    this[internalsKey] = base[internalsKey]
    this.pin = Effect.succeed(this)
    this.startedIdle = base.transactionStatus === "I"
  }

  // Check the lease under the wire permit so queued work cannot run after release.
  private cycle(
    encode: EncodeCycle,
    output: Output,
    cache: PreparedCache | undefined
  ): Effect.Effect<QueryOutput, SqlError> {
    return this.base.wire.withPermit(Effect.suspend(() =>
      this.released
        ? Effect.fail(pinReleasedError())
        : this.base.cycleOwned(encode, output, cache)
    ))
  }

  readonly interrupt: Effect.Effect<void> = Effect.suspend(() => this.released ? Effect.void : this.base.cancel)

  get config(): Config {
    return this.base.config
  }

  get processId(): number {
    return this.base.processId
  }

  readonly query = (sql: string, params?: ReadonlyArray<unknown>, prepare = true): Effect.Effect<Result, SqlError> =>
    Effect.map(
      this.cycle(this.base.queryCycle(sql, params ?? emptyParams), "rows", prepare ? this.base.prepared : undefined),
      takeResult
    )

  readonly queryValues = (
    sql: string,
    params?: ReadonlyArray<unknown>,
    prepare = true
  ): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError> =>
    Effect.map(
      this.cycle(this.base.queryCycle(sql, params ?? emptyParams), "values", prepare ? this.base.prepared : undefined),
      takeValues
    )

  readonly queryTextValues = (
    sql: string,
    params?: ReadonlyArray<unknown>,
    prepare = true
  ): Effect.Effect<TextResult, SqlError> =>
    Effect.map(
      this.cycle(this.base.queryCycle(sql, params ?? emptyParams), "text", prepare ? this.base.prepared : undefined),
      takeText
    )

  readonly batch = (statements: ReadonlyArray<BatchStatement>): Effect.Effect<ReadonlyArray<Result>, SqlError> =>
    Effect.suspend(() => {
      const snapshot = statements.slice()
      return snapshot.length === 0
        ? Effect.succeed([])
        : Effect.map(this.cycle(this.base.batchCycle(snapshot), "rows", undefined), takeResults)
    })

  readonly stream = (sql: string, params?: ReadonlyArray<unknown>): Stream.Stream<Row, SqlError> =>
    streamRows(this.base, this.pin, sql, params ?? emptyParams)

  readonly listen = (
    channel: string
  ): Effect.Effect<Queue.Dequeue<Notification, SqlError>, SqlError, Scope.Scope> =>
    listenChannel(this.base, this.pin, channel)
}

/** What a cycle collects: object rows, decoded positional rows, or positional text. */
type Output = "rows" | "values" | "text"

interface QueryOutput {
  /** One result per statement, in order. */
  readonly results: ReadonlyArray<Result>
  readonly values: ReadonlyArray<ReadonlyArray<unknown>>
}

const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

const inferredParameter = (oid: number, value: unknown): PgTypes.Parameter => ({
  [PgTypes.ParameterTypeId]: PgTypes.ParameterTypeId,
  oid,
  value
})

const inferScalar = (value: unknown): PgTypes.Parameter => {
  if (PgTypes.isParameter(value)) return value
  if (value === null || value === undefined) return inferredParameter(0, null)
  switch (typeof value) {
    case "boolean":
      return inferredParameter(PgTypes.OID.bool, value)
    case "bigint":
      return inferredParameter(PgTypes.OID.int8, value)
    case "number":
      if (Number.isInteger(value)) {
        if (value >= INT32_MIN && value <= INT32_MAX) {
          return inferredParameter(PgTypes.OID.int4, value)
        }
        if (Number.isSafeInteger(value)) {
          return inferredParameter(PgTypes.OID.int8, BigInt(value))
        }
      }
      return inferredParameter(PgTypes.OID.float8, value)
    case "string":
      // Bound with no concrete type, as a text-format literal, so the backend
      // derives the type from the statement: a string works against a bigint
      // or timestamp column the way it did with the text-protocol drivers.
      return inferredParameter(0, value)
  }
  if (value instanceof Date) return inferredParameter(PgTypes.OID.timestamptz, value)
  if (value instanceof Uint8Array) return inferredParameter(PgTypes.OID.bytea, value)
  if (value instanceof Int8Array) {
    return inferredParameter(
      PgTypes.OID.bytea,
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    )
  }
  // Reject extra fields rather than discard them; the codec validates field types.
  if (
    typeof value === "object" && Reflect.ownKeys(value).length === 3 &&
    Object.hasOwn(value, "months") && Object.hasOwn(value, "days") && Object.hasOwn(value, "microseconds")
  ) {
    return inferredParameter(PgTypes.OID.interval, value)
  }
  throw new PgTypes.CodecError({ message: `Cannot infer a PostgreSQL type for ${String(value)}` })
}

/** Quoting every element keeps delimiters, whitespace and the string `"NULL"` intact. */
const arrayLiteral = (values: ReadonlyArray<unknown>): string => {
  let literal = "{"
  for (let index = 0; index < values.length; index++) {
    if (index > 0) literal += ","
    const value = values[index]
    literal += value === null ? "NULL" : `"${String(value).replace(/[\\"]/g, "\\$&")}"`
  }
  return literal + "}"
}

const inferParameter = (value: unknown, registry: PgTypes.Registry | undefined): PgTypes.Parameter => {
  if (!Array.isArray(value)) return inferScalar(value)
  let elementOid: number | undefined
  let strings = false
  const values: Array<unknown> = new Array(value.length)
  for (let index = 0; index < value.length; index++) {
    const element = value[index]
    if (Array.isArray(element)) {
      throw new PgTypes.CodecError({ message: "Nested array parameters are not supported" })
    }
    const parameter = inferScalar(element)
    if (Array.isArray(parameter.value)) {
      throw new PgTypes.CodecError({ message: "Nested array parameters are not supported" })
    }
    values[index] = parameter.value
    if (parameter.oid === 0) {
      if (parameter.value !== null) strings = true
      continue
    }
    if (elementOid === undefined) elementOid = parameter.oid
    else if (elementOid !== parameter.oid) {
      throw new PgTypes.CodecError({ message: "Array parameter elements must have the same inferred OID" })
    }
  }
  if (elementOid === undefined) {
    // Only strings and nulls: the backend infers the array type, as for scalar strings.
    return inferredParameter(0, arrayLiteral(values))
  }
  // Next to typed elements, plain strings bind as `text`.
  if (strings && elementOid !== PgTypes.OID.text) {
    throw new PgTypes.CodecError({ message: "Array parameter elements must have the same inferred OID" })
  }
  const arrayOid = PgTypes.arrayOidFor(elementOid, registry)
  if (arrayOid === undefined) {
    throw new PgTypes.CodecError({ message: `No array type known for element OID ${elementOid}` })
  }
  return inferredParameter(arrayOid, values)
}

/**
 * Joins the parts of a frame into the buffer that goes on the wire.
 *
 * The buffer comes from Node's pool and can be passed directly to
 * `socket.write`. Every byte is initialized before the buffer is returned.
 */
const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  let length = 0
  for (let index = 0; index < chunks.length; index++) length += chunks[index].length
  const output = Buffer.allocUnsafe(length)
  let offset = 0
  for (let index = 0; index < chunks.length; index++) {
    output.set(chunks[index], offset)
    offset += chunks[index].length
  }
  return output
}

const emptyParams: ReadonlyArray<unknown> = []

const takeResult = (output: QueryOutput): Result => output.results[0]
const takeResults = (output: QueryOutput): ReadonlyArray<Result> => output.results
const takeValues = (output: QueryOutput): ReadonlyArray<ReadonlyArray<unknown>> => output.values
const takeText = ({ results, values }: QueryOutput): TextResult => {
  const result = results[0]
  return {
    command: result.command,
    rowCount: result.rowCount,
    oid: result.oid,
    fields: result.fields,
    values: values as ReadonlyArray<ReadonlyArray<string | null>>
  }
}

/**
 * The tail of every extended-query frame. `Describe` names the unnamed portal,
 * `Execute` runs it without a row limit, and `Sync` closes the cycle; none of
 * the three carries per-query state, so the bytes are encoded once.
 */
const sync: Uint8Array = PgProtocol.encodeSync()
const execute: Uint8Array = PgProtocol.encodeExecute({ portal: "", maxRows: 0 })
/** `Describe` / `Execute` for one batch statement; the batch ends with one `Sync`. */
const describeExecute: Uint8Array = concat([PgProtocol.encodeDescribe({ target: "portal", name: "" }), execute])
const describeExecuteSync: Uint8Array = concat([describeExecute, sync])

/** The same tail for a statement whose columns are already known. */
const executeSync: Uint8Array = concat([execute, sync])

/** The default number of statements a connection keeps prepared. */
const defaultPreparedStatements = 100

/**
 * A statement the backend has parsed and holds under a name.
 *
 * `ready` turns true once `ParseComplete` confirms the backend has it and the
 * first execution has reported its columns. Until then the entry is treated as
 * a miss, which is safe because one cycle runs at a time. A `ready` entry with
 * no `description` describes a statement that returns no rows.
 */
interface Prepared {
  readonly name: string
  readonly key: string
  ready: boolean
  /** A cycle carrying this statement's `Parse` is on the wire. */
  parsing: boolean
  description: Description | undefined
}

/** One planned execution: the bytes to write and what to expect back. */
interface Plan {
  readonly frame: Uint8Array
  /** `CloseComplete` messages to consume before the cycle proper. */
  readonly closes: number
  /** Whether the frame carries a `Parse`. */
  readonly parses: boolean
  /** Whether the frame carries a `Describe`, so the columns arrive on the wire. */
  readonly describes: boolean
  /** The statement being filled in or reused, if this execution names one. */
  readonly prepared: Prepared | undefined
  /** Set when the columns were already known, so no `RowDescription` is coming. */
  readonly description: Description | undefined
  /** Set by the cycle when the backend rejected the name or the cached plan. */
  stale: boolean
  /** Number of statements in the cycle. */
  readonly statements: number
}

/** Plans one attempt. The cache is `undefined` on a retry; batches ignore both arguments. */
type EncodeCycle = (cache: PreparedCache | undefined, output: Output) => Plan

const encodeUnnamedParseBind = (
  sql: string,
  parameters: ReadonlyArray<PgTypes.Parameter>,
  parameterTypes: ReadonlyArray<number>,
  encodeBind: BindEncoder,
  textResults = false
): readonly [parse: Uint8Array, bind: Uint8Array] => {
  const parse = PgProtocol.encodeParse({ name: "", query: sql, parameterTypes })
  if (EffectResult.isFailure(parse)) throw parse.failure
  const bind = encodeBind({ portal: "", statement: "", parameters, textResults })
  if (EffectResult.isFailure(bind)) throw bind.failure
  return [parse.success, bind.success]
}

/** The unnamed path: `Parse` / `Bind` / `Describe` / `Execute` / `Sync`. */
const encodeUnnamed = (
  sql: string,
  parameters: ReadonlyArray<PgTypes.Parameter>,
  parameterTypes: ReadonlyArray<number>,
  encodeBind: BindEncoder,
  textResults: boolean
): Plan => {
  const [parse, bind] = encodeUnnamedParseBind(sql, parameters, parameterTypes, encodeBind, textResults)
  return {
    frame: concat([parse, bind, describeExecuteSync]),
    closes: 0,
    parses: true,
    describes: true,
    prepared: undefined,
    description: undefined,
    stale: false,
    statements: 1
  }
}

const inferParameters = (
  params: ReadonlyArray<unknown>,
  registry: PgTypes.Registry | undefined
): { readonly parameters: Array<PgTypes.Parameter>; readonly parameterTypes: Array<number> } => {
  const count = params.length
  const parameters: Array<PgTypes.Parameter> = new Array(count)
  const parameterTypes: Array<number> = new Array(count)
  for (let index = 0; index < count; index++) {
    const parameter = inferParameter(params[index], registry)
    parameters[index] = parameter
    parameterTypes[index] = parameter.oid
  }
  return { parameters, parameterTypes }
}

/**
 * Unnamed `Parse` / `Bind` / `Describe` / `Execute` per statement, then one
 * `Sync`. Nothing is named, so a batch bypasses the prepared statement cache
 * and is never retried.
 */
const encodeBatch = (
  statements: ReadonlyArray<BatchStatement>,
  registry: PgTypes.Registry | undefined,
  encodeBind: BindEncoder
): Plan => {
  const chunks: Array<Uint8Array> = []
  for (const statement of statements) {
    const { parameterTypes, parameters } = inferParameters(statement.params ?? emptyParams, registry)
    const [parse, bind] = encodeUnnamedParseBind(statement.sql, parameters, parameterTypes, encodeBind)
    chunks.push(parse, bind, describeExecute)
  }
  chunks.push(sync)
  return {
    frame: concat(chunks),
    closes: 0,
    parses: true,
    describes: true,
    prepared: undefined,
    description: undefined,
    stale: false,
    statements: statements.length
  }
}

/**
 * Builds one extended-query cycle as a single buffer, so a statement costs one
 * socket write.
 *
 * A statement the backend already holds under a name needs only
 * `Bind` / `Execute` / `Sync`: no `Parse` for the backend to plan and no
 * `Describe`, because the columns came back the first time and are cached with
 * the name. Statements evicted from the cache ride along as `Close` messages
 * rather than paying a round trip of their own.
 */
const encodeQuery = (
  sql: string,
  params: ReadonlyArray<unknown>,
  registry: PgTypes.Registry | undefined,
  encodeBind: BindEncoder,
  cache: PreparedCache | undefined,
  textResults: boolean
): Plan => {
  const { parameterTypes, parameters } = inferParameters(params, registry)

  if (cache === undefined) {
    return encodeUnnamed(sql, parameters, parameterTypes, encodeBind, textResults)
  }

  const prepared = cache.get(sql, parameterTypes, textResults)
  if (!prepared.ready && prepared.parsing) {
    // Another cycle is already on the wire carrying this name's `Parse`.
    // Naming it again would collide, and reusing it would mean binding to
    // columns nobody has seen yet, so this execution goes unnamed.
    return encodeUnnamed(sql, parameters, parameterTypes, encodeBind, textResults)
  }
  const bind = encodeBind({ portal: "", statement: prepared.name, parameters, textResults })
  if (EffectResult.isFailure(bind)) throw bind.failure
  const parse = prepared.ready ? undefined : PgProtocol.encodeParse({ name: prepared.name, query: sql, parameterTypes })
  if (parse !== undefined && EffectResult.isFailure(parse)) throw parse.failure
  const closeFrames = cache.takeCloses()

  if (parse === undefined) {
    return {
      frame: closeFrames === undefined
        ? concat([bind.success, executeSync])
        : concat([closeFrames.frames, bind.success, executeSync]),
      closes: closeFrames?.count ?? 0,
      parses: false,
      describes: false,
      prepared,
      description: prepared.description,
      stale: false,
      statements: 1
    }
  }

  prepared.parsing = true
  return {
    frame: closeFrames === undefined
      ? concat([parse.success, bind.success, describeExecuteSync])
      : concat([closeFrames.frames, parse.success, bind.success, describeExecuteSync]),
    closes: closeFrames?.count ?? 0,
    parses: true,
    describes: true,
    prepared,
    description: undefined,
    stale: false,
    statements: 1
  }
}

/**
 * Prepared statements for one connection, keyed by result format, parameter
 * OIDs, and SQL text. Text-format runs are keyed separately because cached
 * descriptions hold format-specific column readers.
 *
 * The cache is bounded and evicts least-recently-used. An evicted statement is
 * closed on the backend, but its `Close` waits for the next statement to go
 * out rather than taking a round trip of its own.
 */
class PreparedCache {
  readonly max: number
  private readonly statements = new Map<string, Prepared>()
  private readonly namespace = randomBytes(8).toString("hex")
  private closes: Array<Uint8Array> | undefined
  private counter = 0

  constructor(max: number) {
    this.max = max
  }

  get(sql: string, parameterTypes: ReadonlyArray<number>, textResults: boolean): Prepared {
    const key = `${textResults ? "T" : "B"}\u0000${parameterTypes.join(",")}\u0000${sql}`
    const found = this.statements.get(key)
    if (found !== undefined) {
      // Re-insert to move it to the end: `Map` iterates in insertion order, so
      // the first key is the least recently used one.
      this.statements.delete(key)
      this.statements.set(key, found)
      this.trim(found)
      return found
    }
    const prepared: Prepared = {
      name: `effect_${this.namespace}_${++this.counter}`,
      key,
      ready: false,
      parsing: false,
      description: undefined
    }
    this.statements.set(key, prepared)
    this.trim(prepared)
    return prepared
  }

  /**
   * A statement still being parsed cannot be closed yet: its `Parse` may not
   * have reached the socket. Let the cache exceed its bound temporarily, then
   * discard abandoned entries and close excess ready statements on access.
   */
  private trim(protectedStatement?: Prepared): void {
    while (this.statements.size > this.max) {
      let evicted: Prepared | undefined
      for (const prepared of this.statements.values()) {
        if (prepared !== protectedStatement && (prepared.ready || !prepared.parsing)) {
          evicted = prepared
          break
        }
      }
      if (evicted === undefined) return
      this.statements.delete(evicted.key)
      if (evicted.ready) this.close(evicted.name)
    }
  }

  /**
   * Drops a statement the backend no longer holds, or whose plan went stale.
   *
   * The name is closed either way. A plan that went stale is still held under
   * it, and re-parsing would collide; a name the backend has already lost
   * ignores the `Close`, which Postgres treats as a success.
   */
  evict(prepared: Prepared): void {
    if (prepared.parsing) return
    if (this.statements.delete(prepared.key) && prepared.ready) this.close(prepared.name)
  }

  /**
   * Drops a statement whose parsing cycle failed before its columns arrived.
   *
   * A `Parse` that completed before the error outlives the failed cycle, so
   * the backend may hold the name while the entry can never become ready. The
   * name is closed either way: closing one the backend never registered is a
   * no-op.
   */
  evictFailed(prepared: Prepared): void {
    this.statements.delete(prepared.key)
    this.close(prepared.name)
  }

  private close(name: string): void {
    ;(this.closes ??= []).push(PgProtocol.encodeClose({ target: "statement", name }))
  }

  takeCloses(): { readonly frames: Uint8Array; readonly count: number } | undefined {
    const closes = this.closes
    if (closes === undefined) return undefined
    this.closes = undefined
    return { frames: closes.length === 1 ? closes[0] : concat(closes), count: closes.length }
  }
}

/**
 * SQLSTATEs that mean "this name is no longer usable": the backend lost the
 * statement, or the plan behind it no longer matches the columns it was
 * prepared for. Both are recovered by parsing the statement again.
 */
const isStalePreparedStatement = (code: string | undefined): boolean => code === "26000" || code === "0A000"

type BindEncoder = (options: {
  readonly portal: string
  readonly statement: string
  readonly parameters: ReadonlyArray<PgTypes.Parameter>
  readonly textResults: boolean
}) => EffectResult.Result<Uint8Array, PgProtocol.EncodeError | PgTypes.CodecError>

/**
 * The default builtin-catalogue encoder, shared by every connection without a
 * custom registry. Passing `PgTypes.writeParameter` itself engages
 * `makeBindEncoder`'s unsafe fast path.
 */
const defaultBindEncoder: BindEncoder = PgProtocol.makeBindEncoder(PgTypes.writeParameter, PgTypes.isTextFormat)

/** One bind encoder per registry, since building one allocates a closure. */
const makeBindEncoder = (registry: PgTypes.Registry | undefined): BindEncoder =>
  registry === undefined
    ? defaultBindEncoder
    : PgProtocol.makeBindEncoder(
      (sink: PgProtocol.ValueSink, parameter: PgTypes.Parameter) => PgTypes.writeParameter(sink, parameter, registry),
      PgTypes.isTextFormat
    )

const queryError = (cause: unknown, message: string): SqlError =>
  new SqlError({ reason: new UnknownError({ cause, message, operation: "query" }) })

/**
 * Retries a cycle whose named statement the backend no longer honors: the
 * statement is dropped from the cache and the retry runs unnamed, so it cannot
 * loop.
 */
const retryStale = (
  plan: Plan,
  cache: PreparedCache,
  run: Effect.Effect<QueryOutput, SqlError>,
  rerun: () => Effect.Effect<QueryOutput, SqlError>
): Effect.Effect<QueryOutput, SqlError> =>
  Effect.catchCause(run, (cause) => {
    if (!plan.stale) return Effect.failCause(cause)
    cache.evict(plan.prepared!)
    return rerun()
  })

const connectionQueryError = (cause: unknown, message: string): SqlError =>
  new SqlError({ reason: new ConnectionError({ cause, message, operation: "query" }) })

const pinReleasedError = (): SqlError =>
  connectionQueryError(new Error("Pinned connection was released"), "PgConnection: Pinned connection was released")

const unconfirmedCancelError = (): SqlError =>
  connectionQueryError(
    new Error("Connection retired after unconfirmed cancellation"),
    "PgConnection: Connection retired after unconfirmed cancellation"
  )

const escapeIdentifier = (identifier: string): string => `"${identifier.replaceAll("\"", "\"\"")}"`

type QueryPhase = "close" | "parse" | "bind" | "describe" | "rows" | "complete" | "error" | "drain"

/**
 * After a row fails to decode the server has seen no error, so the cycle runs
 * to its `ReadyForQuery` and these are skipped on the way. The decode failure
 * is kept even over a later `ErrorResponse`.
 */
const skippedWhileDraining = (message: PgProtocol.BackendMessage<unknown>): boolean =>
  message._tag === "DataRow" || message._tag === "CommandComplete" || message._tag === "EmptyQueryResponse" ||
  message._tag === "ErrorResponse"

/** Backend messages that open each subsequent statement in a batch. */
const opensStatement = (message: PgProtocol.BackendMessage<unknown>): boolean =>
  message._tag === "ParseComplete" || message._tag === "BindComplete" || message._tag === "RowDescription" ||
  message._tag === "NoData"

/**
 * Splits a command tag such as `SELECT 3` or `INSERT 0 1`. Reading the two
 * spaces directly keeps a completed statement from allocating the parts array
 * that splitting on every space would.
 */
const parseCommandTag = (tag: string): { command: string; rowCount: number; oid: number | null } => {
  const firstSpace = tag.indexOf(" ")
  if (firstSpace < 0) return { command: tag, oid: null, rowCount: 0 }
  const command = tag.slice(0, firstSpace)
  const secondSpace = tag.indexOf(" ", firstSpace + 1)
  if (command === "INSERT" && secondSpace > 0) {
    return {
      command,
      oid: Number(tag.slice(firstSpace + 1, secondSpace)),
      rowCount: Number(tag.slice(secondSpace + 1))
    }
  }
  const last = tag.slice((secondSpace < 0 ? firstSpace : secondSpace) + 1)
  return { command, oid: null, rowCount: isDigits(last) ? Number(last) : 0 }
}

const isDigits = (value: string): boolean => {
  if (value.length === 0) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return true
}

/**
 * Tracks one query cycle while the connection routes backend messages to it.
 * Each pipelined cycle keeps its own parser state and completes once.
 */
class QueryMachine implements Consumer {
  private readonly conn: PgConnectionImpl
  private readonly plan: Plan
  private readonly finish: (effect: Effect.Effect<QueryOutput, SqlError>) => void
  /** Installed on the parser while this machine is at the head of the queue. */
  readonly readField: PgProtocol.FieldReader<unknown> | undefined
  private readonly output: Output
  /** Object rows, or `undefined` when the caller asked for positional ones. */
  private rows: Array<Row> | undefined
  private values: Array<ReadonlyArray<unknown>> | undefined
  /** Statements left, including the current one. */
  private remaining: number
  private readonly results: Array<Result> = []

  private closes: number
  private phase: QueryPhase
  private fieldCount: number
  private resultFields: ReadonlyArray<Field>
  private rowBuilder: RowBuilder | undefined
  private command = ""
  private rowCount = 0
  private oid: number | null = null
  private failure: SqlError | undefined
  private done = false
  private aborted = false
  private drainDone: (() => void) | undefined

  constructor(
    conn: PgConnectionImpl,
    plan: Plan,
    output: Output,
    finish: (effect: Effect.Effect<QueryOutput, SqlError>) => void
  ) {
    this.conn = conn
    this.plan = plan
    this.finish = finish
    this.output = output
    this.rows = output === "rows" ? [] : undefined
    this.values = output === "rows" ? undefined : []
    this.remaining = plan.statements
    this.closes = plan.closes
    this.phase = plan.closes > 0 ? "close" : plan.parses ? "parse" : "bind"
    const description = plan.description
    this.readField = description?.readField
    this.fieldCount = description?.resultFields.length ?? 0
    this.resultFields = description?.resultFields ?? emptyFields
    this.rowBuilder = description?.rowBuilder
  }

  isDone(): boolean {
    return this.done
  }

  /** Saves the statement's result, then waits for `ReadyForQuery` or the next `Parse`. */
  private endStatement(): void {
    this.results.push({
      command: this.command,
      rowCount: this.rowCount,
      oid: this.oid,
      rows: this.rows ?? emptyRows,
      fields: this.resultFields
    })
    if (--this.remaining === 0) {
      this.phase = "complete"
      return
    }
    this.rows = this.output === "rows" ? [] : undefined
    this.values = this.output === "rows" ? undefined : []
    this.fieldCount = 0
    this.resultFields = emptyFields
    this.rowBuilder = undefined
    this.command = ""
    this.rowCount = 0
    this.oid = null
    this.conn.session.parser.readField = undefined
    this.phase = "parse"
  }

  abort(onDrained: () => void): void {
    if (this.done) return onDrained()
    this.aborted = true
    this.drainDone = onDrained
    // Draining skips later `RowDescription`s, so don't decode their rows
    // with this statement's reader.
    this.conn.session.parser.readField = undefined
  }

  private complete(effect: Effect.Effect<QueryOutput, SqlError>): void {
    if (this.done) return
    this.done = true
    // Whether it parsed or not, this cycle no longer holds the name: success
    // has already marked it ready, failure leaves it to be parsed again.
    const prepared = this.plan.prepared
    if (prepared !== undefined) prepared.parsing = false
    this.finish(effect)
  }

  private failDesync(message: string): void {
    const error = connectionQueryError(new Error(message), `PgConnection: ${message}`)
    this.conn.fatal(error)
    this.onFatal(error)
  }

  onFatal(error: SqlError): void {
    if (this.done) return
    this.done = true
    const prepared = this.plan.prepared
    if (prepared !== undefined) prepared.parsing = false
    if (this.aborted) this.drainDone?.()
    else this.finish(Effect.fail(this.failure ?? error))
  }

  onDecodeFailure(error: SqlError): void {
    if (this.done || this.aborted || this.phase === "drain") return
    if (this.phase !== "rows") return this.failDesync(`Unexpected DataRow during ${this.phase}`)
    this.failure = error
    this.phase = "drain"
    // The rest of the result is discarded, so skip decoding it.
    this.conn.session.parser.readField = undefined
  }

  onMessage(message: PgProtocol.BackendMessage<unknown>): void {
    if (this.aborted) {
      if (message._tag === "ReadyForQuery") {
        this.done = true
        this.drainDone?.()
      }
      return
    }
    if (this.phase === "drain") {
      if (message._tag === "ReadyForQuery") return this.complete(Effect.fail(this.failure!))
      if (skippedWhileDraining(message) || (this.remaining > 1 && opensStatement(message))) return
      return this.failDesync(`Unexpected ${message._tag} after a row failed to decode`)
    }
    if (this.phase === "error") {
      if (message._tag === "ReadyForQuery") {
        // Retrying in an aborted transaction would mask the original error with 25P02.
        if (this.plan.stale && !this.plan.parses && message.status === "E") {
          this.conn.prepared?.evict(this.plan.prepared!)
          this.plan.stale = false
        }
        return this.complete(Effect.fail(this.failure!))
      }
      return this.failDesync(`Unexpected ${message._tag} after ErrorResponse`)
    }
    switch (message._tag) {
      case "CloseComplete":
        if (this.phase !== "close") return this.failDesync(`Unexpected CloseComplete during ${this.phase}`)
        if (--this.closes === 0) this.phase = this.plan.parses ? "parse" : "bind"
        return
      case "ParseComplete":
        if (this.phase !== "parse") return this.failDesync(`Unexpected ParseComplete during ${this.phase}`)
        this.phase = "bind"
        return
      case "BindComplete":
        if (this.phase !== "bind") return this.failDesync(`Unexpected BindComplete during ${this.phase}`)
        this.phase = this.plan.describes ? "describe" : "rows"
        return
      case "RowDescription": {
        if (this.phase !== "describe") return this.failDesync(`Unexpected RowDescription during ${this.phase}`)
        const description = describe(message.fields, this.conn.registry, this.output === "text")
        if (EffectResult.isFailure(description)) {
          return this.conn.fatal(queryError(description.failure, "PgConnection: Failed to decode row"))
        }
        this.fieldCount = message.fields.length
        this.resultFields = description.success.resultFields
        this.rowBuilder = description.success.rowBuilder
        // `pushEach` hands this description over before it reads the rows
        // behind it, including rows that arrived in the same chunk.
        this.conn.session.parser.readField = description.success.readField
        const prepared = this.plan.prepared
        if (prepared !== undefined) {
          prepared.description = description.success
          prepared.ready = true
        }
        this.phase = "rows"
        return
      }
      case "NoData": {
        if (this.phase !== "describe") return this.failDesync(`Unexpected NoData during ${this.phase}`)
        const prepared = this.plan.prepared
        if (prepared !== undefined) {
          prepared.description = undefined
          prepared.ready = true
        }
        this.phase = "rows"
        return
      }
      case "DataRow": {
        if (this.phase !== "rows" || this.rowBuilder === undefined) {
          return this.failDesync(`Unexpected DataRow during ${this.phase}`)
        }
        const rowValues = message.values
        if (rowValues.length !== this.fieldCount) {
          return this.failDesync(`DataRow has ${rowValues.length} values for ${this.fieldCount} fields`)
        }
        if (this.rows !== undefined) this.rows.push(this.rowBuilder(rowValues))
        else this.values!.push(rowValues)
        return
      }
      case "CommandComplete": {
        if (this.phase !== "rows") return this.failDesync(`Unexpected CommandComplete during ${this.phase}`)
        const parsed = parseCommandTag(message.commandTag)
        this.command = parsed.command
        this.rowCount = parsed.rowCount
        this.oid = parsed.oid
        return this.endStatement()
      }
      case "EmptyQueryResponse":
        if (this.phase !== "rows") return this.failDesync(`Unexpected EmptyQueryResponse during ${this.phase}`)
        return this.endStatement()
      case "ErrorResponse": {
        if (isStalePreparedStatement(message.fields.code)) this.plan.stale = true
        // A cycle that carried this statement's `Parse` but failed before its
        // columns arrived leaves an entry that can never become ready while
        // the backend may still hold the name: the `Parse` outlives the
        // failed cycle. Drop the entry and close the name, so the next
        // execution parses fresh under a new one.
        const prepared = this.plan.prepared
        if (this.plan.parses && prepared !== undefined && !prepared.ready) {
          this.conn.prepared?.evictFailed(prepared)
        }
        // Every phase drains the same way: the backend skips the rest of the
        // cycle and sends `ReadyForQuery` after the `Sync` that closes it, so
        // a statement it refused to parse leaves the session usable.
        this.failure = new SqlError({
          reason: classifyFields(message.fields, "PgConnection: Query failed", "query")
        })
        this.phase = "error"
        return
      }
      case "ReadyForQuery":
        if (this.phase !== "complete") return this.failDesync(`Unexpected ReadyForQuery during ${this.phase}`)
        return this.complete(Effect.succeed({ results: this.results, values: this.values ?? emptyValues }))
      case "CopyInResponse":
      case "CopyOutResponse":
      case "CopyBothResponse":
      case "CopyData":
      case "CopyDone":
        return this.failDesync(`Unexpected ${message._tag}; COPY is not supported`)
      default:
        return this.failDesync(`Unexpected ${message._tag} during ${this.phase}`)
    }
  }
}

const emptyRows: ReadonlyArray<Row> = []
const emptyValues: ReadonlyArray<ReadonlyArray<unknown>> = []

/** Drains an aborted statement, sending a cancel after a short grace period and failing if it stalls. */
const drainAborted = (
  conn: PgConnectionImpl,
  timeoutMessage: string,
  abort: (onDrained: () => void) => void
): Effect.Effect<void> => {
  const drained = Deferred.makeUnsafe<void>()
  const timeout = setTimeout(
    () => conn.fatal(connectionQueryError(new Error(timeoutMessage), `PgConnection: ${timeoutMessage}`)),
    abortDrainTimeoutMillis
  )
  abort(() => {
    clearTimeout(timeout)
    Deferred.doneUnsafe(drained, Effect.void)
  })
  const grace = Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), abortDrainGraceMillis)
    return Effect.sync(() => clearTimeout(timer))
  })
  const cancelAndDrain = Effect.andThen(conn.cancel, Deferred.await(drained))
  return Effect.andThen(
    Effect.raceFirst(Deferred.await(drained), grace),
    Effect.suspend(() => Deferred.isDoneUnsafe(drained) ? Effect.void : cancelAndDrain)
  )
}

/** One cycle on a connection that carries a single statement at a time. */
const runQuery = (
  conn: PgConnectionImpl,
  plan: Plan,
  output: Output
): Effect.Effect<QueryOutput, SqlError> =>
  Effect.callback<QueryOutput, SqlError>((resume) => {
    if (conn.deadWith !== undefined) {
      resume(Effect.fail(conn.deadWith))
      return
    }
    const machine = new QueryMachine(conn, plan, output, (effect) => {
      conn.consumer = undefined
      resume(effect)
    })
    conn.consumer = machine
    // A reused statement has no `RowDescription` coming, so its reader has to
    // be in place before the rows are.
    conn.session.parser.readField = machine.readField
    try {
      conn.session.socket.write(plan.frame)
    } catch (cause) {
      conn.fatal(connectionQueryError(cause, "PgConnection: Failed to write query"))
    }

    return Effect.suspend(() => {
      if (machine.isDone()) return Effect.void
      return drainAborted(conn, "Query cancellation timed out", (onDrained) =>
        machine.abort(() => {
          conn.consumer = undefined
          onDrained()
        }))
    })
  })

// Preserve leading U+FEFF as data rather than stripping it as a BOM.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const readText: PgProtocol.FieldReader<string | null> = (bytes, offset, size) =>
  size < 0 ? null : textDecoder.decode(bytes.subarray(offset, offset + size))

const makeTextReader = (
  fields: ReadonlyArray<PgProtocol.FieldDescription>
): EffectResult.Result<PgProtocol.FieldReader<string | null>, PgTypes.CodecError> => {
  for (let index = 0; index < fields.length; index++) {
    if (fields[index].format !== 0) {
      return EffectResult.fail(
        new PgTypes.CodecError({
          message: `Only the text format is supported, column ${index} has format ${fields[index].format}`
        })
      )
    }
  }
  return EffectResult.succeed(readText)
}

/** Turns one decoded row into an object keyed by column name. */
type RowBuilder = (rowValues: ReadonlyArray<unknown>) => Row

/** Everything a query needs from one `RowDescription`. */
interface Description {
  readonly readField: PgProtocol.FieldReader<unknown>
  readonly rowBuilder: RowBuilder
  readonly resultFields: ReadonlyArray<Field>
}

const emptyFields: ReadonlyArray<Field> = []

/** Derives the per-column readers and the row constructor for a description. */
const describe = (
  fields: ReadonlyArray<PgProtocol.FieldDescription>,
  registry: PgTypes.Registry | undefined,
  textResults = false
): EffectResult.Result<Description, PgTypes.CodecError> => {
  const reader = textResults ? makeTextReader(fields) : PgTypes.makeFieldReader(fields, registry)
  if (EffectResult.isFailure(reader)) return EffectResult.fail(reader.failure)
  const resultFields: Array<Field> = new Array(fields.length)
  for (let index = 0; index < fields.length; index++) {
    resultFields[index] = { name: fields[index].name, dataTypeId: fields[index].dataTypeOid }
  }
  return EffectResult.succeed({
    readField: reader.success,
    rowBuilder: makeRowBuilder(fields),
    resultFields
  })
}

/**
 * Builds the row constructor for one `RowDescription`.
 *
 * Assignment is an order of magnitude faster than `Object.defineProperty` and
 * stores the same own, enumerable, writable, configurable property - except
 * for `__proto__`, which assignment routes to the prototype setter instead. A
 * description carrying that column name falls back to the slow spelling.
 */
const makeRowBuilder = (fields: ReadonlyArray<PgProtocol.FieldDescription>): RowBuilder => {
  const names: Array<string> = new Array(fields.length)
  let hasProto = false
  for (let index = 0; index < fields.length; index++) {
    const name = fields[index].name
    names[index] = name
    if (name === "__proto__") hasProto = true
  }
  if (hasProto) {
    return (rowValues) => {
      const row: Record<string, unknown> = {}
      for (let index = 0; index < names.length; index++) {
        Object.defineProperty(row, names[index], {
          value: rowValues[index],
          enumerable: true,
          configurable: true,
          writable: true
        })
      }
      return row
    }
  }
  return (rowValues) => {
    const row: Record<string, unknown> = {}
    for (let index = 0; index < names.length; index++) {
      row[names[index]] = rowValues[index]
    }
    return row
  }
}

const streamRows = (
  conn: PgConnectionImpl,
  pin: Effect.Effect<PinnedPgConnection, never, Scope.Scope>,
  sql: string,
  params: ReadonlyArray<unknown>
): Stream.Stream<Row, SqlError> =>
  Stream.fromChannel(Channel.fromTransform(Effect.fnUntraced(function*(_, scope) {
    const pinned = yield* Scope.provide(pin, scope)
    yield* Scope.provide(conn.wire.takeScoped(1), scope)
    if (pinned.released) return yield* pinReleasedError()
    // Streams stay on the unnamed path: a stream pays its setup once over the
    // whole result, so naming the statement buys little and would need the
    // stale-plan retry to unwind rows already delivered.
    const plan = yield* Effect.try({
      try: () => conn.encodeQuery(sql, params, undefined),
      catch: (cause) => queryError(cause, "PgConnection: Failed to encode query")
    })
    const frame = plan.frame

    const socket = conn.session.socket
    const parser = conn.session.parser
    let phase: QueryPhase = "parse"
    let fieldCount = 0
    let rowBuilder: RowBuilder | undefined
    let buffer: Array<Row> = []
    let failure: SqlError | undefined
    let finished = false
    let done = false
    let aborted = false
    let paused = false
    let pending:
      | ((effect: Effect.Effect<Arr.NonEmptyReadonlyArray<Row>, SqlError | Cause.Done>) => void)
      | undefined
    let drainDone: (() => void) | undefined

    const setPaused = (value: boolean): void => {
      if (paused === value) return
      paused = value
      if (value) socket.pause()
      else socket.resume()
    }

    const deliver = (): void => {
      if (pending === undefined) return
      const resume = pending
      if (buffer.length > 0) {
        const chunk = buffer as Arr.NonEmptyArray<Row>
        buffer = []
        pending = undefined
        resume(Effect.succeed(chunk))
      } else if (finished) {
        pending = undefined
        resume(failure !== undefined ? Effect.fail(failure) : Cause.done())
      }
    }

    const onFatal = (error: SqlError): void => {
      if (done) return
      done = true
      finished = true
      if (failure === undefined) failure = error
      drainDone?.()
      deliver()
    }
    // `conn.fatal` notifies the registered consumer; the direct `onFatal` call
    // covers the case where the connection was already dead.
    const failFatal = (error: SqlError): void => {
      conn.fatal(error)
      onFatal(error)
    }
    const failDesync = (message: string): void =>
      failFatal(connectionQueryError(new Error(message), `PgConnection: ${message}`))

    const onMessage = (message: PgProtocol.BackendMessage<unknown>): void => {
      if (aborted) {
        if (message._tag === "ReadyForQuery") {
          done = true
          conn.consumer = undefined
          drainDone?.()
        }
        return
      }
      if (phase === "error" || phase === "drain") {
        if (message._tag === "ReadyForQuery") {
          finished = true
          done = true
          conn.consumer = undefined
          deliver()
          return
        }
        if (phase === "error") return failDesync(`Unexpected ${message._tag} after ErrorResponse`)
        if (skippedWhileDraining(message)) return
        return failDesync(`Unexpected ${message._tag} after a row failed to decode`)
      }
      switch (message._tag) {
        case "ParseComplete":
          if (phase !== "parse") return failDesync(`Unexpected ParseComplete during ${phase}`)
          phase = "bind"
          return
        case "BindComplete":
          if (phase !== "bind") return failDesync(`Unexpected BindComplete during ${phase}`)
          phase = "describe"
          return
        case "RowDescription": {
          if (phase !== "describe") return failDesync(`Unexpected RowDescription during ${phase}`)
          const description = describe(message.fields, conn.registry)
          if (EffectResult.isFailure(description)) {
            return failFatal(queryError(description.failure, "PgConnection: Failed to decode row"))
          }
          fieldCount = message.fields.length
          rowBuilder = description.success.rowBuilder
          parser.readField = description.success.readField
          phase = "rows"
          return
        }
        case "NoData":
          if (phase !== "describe") return failDesync(`Unexpected NoData during ${phase}`)
          phase = "rows"
          return
        case "DataRow": {
          if (phase !== "rows" || rowBuilder === undefined) {
            return failDesync(`Unexpected DataRow during ${phase}`)
          }
          const rowValues = message.values
          if (rowValues.length !== fieldCount) {
            return failDesync(`DataRow has ${rowValues.length} values for ${fieldCount} fields`)
          }
          buffer.push(rowBuilder(rowValues))
          return
        }
        case "CommandComplete":
          if (phase !== "rows") return failDesync(`Unexpected CommandComplete during ${phase}`)
          phase = "complete"
          return
        case "EmptyQueryResponse":
          if (phase !== "rows") return failDesync(`Unexpected EmptyQueryResponse during ${phase}`)
          phase = "complete"
          return
        case "ErrorResponse": {
          failure = new SqlError({
            reason: classifyFields(message.fields, "PgConnection: Query failed", "query")
          })
          phase = "error"
          return
        }
        case "ReadyForQuery":
          if (phase !== "complete") return failDesync(`Unexpected ReadyForQuery during ${phase}`)
          finished = true
          done = true
          conn.consumer = undefined
          deliver()
          return
        case "CopyInResponse":
        case "CopyOutResponse":
        case "CopyBothResponse":
        case "CopyData":
        case "CopyDone":
          return failDesync(`Unexpected ${message._tag}; COPY is not supported`)
        default:
          return failDesync(`Unexpected ${message._tag} during ${phase}`)
      }
    }

    const onDecodeFailure = (error: SqlError): void => {
      if (done || aborted || phase === "drain") return
      if (phase !== "rows") return failDesync(`Unexpected DataRow during ${phase}`)
      failure = error
      phase = "drain"
      parser.readField = undefined
    }

    const onBatchEnd = (): void => {
      if (done || aborted) return
      if (pending !== undefined) deliver()
      else if (buffer.length >= streamPauseThreshold) setPaused(true)
    }

    yield* Scope.addFinalizer(
      scope,
      Effect.suspend(() => {
        // A dead session has nothing left to drain.
        if (done || conn.deadWith !== undefined) return Effect.void
        aborted = true
        const drain = drainAborted(conn, "Stream cancellation timed out", (onDrained) => {
          drainDone = onDrained
        })
        setPaused(false)
        return drain
      })
    )

    // Checked as the consumer is registered: a session that dies any earlier
    // has no consumer to tell through `onFatal`.
    if (conn.deadWith !== undefined) return yield* conn.deadWith
    conn.consumer = { onMessage, onDecodeFailure, onBatchEnd, onFatal }
    parser.readField = undefined
    // @effect-diagnostics-next-line tryCatchInEffectGen:off
    try {
      socket.write(frame)
    } catch (cause) {
      failFatal(connectionQueryError(cause, "PgConnection: Failed to write query"))
    }

    // @effect-diagnostics-next-line returnEffectInGen:off
    return Effect.callback<Arr.NonEmptyReadonlyArray<Row>, SqlError | Cause.Done>((resume) => {
      pending = resume
      setPaused(false)
      deliver()
      if (pending === undefined) return
      return Effect.sync(() => {
        if (pending === resume) pending = undefined
      })
    })
  })))

const listenChannel = (
  conn: PgConnectionImpl,
  pin: Effect.Effect<PinnedPgConnection, never, Scope.Scope>,
  channel: string
): Effect.Effect<Queue.Dequeue<Notification, SqlError>, SqlError, Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const channelError = validateChannelName(channel, "listen")
      if (channelError !== undefined) return yield* Effect.fail(channelError)
      const parentScope = yield* Scope.Scope
      const scope = yield* Scope.fork(parentScope)
      return yield* restore(Effect.gen(function*() {
        const pinned = yield* Scope.provide(pin, scope)
        if (conn.deadWith !== undefined) return yield* conn.deadWith
        if (pinned.released) return yield* pinReleasedError()
        const queue = yield* Queue.unbounded<Notification, SqlError>()
        const identifier = escapeIdentifier(channel)
        let queues = conn.channels.get(channel)
        if (queues === undefined) {
          queues = new Set()
          conn.channels.set(channel, queues)
        }
        queues.add(queue)
        pinned.listeners++
        yield* Scope.addFinalizer(
          scope,
          Effect.suspend(() => {
            pinned.listeners--
            const current = conn.channels.get(channel)
            if (current === undefined) return Queue.shutdown(queue)
            current.delete(queue)
            if (current.size > 0) return Queue.shutdown(queue)
            conn.channels.delete(channel)
            return Effect.andThen(unlisten(conn, pinned, identifier), Queue.shutdown(queue))
          })
        )
        yield* pinned.query(`LISTEN ${identifier}`)
        return queue
      })).pipe(
        Effect.tapCause((cause) => Scope.close(scope, Exit.failCause(cause)))
      )
    })
  )

/**
 * Runs `UNLISTEN` and closes the session if PostgreSQL does not answer in time.
 * The timer starts once the wire is free, so a long statement on the same
 * pinned session does not count against it. Nothing is sent once the session
 * is dead or its pin released, as the session may already have a new owner.
 * A pin released while `UNLISTEN` holds the wire waits for it to finish, so
 * the count moves together with the permit: the fiber cannot yield between
 * taking the wire and counting, or between uncounting and returning it.
 */
const unlisten = (conn: PgConnectionImpl, pinned: PinnedPgConnection, identifier: string): Effect.Effect<void> =>
  Effect.uninterruptible(Effect.flatMap(
    withoutYield(Effect.flatMap(conn.wire.take(1), () =>
      Effect.sync(() => {
        pinned.unlistening++
      }))),
    () => {
      if (conn.deadWith !== undefined || pinned.released) return releaseUnlisten(conn, pinned)
      const timeout = setTimeout(
        () => conn.fatal(connectionQueryError(new Error("UNLISTEN timed out"), "PgConnection: UNLISTEN timed out")),
        unlistenTimeoutMillis
      )
      return Effect.ensuring(
        Effect.ignore(conn.cycleOwned(conn.queryCycle(`UNLISTEN ${identifier}`, emptyParams), "rows", conn.prepared)),
        Effect.andThen(Effect.sync(() => clearTimeout(timeout)), releaseUnlisten(conn, pinned))
      )
    }
  ))

const releaseUnlisten = (conn: PgConnectionImpl, pinned: PinnedPgConnection): Effect.Effect<void> =>
  withoutYield(Effect.suspend(() => {
    pinned.unlistening--
    return Effect.asVoid(conn.wire.release(1))
  }))

const withoutYield = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Scheduler.PreventSchedulerYield, true)

const sendCancelRequest = (config: ResolvedConfig, session: Session): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    let done = false
    let socket: Duplex
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      socket?.destroy()
      resume(Effect.void)
    }
    const frame = PgProtocol.encodeCancelRequest({ pid: session.processId, secret: session.secretKey })
    // After the frame is written the server processes the request and closes
    // the connection, which lands in the `close` handler.
    const send = (): void => {
      socket.write(frame)
    }
    const begin = (): void => {
      if (config.ssl === false) return send()
      socket.once("data", (chunk: Uint8Array) => {
        if (done) return
        // A TLS session's cancel secret must stay encrypted.
        if (chunk.length === 1 && chunk[0] === 0x4e && config.sslOptional && !session.encrypted) return send()
        if (chunk.length !== 1 || chunk[0] !== 0x53) return finish()
        const raw = socket
        raw.off("error", finish)
        raw.off("close", finish)
        socket = Tls.connect({
          host: config.host,
          servername: Net.isIP(config.host) === 0 ? config.host : undefined,
          ...(typeof config.ssl === "object" ? config.ssl : {}),
          socket: raw as Net.Socket
        })
        socket.on("error", finish)
        socket.on("close", finish)
        socket.once("secureConnect", send)
      })
      socket.write(PgProtocol.encodeSslRequest())
    }
    try {
      socket = config.stream !== undefined
        ? config.stream()
        : config.path !== undefined
        ? Net.connect({ path: config.path })
        : Net.connect({ host: config.host, port: config.port, noDelay: true })
    } catch {
      resume(Effect.void)
      return
    }
    timer = setTimeout(finish, cancelRequestTimeoutMillis)
    socket.on("error", finish)
    socket.on("close", finish)
    if (config.stream !== undefined) begin()
    else socket.once("connect", begin)
    return Effect.sync(finish)
  })

const connect = (
  config: ResolvedConfig,
  resolvedPassword: string | undefined,
  failure: ConnectFailure
): Effect.Effect<Session, SqlError> =>
  Effect.callback<Session, SqlError>((resume) => {
    let done = false
    let socket: Duplex
    let encrypted = false
    let parser: PgProtocol.Parser<unknown> | undefined
    let sslErrorParser: PgProtocol.Parser | undefined
    let scram: PgAuth.ScramState | undefined
    let processId = 0
    let secretKey = 0

    const fail = (reason: SqlErrorReason, type: ConnectFailureType, sqlState?: string): void => {
      if (done) return
      done = true
      failure.type = type
      failure.sqlState = sqlState
      socket?.destroy()
      resume(Effect.fail(new SqlError({ reason })))
    }
    const failConnect = (cause: unknown, message: string, type: ConnectFailureType = "other"): void =>
      fail(new ConnectionError({ cause, message, operation: "connect" }), type)
    const failAuth = (cause: unknown, message: string): void =>
      fail(new AuthenticationError({ cause, message, operation: "connect" }), "auth")
    const failErrorResponse = (fields: PgProtocol.ErrorFields, message: string): void => {
      const reason = classifyFields(fields, message, "connect")
      const code = fields.code
      fail(
        reason,
        reason._tag === "AuthenticationError" ? "auth" : "refused",
        code !== undefined && sqlStatePattern.test(code) ? code : undefined
      )
    }

    const onError = (cause: Error) => failConnect(cause, "PgConnection: Failed to connect", "refused")
    const onClose = () =>
      failConnect(
        new Error("Connection closed unexpectedly"),
        "PgConnection: Connection closed during startup",
        "refused"
      )

    const password = (): string | undefined => {
      if (resolvedPassword === undefined) {
        failAuth(
          new Error("The server requested password authentication"),
          "PgConnection: No password configured"
        )
        return undefined
      }
      return resolvedPassword
    }

    const handleMessage = (message: PgProtocol.BackendMessage<unknown>): void => {
      switch (message._tag) {
        case "AuthenticationOk":
        case "NoticeResponse":
        case "NegotiateProtocolVersion":
        case "ParameterStatus":
          return
        case "AuthenticationCleartextPassword": {
          const secret = password()
          if (secret === undefined) return
          socket.write(PgProtocol.encodePasswordMessage({ password: secret }))
          return
        }
        case "AuthenticationMD5Password": {
          const secret = password()
          if (secret === undefined) return
          const hashed = PgAuth.md5Password({ user: config.username, password: secret, salt: message.salt })
          if (EffectResult.isFailure(hashed)) {
            return failAuth(hashed.failure, "PgConnection: MD5 authentication failed")
          }
          socket.write(PgProtocol.encodePasswordMessage({ password: hashed.success }))
          return
        }
        case "AuthenticationSASL": {
          if (!message.mechanisms.includes(PgAuth.SCRAM_SHA_256)) {
            return failAuth(
              new Error(`Unsupported SASL mechanisms: ${message.mechanisms.join(", ")}`),
              `PgConnection: Only ${PgAuth.SCRAM_SHA_256} is supported`
            )
          }
          const secret = password()
          if (secret === undefined) return
          const init = PgAuth.scramInit({ password: secret, nonce: randomBytes(18).toString("base64") })
          if (EffectResult.isFailure(init)) {
            return failAuth(init.failure, "PgConnection: SCRAM authentication failed")
          }
          scram = init.success.state
          socket.write(PgProtocol.encodeSASLInitialResponse({
            mechanism: PgAuth.SCRAM_SHA_256,
            initialResponse: init.success.response
          }))
          return
        }
        case "AuthenticationSASLContinue": {
          if (scram === undefined || scram._tag !== "ScramFirst") {
            return failConnect(new Error("Unexpected AuthenticationSASLContinue"), "PgConnection: Protocol desync")
          }
          const next = PgAuth.scramContinue(scram, message.data)
          if (EffectResult.isFailure(next)) {
            return failAuth(next.failure, "PgConnection: SCRAM authentication failed")
          }
          scram = next.success.state
          socket.write(PgProtocol.encodeSASLResponse({ data: next.success.response }))
          return
        }
        case "AuthenticationSASLFinal": {
          if (scram === undefined || scram._tag !== "ScramFinal") {
            return failConnect(new Error("Unexpected AuthenticationSASLFinal"), "PgConnection: Protocol desync")
          }
          const verified = PgAuth.scramFinish(scram, message.data)
          if (EffectResult.isFailure(verified)) {
            return failAuth(verified.failure, "PgConnection: SCRAM server verification failed")
          }
          scram = undefined
          return
        }
        case "AuthenticationUnsupported":
          return failAuth(
            new Error(`Authentication method ${message.method} is not supported`),
            "PgConnection: Unsupported authentication method"
          )
        case "BackendKeyData":
          processId = message.pid
          secretKey = message.secret
          return
        case "ErrorResponse":
          return failErrorResponse(message.fields, "PgConnection: Failed to connect")
        case "ReadyForQuery":
          if (scram !== undefined) {
            return failAuth(
              new Error("The server completed authentication without proving its identity"),
              "PgConnection: SCRAM exchange did not complete"
            )
          }
          done = true
          socket.off("data", onData)
          socket.off("error", onError)
          socket.off("close", onClose)
          socket.on("error", ignoreError)
          resume(Effect.succeed({ socket, encrypted, parser: parser!, processId, secretKey }))
          return
        default:
          return failConnect(
            new Error(`Unexpected ${message._tag} message during startup`),
            "PgConnection: Protocol desync"
          )
      }
    }

    const onData = (chunk: Uint8Array): void => {
      let messages: ReadonlyArray<PgProtocol.BackendMessage<unknown>>
      try {
        messages = parser!.push(chunk)
      } catch (cause) {
        return failConnect(cause, "PgConnection: Failed to parse server response")
      }
      for (const message of messages) {
        if (done) return
        handleMessage(message)
      }
    }

    const startup = (): void => {
      parser = PgProtocol.makeParser<unknown>({ maxMessageSize: config.maxMessageSize })
      socket.on("data", onData)
      socket.write(PgProtocol.encodeStartupMessage(config.startupParameters))
    }

    const onSslResponse = (chunk: Uint8Array): void => {
      if (done) return
      if (sslErrorParser !== undefined || chunk[0] === 0x45) {
        sslErrorParser ??= PgProtocol.makeParser({ maxMessageSize: config.maxMessageSize })
        let messages: ReadonlyArray<PgProtocol.BackendMessage>
        try {
          messages = sslErrorParser.push(chunk)
        } catch (cause) {
          return failConnect(cause, "PgConnection: Failed to parse SSLRequest error response")
        }
        if (messages.length === 0) return
        socket.off("data", onSslResponse)
        const message = messages[0]
        if (messages.length !== 1 || message._tag !== "ErrorResponse") {
          return failConnect(
            new Error("Expected one ErrorResponse after SSLRequest"),
            "PgConnection: Invalid SSLRequest response"
          )
        }
        return failErrorResponse(message.fields, "PgConnection: Failed to negotiate TLS")
      }
      socket.off("data", onSslResponse)
      if (chunk.length !== 1) {
        return failConnect(
          new Error(`Received ${chunk.length} bytes in response to SSLRequest`),
          "PgConnection: Invalid SSLRequest response"
        )
      }
      const response = PgProtocol.decodeSslResponse(chunk[0])
      if (EffectResult.isFailure(response)) {
        return failConnect(response.failure, "PgConnection: Invalid SSLRequest response")
      }
      if (response.success === "N") {
        if (config.sslOptional) return startup()
        return failConnect(new Error("The server does not support TLS"), "PgConnection: Server refused TLS", "refused")
      }
      const raw = socket
      raw.off("error", onError)
      raw.off("close", onClose)
      socket = Tls.connect({
        host: config.host,
        servername: Net.isIP(config.host) === 0 ? config.host : undefined,
        ...(typeof config.ssl === "object" ? config.ssl : {}),
        socket: raw as Net.Socket
      })
      socket.on("error", onError)
      socket.on("close", onClose)
      socket.once("secureConnect", () => {
        encrypted = true
        startup()
      })
    }

    const begin = (): void => {
      if (config.ssl === false) return startup()
      socket.on("data", onSslResponse)
      socket.write(PgProtocol.encodeSslRequest())
    }

    try {
      socket = config.stream !== undefined
        ? config.stream()
        : config.path !== undefined
        ? Net.connect({ path: config.path })
        // A statement is one write and then a wait for its answer, so Nagle has
        // nothing to coalesce and only holds the write back.
        : Net.connect({
          host: config.host,
          port: config.port,
          noDelay: true,
          ...(config.keepAlive !== undefined && { keepAlive: true, keepAliveInitialDelay: config.keepAlive })
        })
    } catch (cause) {
      failConnect(cause, "PgConnection: Failed to connect", "refused")
      return
    }
    socket.on("error", onError)
    socket.on("close", onClose)
    if (config.stream !== undefined) {
      begin()
    } else {
      socket.once("connect", begin)
    }

    return Effect.sync(() => {
      if (done) return
      done = true
      socket.destroy()
    })
  })

const ignoreError = (_: Error) => {}

const classifyFields = (
  fields: PgProtocol.ErrorFields,
  message: string,
  operation: string
): SqlErrorReason => {
  const cause = Object.assign(new Error(fields.message ?? "Unknown PostgreSQL error"), fields)
  return classifySqlState(fields.code, fields.constraint, { cause, message, operation })
}
