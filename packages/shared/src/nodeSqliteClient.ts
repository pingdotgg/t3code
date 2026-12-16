import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type { Borrower, Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  /** Ignored for in-memory databases, which cannot share a second connection. */
  readonly readerWorker?: boolean | undefined;
  /** Runs the writer and WAL checkpoints off the event loop. Ignored for in-memory databases. */
  readonly writerWorker?: boolean | undefined;
}

// SqlClient masks transaction acquisition, so readOnly carries the caller's interruption policy.
const ReadOnly = Context.Reference<typeof Effect.interruptible | undefined>(
  "@t3tools/shared/nodeSqliteClient/ReadOnly",
  { defaultValue: () => undefined },
);

/** Wrap the whole transaction; existing write transactions retain the writer, and writes on the reader fail as readonly. */
export const readOnly = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    restore(Effect.provideService(effect, ReadOnly, restore)),
  );

interface Acquired {
  readonly connection: "writer" | "reader";
  readonly lockWaitMs: number;
}

interface ConnectionOwner {
  readonly fiberId: number;
  readonly name: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

const connectionOwner = (fiber: Fiber.Fiber<unknown, unknown>): ConnectionOwner => {
  const current = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (current?._tag !== "Span") return { fiberId: fiber.id, name: "untraced" };
  let span: Tracer.Span = current;
  while (span.name === "sqlite" || span.name === "sql.transaction") {
    const parent: Tracer.AnySpan | undefined = Option.getOrUndefined(span.parent);
    if (parent?._tag !== "Span") break;
    span = parent;
  }
  return { fiberId: fiber.id, name: span.name, traceId: span.traceId, spanId: span.spanId };
};

const annotateAcquired = (
  fiber: Fiber.Fiber<unknown, unknown>,
  acquired: Acquired | undefined,
  ownerAtWaitStart?: ConnectionOwner,
) => {
  const span = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (span?._tag !== "Span" || acquired === undefined) return;
  span.attribute("db.connection", acquired.connection);
  span.attribute("db.lock_wait_ms", acquired.lockWaitMs);
  if (ownerAtWaitStart !== undefined) {
    span.attribute("db.lock_owner_at_start.fiber_id", ownerAtWaitStart.fiberId);
    span.attribute("db.lock_owner_at_start.name", ownerAtWaitStart.name);
    if (ownerAtWaitStart.traceId !== undefined) {
      span.attribute("db.lock_owner_at_start.trace_id", ownerAtWaitStart.traceId);
    }
    if (ownerAtWaitStart.spanId !== undefined) {
      span.attribute("db.lock_owner_at_start.span_id", ownerAtWaitStart.spanId);
    }
  }
};

const TransactionAcquire = Context.Reference<
  | {
      acquired?: Acquired;
      ownerAtWaitStart: ConnectionOwner | undefined;
      restore: typeof Effect.interruptible | undefined;
    }
  | undefined
>("@t3tools/shared/nodeSqliteClient/TransactionAcquire", { defaultValue: () => undefined });

export class UnsupportedNodeSqliteVersionError extends Schema.TaggedError<UnsupportedNodeSqliteVersionError>()(
  "UnsupportedNodeSqliteVersionError",
  {
    nodeVersion: Schema.String,
    requirement: Schema.String,
  },
) {
  override get message(): string {
    return `Node.js ${this.nodeVersion} is missing required node:sqlite APIs. Upgrade to ${this.requirement}.`;
  }
}

export class UnsupportedNodeSqliteOperationError extends Schema.TaggedError<UnsupportedNodeSqliteOperationError>()(
  "UnsupportedNodeSqliteOperationError",
  {},
) {
  override get message(): string {
    return "Node SQLite does not support executeStream.";
  }
}

const checkNodeSqliteCompat = Effect.fn("checkNodeSqliteCompat")(function () {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      new UnsupportedNodeSqliteVersionError({
        nodeVersion: process.versions.node,
        requirement: "Node.js >=22.16, >=23.11, or >=24",
      }),
    );
  }
  return Effect.void;
});

// node:sqlite supplies errcode; classifySqliteError expects errno.
const classifyError = (cause: unknown, message: string, operation: string) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return classifySqliteError(cause, { message, operation });
};

// SQLite retains text/blob bindings until rebind or finalization; node:sqlite cannot clear them.
const LARGE_BINDING_SIZE = 64 * 1024;

const isBlob = (value: unknown): value is ArrayBufferView | ArrayBufferLike =>
  ArrayBuffer.isView(value) || NodeUtil.types.isAnyArrayBuffer(value);

const bindingSize = (value: unknown): number => {
  if (typeof value === "string") {
    return value.length;
  }
  return isBlob(value) ? value.byteLength : 0;
};

const hasLargeBinding = (params: ReadonlyArray<unknown>): boolean => {
  try {
    const length = params.length;
    if (length === 0) return false;
    let size = 0;
    for (let i = 0; i < length; i++) {
      const param = params[i];
      if (typeof param === "string") {
        size += param.length;
        if (size > LARGE_BINDING_SIZE) return true;
      } else if ((typeof param === "object" && param !== null) || typeof param === "function") {
        if (isBlob(param)) {
          size += param.byteLength;
          if (size > LARGE_BINDING_SIZE) return true;
        } else {
          // Named parameters may be callable objects; read data properties only to avoid invoking getters twice.
          for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
            if (!property.enumerable) continue;
            if (!("value" in property)) return true;
            size += bindingSize(property.value);
            if (size > LARGE_BINDING_SIZE) return true;
          }
        }
      }
    }
    return false;
  } catch {
    return true;
  }
};

// A reader refuses a database outside WAL mode with this code; retrying cannot change that.
const NOT_WAL = "ERR_SQLITE_NOT_WAL";

// incremental_vacuum yields one zero-column row per freed page. run() stops at the first.
// Only drain small batches: zero and overflowing counts can vacuum the entire free list.
const incrementalVacuum = /^\s*PRAGMA\s+incremental_vacuum\s*\(\s*[1-9]\d{0,3}\s*\)/i;

const PREPARE_CACHE_SIZE = 1000;
const CANCEL_POOL_SIZE = 64;
const FLAG_SAFE_INTEGERS = 1;
const FLAG_VALUES = 2;
const FLAG_RAW = 4;
const EMPTY_SAVEPOINTS: ReadonlyArray<string> = [];

// Inline worker source also runs in bundles and single-executable builds without module files.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const describe = (error) => ({
  message: String(error && error.message ? error.message : error),
  code: error && error.code,
  errcode: error && error.errcode,
  errstr: error && error.errstr,
});
const isReadOnly = workerData.readOnly;
const ack = workerData.ack;
const cancel = workerData.cancel;
const incrementalVacuumRe = ${incrementalVacuum};
let db;
try {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  const next = new DatabaseSync(workerData.filename, {
    readOnly: isReadOnly,
    allowExtension: workerData.allowExtension,
  });
  next.exec(
    "PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; " +
    (isReadOnly ? "PRAGMA cache_size = -8192;" : "PRAGMA cache_size = -16384;"),
  );
  // Reads the header, so a file that is not a database fails here rather than on first use.
  const mode = String(next.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  // Without WAL a reader's shared lock blocks the writer's commits, so refuse.
  if (workerData.requireWal && mode !== "wal") {
    throw Object.assign(new Error("database uses journal_mode " + mode + ", not wal"), { code: ${JSON.stringify(NOT_WAL)} });
  }
  db = next;
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  parentPort.postMessage({ type: "unavailable", ...describe(error) });
}
// Parent assigns fixed slot IDs in lockstep LRU order so hot queries avoid cloning SQL strings.
const stmtSql = new Array(workerData.prepareCacheSize);
const stmtEntry = new Array(workerData.prepareCacheSize);
const prepareEntry = (stmtId, sql) => {
  if (stmtId < 0) {
    const statement = db.prepare(sql);
    return {
      statement,
      hasRows: statement.columns().length > 0 || incrementalVacuumRe.test(sql),
      readBigInts: false,
      returnArrays: false,
    };
  }
  if (sql !== undefined) {
    stmtSql[stmtId] = sql;
    stmtEntry[stmtId] = undefined;
  }
  let entry = stmtEntry[stmtId];
  if (entry !== undefined) return entry;
  const source = stmtSql[stmtId];
  const statement = db.prepare(source);
  entry = {
    statement,
    hasRows: statement.columns().length > 0 || incrementalVacuumRe.test(source),
    readBigInts: false,
    returnArrays: false,
  };
  stmtEntry[stmtId] = entry;
  return entry;
};
const isCanceled = (cancelSlot, cancelBuf) =>
  isReadOnly &&
  (cancelSlot >= 0
    ? Atomics.load(cancel, cancelSlot) !== 0
    : cancelBuf !== undefined && Atomics.load(cancelBuf, 0) !== 0);
parentPort.on("message", (request) => {
  if (request.type === "close") {
    // Closing lets SQLite checkpoint and remove the WAL, which terminating would skip.
    try {
      if (db !== undefined) db.close();
    } catch {}
    parentPort.close();
    return;
  }
  const { id, flags, savepoints, batch, cancelSlot, cancelBuf } = request;
  const safeIntegers = (flags & ${FLAG_SAFE_INTEGERS}) !== 0;
  const values = (flags & ${FLAG_VALUES}) !== 0;
  const raw = (flags & ${FLAG_RAW}) !== 0;
  let activeStmtId = -1;
  let batchIndex = -1;
  let operation = "open";
  let iterator;
  let atomic = false;
  let pendingBatch = false;
  try {
    if (db === undefined) throw new Error("database connection is unavailable");
    operation = "execute";
    if (request.atomic) {
      db.exec("BEGIN IMMEDIATE");
      atomic = true;
    }
    for (let i = 0; i < savepoints.length; i++) db.exec(savepoints[i]);
    let rows = [];
    let bytes = 0;
    const isBatch = batch !== undefined;
    const queryCount = isBatch ? batch.length : 1;
    const counts = isBatch ? new Array(queryCount) : undefined;
    for (batchIndex = 0; batchIndex < queryCount; batchIndex++) {
      const query = isBatch ? batch[batchIndex] : request;
      const stmtId = query.stmtId;
      activeStmtId = stmtId;
      operation = "prepare";
      const entry = prepareEntry(stmtId, query.sql);
      const statement = entry.statement;
      const params = query.params;
      operation = "execute";
      if (!entry.hasRows) {
        // A discarded result is read as BigInt: see the same line in the in-process client.
        const wantBigInts = !raw || safeIntegers;
        if (entry.readBigInts !== wantBigInts) {
          statement.setReadBigInts(wantBigInts);
          entry.readBigInts = wantBigInts;
        }
        const result = params.length === 0 ? statement.run() : statement.run(...params);
        if (raw) rows = result;
        if (counts !== undefined) counts[batchIndex] = 0;
        continue;
      }
      // A sort or aggregate can scan the entire table before yielding its first row.
      if (isReadOnly && isCanceled(cancelSlot, cancelBuf)) {
        if (counts !== undefined) counts[batchIndex] = 0;
        break;
      }
      if (entry.readBigInts !== safeIntegers) {
        statement.setReadBigInts(safeIntegers);
        entry.readBigInts = safeIntegers;
      }
      // Node 23.11 returns objects and has no array mode. Atomic batches use objects.
      if (entry.returnArrays !== values && (values || statement.setReturnArrays)) {
        statement.setReturnArrays(values);
        entry.returnArrays = values;
      }
      let count = 0;
      iterator = params.length === 0 ? statement.iterate() : statement.iterate(...params);
      for (const row of iterator) {
        let rowBytes = 0;
        if (values) {
          for (let k = 0; k < row.length; k++) {
            const value = row[k];
            rowBytes += typeof value === "string" ? value.length * 2
              : typeof value === "object" && value !== null && ArrayBuffer.isView(value) ? value.byteLength : 8;
          }
        } else {
          for (const key in row) {
            const value = row[key];
            rowBytes += typeof value === "string" ? value.length * 2
              : typeof value === "object" && value !== null && ArrayBuffer.isView(value) ? value.byteLength : 8;
          }
        }
        if (rows.length > 0 && (rows.length >= 16384 || bytes + rowBytes > 8 * 1024 * 1024)) {
          // Build the next batch during receipt, but allow only one unacknowledged message.
          if (pendingBatch) Atomics.wait(ack, 0, 0);
          if (isReadOnly && isCanceled(cancelSlot, cancelBuf)) break;
          Atomics.store(ack, 0, 0);
          parentPort.postMessage({ id, rows, more: true });
          rows = [];
          bytes = 0;
          pendingBatch = true;
        }
        rows.push(row);
        count++;
        bytes += rowBytes;
      }
      iterator = undefined;
      if (counts !== undefined) counts[batchIndex] = count;
    }
    if (pendingBatch) Atomics.wait(ack, 0, 0);
    if (atomic) {
      db.exec("COMMIT");
      atomic = false;
    }
    if (counts !== undefined) parentPort.postMessage({ id, rows, counts });
    else parentPort.postMessage({ id, rows: isReadOnly && isCanceled(cancelSlot, cancelBuf) ? [] : rows });
  } catch (error) {
    // A step that throws leaves its statement active; an active write blocks every later COMMIT.
    try {
      iterator?.return();
    } catch {}
    if (pendingBatch) Atomics.wait(ack, 0, 0);
    if (atomic && db.isTransaction !== false) {
      // Never lend a connection with a failed rollback to another writer.
      try {
        db.exec("ROLLBACK");
      } catch (rollback) {
        // Older node:sqlite versions lack isTransaction, and SQLite can roll back on its own.
        if (!/no transaction is active/i.test(rollback.message)) {
          try { db.close(); } catch {}
          db = undefined;
          parentPort.close();
        }
      }
    }
    // A failed iterator can report its previous SQLite error when the statement is reused.
    if (activeStmtId >= 0) {
      stmtEntry[activeStmtId] = undefined;
    } else if (batch === undefined && request.stmtId >= 0 && request.sql !== undefined) {
      stmtSql[request.stmtId] = request.sql;
      stmtEntry[request.stmtId] = undefined;
    }
    if (batch !== undefined) {
      for (let j = batchIndex + 1; j < batch.length; j++) {
        const q = batch[j];
        if (q.stmtId >= 0 && q.sql !== undefined) {
          stmtSql[q.stmtId] = q.sql;
          stmtEntry[q.stmtId] = undefined;
        }
      }
    }
    parentPort.postMessage({ id, error: { operation, ...describe(error) } });
  }
});
`;

const workerClients = new WeakSet<Client.SqlClient>();
const AtomicWrite = Context.Reference<boolean>("@t3tools/shared/nodeSqliteClient/AtomicWrite", {
  defaultValue: () => false,
});
const ReservedConnection = Context.Reference<Connection | undefined>(
  "@t3tools/shared/nodeSqliteClient/ReservedConnection",
  { defaultValue: () => undefined },
);

const isNoTransactionError = (error: SqlError): boolean => {
  const cause = error.reason.cause;
  const message =
    typeof cause === "string"
      ? cause
      : Predicate.hasProperty(cause, "message") && typeof cause.message === "string"
        ? cause.message
        : "";
  return /no transaction is active/i.test(message);
};

export interface DeferredAtomicTransaction {
  readonly atomicBatch: Client.SqlClient["batch"];
  readonly openTransaction: Effect.Effect<void, SqlError>;
  readonly inTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly commitTransaction: Effect.Effect<void, SqlError>;
}

const RollbackDeferredTransaction = Symbol("DeferredAtomicTransaction.Rollback");

/**
 * Reserve the writer without opening a SQLite transaction upfront. Pure batches commit in one
 * atomic worker IPC; mixed batches promote the same reservation to an interactive transaction.
 */
export const withDeferredAtomicTransaction = Effect.fn(
  "SqliteClient.withDeferredAtomicTransaction",
)(function* <A, E, R>(
  sql: Client.SqlClient,
  use: (tx: DeferredAtomicTransaction) => Effect.Effect<A, E, R>,
) {
  if (
    !workerClients.has(sql) ||
    (yield* ReadOnly) ||
    Option.isSome(yield* Effect.serviceOption(sql.transactionService))
  ) {
    return yield* sql.withTransaction(
      Effect.suspend(() =>
        use({
          atomicBatch: (statements) => sql.withTransaction(sql.batch(statements)),
          openTransaction: Effect.void,
          inTransaction: (effect) => effect,
          commitTransaction: Effect.void,
        }),
      ),
    );
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* sql.reserve;
      let activeTx:
        | {
            readonly services: Context.Context<never>;
            readonly commitGate: Deferred.Deferred<boolean>;
            readonly fiber: Fiber.Fiber<void, SqlError>;
            settled: boolean;
          }
        | undefined;
      const closeTx = (commit: boolean) =>
        Effect.suspend((): Effect.Effect<void, SqlError> => {
          const current = activeTx;
          if (current === undefined || current.settled) return Effect.void;
          current.settled = true;
          return Deferred.succeed(current.commitGate, commit).pipe(
            Effect.andThen(
              commit ? Fiber.join(current.fiber) : Fiber.await(current.fiber).pipe(Effect.asVoid),
            ),
          );
        });
      yield* Effect.addFinalizer(() => closeTx(false).pipe(Effect.ignoreCause));
      const inTransaction = <A2, E2, R2>(
        effect: Effect.Effect<A2, E2, R2>,
      ): Effect.Effect<A2, E2, R2> =>
        Effect.suspend(() =>
          activeTx === undefined
            ? effect
            : Effect.updateContext(effect, (current) =>
                Option.isSome(Context.getOption(current, sql.transactionService))
                  ? current
                  : Context.merge(current, activeTx!.services),
              ),
        );
      const tx: DeferredAtomicTransaction = {
        atomicBatch: (statements) =>
          Effect.suspend(() =>
            activeTx !== undefined
              ? inTransaction(sql.withTransaction(sql.batch(statements)))
              : sql
                  .batch(statements)
                  .pipe(
                    Effect.provideService(sql.transactionService, [connection, 0]),
                    Effect.provideService(AtomicWrite, true),
                  ),
          ),
        // Promote through a real sql.withTransaction so nested savepoints inherit Effect's
        // private TransactionSemaphore, afterCommit buffer, and deferred Reactivity.
        openTransaction: Effect.uninterruptible(
          Effect.suspend(() => {
            if (activeTx !== undefined) return Effect.void;
            return Effect.gen(function* () {
              const before = yield* Effect.context<never>();
              const opened = yield* Deferred.make<Context.Context<never>, SqlError>();
              const commitGate = yield* Deferred.make<boolean>();
              const fiber = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const after = yield* Effect.context<never>();
                    const delta = new Map<string, unknown>();
                    for (const [key, value] of after.mapUnsafe) {
                      if (
                        key !== Tracer.ParentSpan.key &&
                        key !== TransactionAcquire.key &&
                        before.mapUnsafe.get(key) !== value
                      ) {
                        delta.set(key, value);
                      }
                    }
                    yield* Deferred.succeed(opened, Context.makeUnsafe(delta));
                    const shouldCommit = yield* Effect.interruptible(Deferred.await(commitGate));
                    if (!shouldCommit) return yield* Effect.fail(RollbackDeferredTransaction);
                  }),
                )
                .pipe(
                  Effect.provideService(ReservedConnection, connection),
                  Effect.catchIf(
                    (error): error is typeof RollbackDeferredTransaction =>
                      error === RollbackDeferredTransaction,
                    () => Effect.void,
                  ),
                  Effect.onError((cause) => Deferred.failCause(opened, cause).pipe(Effect.asVoid)),
                  Effect.forkDetach({ startImmediately: true, uninterruptible: false }),
                );
              const services = yield* Deferred.await(opened).pipe(
                Effect.onError(() => Fiber.await(fiber).pipe(Effect.asVoid)),
              );
              activeTx = { services, commitGate, fiber, settled: false };
            });
          }),
        ),
        inTransaction,
        commitTransaction: Effect.uninterruptible(closeTx(true)),
      };
      return yield* use(tx).pipe(Effect.provideService(ReservedConnection, connection));
    }),
  );
});

/** Hold one writer reservation across a failed batch and any ordered retries. */
export const withAtomicBatches = Effect.fn("SqliteClient.withAtomicBatches")(function* <A, E, R>(
  sql: Client.SqlClient,
  use: (batch: Client.SqlClient["batch"]) => Effect.Effect<A, E, R>,
) {
  if (
    !workerClients.has(sql) ||
    (yield* ReadOnly) ||
    Option.isSome(yield* Effect.serviceOption(sql.transactionService))
  ) {
    return yield* sql.withTransaction(
      Effect.suspend(() => use((statements) => sql.withTransaction(sql.batch(statements)))),
    );
  }
  // The worker owns BEGIN/COMMIT. Bind only the submitted batches to the
  // reservation so the caller cannot run other SQL outside their transactions.
  return yield* Effect.scoped(
    Effect.flatMap(sql.reserve, (connection) =>
      use((statements) =>
        sql
          .batch(statements)
          .pipe(
            Effect.provideService(sql.transactionService, [connection, 0]),
            Effect.provideService(AtomicWrite, true),
          ),
      ),
    ),
  );
});

interface WorkerStatement {
  readonly stmtId: number;
  readonly sql?: string;
  readonly params: ReadonlyArray<unknown>;
}

interface WorkerBatchInput {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
}

interface WorkerFailure {
  readonly message: string;
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
}

type WorkerStartup =
  | { readonly type: "ready" }
  | ({ readonly type: "unavailable" } & WorkerFailure);

type WorkerReply =
  | {
      readonly id: number;
      readonly rows: ReadonlyArray<any>;
      readonly more?: boolean;
      readonly counts?: ReadonlyArray<number>;
    }
  | {
      readonly id: number;
      readonly error: WorkerFailure & { readonly operation: "open" | "prepare" | "execute" };
    };

const workerFailureMessages = {
  open: "Failed to open database",
  prepare: "Failed to prepare statement",
  execute: "Failed to execute statement",
} as const;

const failed = (cause: unknown, message: string, operation: string) =>
  new SqlError({ reason: classifyError(cause, message, operation) });

const failedWith = (
  { message, code, errcode, errstr }: WorkerFailure,
  operation: keyof typeof workerFailureMessages,
) =>
  failed(
    Object.assign(new Error(message), { code, errcode, errstr }),
    workerFailureMessages[operation],
    operation,
  );

// Read-transaction cleanup succeeds after worker exit because it can no longer change anything.
const endsTransactionSql = (sql: string, readOnly: boolean): boolean => {
  const c = sql.charCodeAt(0);
  if (c > 32 && c < 128 && c !== 82 && c !== 114 && c !== 67 && c !== 99) return false;
  return readOnly ? /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql) : /^\s*ROLLBACK\b/i.test(sql);
};

// WAL readers run concurrently; one worker serialized every read behind the slowest transaction.
const READER_POOL_SIZE = 4;
const READER_STARTUP_TIMEOUT = Duration.seconds(10);
const READER_RETRY_DELAY = Duration.seconds(1);
const READER_RETRY_MAX_DELAY = Duration.minutes(1);

// Bind transactions to one worker; fail after its exit instead of resuming outside the transaction on a replacement.
const makeWorkerConnection = Effect.fnUntraced(function* (options: {
  readonly filename: string;
  readonly role: "reader" | "writer";
  readonly readOnly: boolean;
  readonly onReply?: () => void;
}) {
  const label = options.role === "reader" ? "Database reader" : "Database writer";
  const readOnly = options.readOnly;
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: Connection;
        readonly started: Promise<WorkerStartup>;
        ready: boolean;
      }
    | undefined;
  let nextRequestId = 0;
  // Materialize nested savepoints with the next statement; empty jobs need no worker round trip.
  const pendingSavepoints: string[] = [];
  // A replacement writer would lose the pragmas callers set on it, such as foreign_keys.
  let writerStopped: string | undefined;

  const start = () => {
    const ack = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const cancel = readOnly
      ? new Int32Array(new SharedArrayBuffer(CANCEL_POOL_SIZE * Int32Array.BYTES_PER_ELEMENT))
      : undefined;
    const freeCancelSlots: number[] = [];
    let nextCancelSlot = 0;

    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly,
        requireWal: options.role === "reader",
        allowExtension: false,
        prepareCacheSize: PREPARE_CACHE_SIZE,
        ack,
        cancel,
      },
    });
    const slotBySql = new Map<string, number>();
    const freeSlots: number[] = [];
    let nextSlot = 0;
    let lastSql: string | undefined;
    let lastSlot = -1;
    let posting = false;

    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let stoppedMessage: string | undefined;
    interface PendingRequest {
      readonly endsTransaction: boolean;
      readonly cancelSlot: number;
      readonly cancelBuf: Int32Array | undefined;
      settled: boolean;
      canceled: boolean;
      rows: Array<unknown> | undefined;
      readonly resume: (effect: Effect.Effect<ReadonlyArray<any>, SqlError>) => void;
    }
    const pending = new Map<number, PendingRequest>();

    const finishPending = (entry: PendingRequest, reply: WorkerReply) => {
      entry.settled = true;
      if (entry.cancelSlot >= 0) {
        if (entry.canceled) Atomics.store(cancel!, entry.cancelSlot, 0);
        freeCancelSlots.push(entry.cancelSlot);
      }
      if ("error" in reply) {
        entry.resume(Effect.fail(failedWith(reply.error, reply.error.operation)));
        return;
      }
      let rows: ReadonlyArray<any>;
      if (entry.rows === undefined) {
        rows = reply.rows;
      } else {
        for (let i = 0; i < reply.rows.length; i++) entry.rows.push(reply.rows[i]);
        rows = entry.rows;
      }
      if (reply.counts === undefined) {
        entry.resume(Effect.succeed(rows));
        return;
      }
      const counts = reply.counts;
      const grouped = new Array<ReadonlyArray<unknown>>(counts.length);
      let offset = 0;
      for (let i = 0; i < counts.length; i++) {
        const count = counts[i]!;
        grouped[i] = count === 0 ? [] : rows.slice(offset, offset + count);
        offset += count;
      }
      entry.resume(Effect.succeed(grouped));
    };

    const stop = (message: string) => {
      stoppedMessage = message;
      if (options.role === "writer") writerStopped = message;
      announce({ type: "unavailable", message });
      if (current?.worker === worker) {
        current.ready = false;
        current = undefined;
      }
      for (const [id, entry] of pending) {
        finishPending(
          entry,
          entry.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
    };
    worker.on("message", (reply: WorkerReply | WorkerStartup) => {
      if ("type" in reply) {
        if (reply.type === "ready" && stoppedMessage === undefined && current?.worker === worker) {
          current.ready = true;
        }
        announce(reply);
        if (pending.size === 0) worker.unref();
        return;
      }
      const entry = pending.get(reply.id);
      if (entry === undefined) return;
      if ("rows" in reply && reply.more) {
        if (entry.rows === undefined) {
          entry.rows = reply.rows.slice();
        } else {
          for (let i = 0; i < reply.rows.length; i++) entry.rows.push(reply.rows[i]);
        }
        Atomics.store(ack, 0, 1);
        Atomics.notify(ack, 0);
        return;
      }
      pending.delete(reply.id);
      if (pending.size === 0) worker.unref();
      options.onReply?.();
      finishPending(entry, reply);
    });
    worker.on("error", (cause) => stop(`${label} failed: ${cause.message}`));
    worker.on("exit", (code) => stop(`${label} exited with code ${code}`));

    const requestSingle = (
      sql: string,
      params: ReadonlyArray<unknown>,
      allowCache: boolean,
      values: boolean,
      raw: boolean,
    ) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        // A COMMIT that never reached a writer must fail; only its ROLLBACK is moot.
        const endsTransaction = endsTransactionSql(sql, readOnly);
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const reply = Effect.callback<ReadonlyArray<any>, SqlError>((resume) => {
          const id = nextRequestId++;
          let cancelSlot = -1;
          let cancelBuf: Int32Array | undefined;
          if (cancel !== undefined) {
            if (freeCancelSlots.length > 0) {
              cancelSlot = freeCancelSlots.pop()!;
            } else if (nextCancelSlot < CANCEL_POOL_SIZE) {
              cancelSlot = nextCancelSlot++;
            } else {
              cancelBuf = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
            }
          }
          const entry: PendingRequest = {
            endsTransaction,
            cancelSlot,
            cancelBuf,
            settled: false,
            canceled: false,
            rows: undefined,
            resume,
          };
          pending.set(id, entry);
          if (pending.size === 1) worker.ref();
          const reentrant = posting;
          let stmtId = -1;
          let sendSql: string | undefined;
          let commitSql: string | undefined;
          let commitEvicted: string | undefined;
          let commitAlloc: 0 | 1 | 2 = 0;
          if (!reentrant && allowCache && !hasLargeBinding(params)) {
            if (sql === lastSql) {
              stmtId = lastSlot;
            } else {
              const existing = slotBySql.get(sql);
              if (existing !== undefined) {
                slotBySql.delete(sql);
                slotBySql.set(sql, existing);
                lastSql = sql;
                lastSlot = existing;
                stmtId = existing;
              } else {
                if (freeSlots.length > 0) {
                  stmtId = freeSlots[freeSlots.length - 1]!;
                  commitAlloc = 1;
                } else if (nextSlot < PREPARE_CACHE_SIZE) {
                  stmtId = nextSlot;
                  commitAlloc = 2;
                } else {
                  const oldest = slotBySql.entries().next().value!;
                  commitEvicted = oldest[0];
                  stmtId = oldest[1];
                }
                sendSql = sql;
                commitSql = sql;
              }
            }
          } else {
            sendSql = sql;
          }
          const flags =
            (safeIntegers ? FLAG_SAFE_INTEGERS : 0) |
            (values ? FLAG_VALUES : 0) |
            (raw ? FLAG_RAW : 0);
          const savepoints =
            pendingSavepoints.length === 0 ? EMPTY_SAVEPOINTS : pendingSavepoints.slice();
          const message =
            sendSql === undefined
              ? cancelBuf === undefined
                ? { id, stmtId, params, flags, savepoints, cancelSlot }
                : { id, stmtId, params, flags, savepoints, cancelSlot, cancelBuf }
              : cancelBuf === undefined
                ? { id, stmtId, sql: sendSql, params, flags, savepoints, cancelSlot }
                : { id, stmtId, sql: sendSql, params, flags, savepoints, cancelSlot, cancelBuf };
          if (!reentrant) posting = true;
          try {
            worker.postMessage(message, undefined);
          } catch (error) {
            pending.delete(id);
            entry.settled = true;
            if (cancelSlot >= 0) freeCancelSlots.push(cancelSlot);
            if (pending.size === 0) worker.unref();
            throw error;
          } finally {
            if (!reentrant) posting = false;
          }
          if (commitSql !== undefined) {
            if (commitAlloc === 1) {
              freeSlots.pop();
            } else if (commitAlloc === 2) {
              nextSlot++;
            } else if (commitEvicted !== undefined) {
              slotBySql.delete(commitEvicted);
            }
            slotBySql.set(commitSql, stmtId);
            lastSql = commitSql;
            lastSlot = stmtId;
          }
          // An unsent savepoint must stay queued, or its rollback would target an older sibling's.
          pendingSavepoints.length = 0;
          if (options.role === "writer") return;
          return Effect.sync(() => {
            if (!entry.settled) {
              entry.canceled = true;
              if (entry.cancelSlot >= 0) Atomics.store(cancel!, entry.cancelSlot, 1);
              else if (entry.cancelBuf !== undefined) Atomics.store(entry.cancelBuf, 0, 1);
            }
          });
        });
        // A posted write runs to the end, as it did on the event loop; the caller and its lock
        // must not move on while the worker is still applying it. Reads stay cancellable.
        return options.role === "writer" ? Effect.uninterruptible(reply) : reply;
      });

    const requestBatch = (statements: ReadonlyArray<WorkerBatchInput>, atomic: boolean) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        if (stoppedMessage !== undefined) {
          return Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const reply = Effect.callback<ReadonlyArray<any>, SqlError>((resume) => {
          const id = nextRequestId++;
          const entry: PendingRequest = {
            endsTransaction: false,
            cancelSlot: -1,
            cancelBuf: undefined,
            settled: false,
            canceled: false,
            rows: undefined,
            resume,
          };
          pending.set(id, entry);
          if (pending.size === 1) worker.ref();
          const reentrant = posting;
          const batch = new Array<WorkerStatement>(statements.length);
          let undo:
            | Array<{
                readonly sql: string;
                readonly slot: number;
                readonly evicted: string | undefined;
              }>
            | undefined;
          for (let i = 0; i < statements.length; i++) {
            const item = statements[i]!;
            if (reentrant || !item.cached) {
              batch[i] = { stmtId: -1, sql: item.sql, params: item.params };
              continue;
            }
            if (item.sql === lastSql) {
              batch[i] = { stmtId: lastSlot, params: item.params };
              continue;
            }
            const existing = slotBySql.get(item.sql);
            if (existing !== undefined) {
              slotBySql.delete(item.sql);
              slotBySql.set(item.sql, existing);
              lastSql = item.sql;
              lastSlot = existing;
              batch[i] = { stmtId: existing, params: item.params };
              continue;
            }
            let stmtId: number;
            let evicted: string | undefined;
            if (freeSlots.length > 0) {
              stmtId = freeSlots.pop()!;
            } else if (nextSlot < PREPARE_CACHE_SIZE) {
              stmtId = nextSlot++;
            } else {
              const oldest = slotBySql.entries().next().value!;
              evicted = oldest[0];
              stmtId = oldest[1];
              slotBySql.delete(evicted);
            }
            slotBySql.set(item.sql, stmtId);
            lastSql = item.sql;
            lastSlot = stmtId;
            (undo ??= []).push({ sql: item.sql, slot: stmtId, evicted });
            batch[i] = { stmtId, sql: item.sql, params: item.params };
          }
          const flags = safeIntegers ? FLAG_SAFE_INTEGERS : 0;
          const savepoints =
            pendingSavepoints.length === 0 ? EMPTY_SAVEPOINTS : pendingSavepoints.slice();
          if (!reentrant) posting = true;
          try {
            worker.postMessage({ id, batch, atomic, flags, savepoints, cancelSlot: -1 }, undefined);
          } catch (error) {
            pending.delete(id);
            entry.settled = true;
            if (undo !== undefined) {
              for (let i = undo.length - 1; i >= 0; i--) {
                const change = undo[i]!;
                slotBySql.delete(change.sql);
                if (change.evicted !== undefined) {
                  slotBySql.set(change.evicted, change.slot);
                } else {
                  freeSlots.push(change.slot);
                }
              }
              lastSql = undefined;
              lastSlot = -1;
            }
            if (pending.size === 0) worker.unref();
            throw error;
          } finally {
            if (!reentrant) posting = false;
          }
          // An unsent savepoint must stay queued, or its rollback would target an older sibling's.
          pendingSavepoints.length = 0;
        });
        return Effect.uninterruptible(reply);
      });

    const connection = identity<Connection>({
      execute(sql, params, rowTransform) {
        const effect = requestSingle(sql, params, true, false, false);
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      ...(options.role === "writer" && {
        // SqlClient.batch already owns a span for the group.
        executeBatch: Effect.fnUntraced(function* (statements) {
          if (yield* AtomicWrite) {
            const batch = statements.map(([sql, params]) => ({
              sql,
              params,
              cached: !hasLargeBinding(params),
            }));
            return yield* requestBatch(batch, true);
          }
          let batch: WorkerBatchInput[] = [];
          const groups = [batch];
          let hasLarge = false;
          for (const [sql, params] of statements) {
            const large = hasLargeBinding(params);
            // Avoid cloning multiple large snapshots in one synchronous postMessage.
            if (large && hasLarge) {
              batch = [];
              groups.push(batch);
            }
            batch.push({ sql, params, cached: !large });
            hasLarge ||= large;
          }
          if (groups.length === 1) return yield* requestBatch(batch, false);
          const results = yield* Effect.forEach(groups, (group) => requestBatch(group, false));
          return results.flat();
        }),
      }),
      executeRaw(sql, params) {
        return requestSingle(sql, params, true, false, true);
      },
      executeValues(sql, params) {
        return requestSingle(sql, params, true, true, false);
      },
      executeValuesUnprepared(sql, params) {
        return requestSingle(sql, params ?? [], false, true, false);
      },
      executeUnprepared(sql, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const statement = readOnly && /^\s*BEGIN\b/i.test(sql) ? "BEGIN" : sql;
        const effect = Effect.suspend(() => {
          if (
            !readOnly &&
            statement.startsWith("SAVEPOINT effect_sql_") &&
            /^SAVEPOINT effect_sql_\d+$/.test(statement)
          ) {
            pendingSavepoints.push(statement);
            return Effect.succeed([]);
          }
          if (statement.startsWith("ROLLBACK TO SAVEPOINT ")) {
            const rollback = /^ROLLBACK TO SAVEPOINT (effect_sql_\d+)$/.exec(statement);
            if (rollback !== null) {
              const pendingIndex = pendingSavepoints.lastIndexOf(`SAVEPOINT ${rollback[1]}`);
              if (pendingIndex !== -1) {
                pendingSavepoints.splice(pendingIndex);
                return Effect.succeed([]);
              }
            }
          }
          if (statement === "COMMIT" || statement === "ROLLBACK") pendingSavepoints.length = 0;
          return requestSingle(statement, params ?? [], false, false, false);
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    current = { worker, connection, started, ready: false };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const open = current;
      if (open === undefined) return;
      if (options.role === "writer") {
        await new Promise<void>((resolve) => {
          open.worker.once("exit", () => resolve());
          open.worker.ref();
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          open.worker.postMessage({ type: "close" });
        });
      }
      await open.worker.terminate();
    }),
  );

  const retire = (worker: NodeWorkerThreads.Worker) => {
    if (current?.worker === worker) {
      current.ready = false;
      current = undefined;
    }
    void worker.terminate();
  };

  return Effect.suspend((): Effect.Effect<Connection, SqlError> => {
    if (current === undefined && writerStopped !== undefined) {
      return Effect.fail(failedWith({ message: writerStopped }, "execute"));
    }
    let entry: NonNullable<typeof current>;
    try {
      entry = current ?? start();
    } catch (cause) {
      return Effect.fail(failed(cause, workerFailureMessages.open, "open"));
    }
    // Avoid Promise/timeout fiber setup on every query once the worker has signaled ready.
    if (entry.ready) return Effect.succeed(entry.connection);
    const started = Effect.promise(() => entry.started);
    return Effect.flatMap(
      Effect.withFiber((fiber) => {
        const restore = Context.get(fiber.context, ReadOnly) ?? identity;
        // Readers fall back to the writer; the writer has no fallback, so a slow disk only delays it.
        return restore(
          options.role === "reader"
            ? Effect.timeoutOption(started, READER_STARTUP_TIMEOUT)
            : Effect.asSome(started),
        );
      }),
      (startup): Effect.Effect<Connection, SqlError> => {
        const outcome = Option.getOrUndefined(startup);
        if (outcome?.type === "ready") {
          // A late ready event must not hand out a worker retired by another acquire timeout.
          return current === entry
            ? Effect.succeed(entry.connection)
            : Effect.fail(failedWith({ message: `${label} stopped while starting` }, "open"));
        }
        retire(entry.worker);
        return Effect.fail(
          failedWith(
            outcome ?? {
              message: `${label} did not open the database within ${Duration.toMillis(READER_STARTUP_TIMEOUT)} ms`,
            },
            "open",
          ),
        );
      },
    );
  });
});

const startFailure = (error: SqlError) => {
  const cause = error.reason.cause;
  return {
    reason: cause instanceof Error ? cause.message : error.message,
    permanent: Predicate.hasProperty(cause, "code") && cause.code === NOT_WAL,
  };
};

// A reader that cannot start turns off the whole pool, so routing never picks a dead slot, until
// one background retry starts it again.
const makeReader = Effect.fnUntraced(function* (filename: string, pool: { unavailable: boolean }) {
  const acquire = yield* makeWorkerConnection({ filename, role: "reader", readOnly: true });
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();

  const recover = (delay: Duration.Duration): Effect.Effect<void> =>
    Effect.sleep(delay).pipe(
      Effect.andThen(acquire),
      Effect.matchEffect({
        onSuccess: () =>
          Effect.suspend(() => {
            pool.unavailable = false;
            return Effect.logInfo(
              "SQLite reader worker available again; reads use the reader workers",
            );
          }),
        onFailure: (error) => {
          const { reason, permanent } = startFailure(error);
          return permanent
            ? Effect.logInfo(
                "SQLite reader worker retries stopped permanently; reads use the writer",
                { reason },
              )
            : recover(Duration.min(Duration.times(delay, 2), READER_RETRY_MAX_DELAY));
        },
      }),
    );

  return Effect.suspend((): Effect.Effect<Connection | undefined> =>
    pool.unavailable
      ? Effect.undefined
      : acquire.pipe(
          Effect.map((connection) => (pool.unavailable ? undefined : connection)),
          Effect.catch((error) => {
            if (pool.unavailable) return Effect.undefined;
            pool.unavailable = true;
            const { reason, permanent } = startFailure(error);
            // Pool state belongs to the client: never log or retry with the failed read's services.
            return Effect.logWarning("SQLite reader worker unavailable; reads use the writer", {
              reason,
            }).pipe(
              Effect.andThen(
                permanent ? Effect.void : Effect.forkIn(recover(READER_RETRY_DELAY), scope),
              ),
              Effect.updateContext((_: Context.Context<never>) => context),
              Effect.as(undefined),
            );
          }),
        ),
  );
});

// A checkpoint copies WAL pages into the database and syncs it. On the writer's thread every
// write would wait for that sync, so a second connection checkpoints beside the writes.
const CHECKPOINT_FRAMES = 1000;
const CHECKPOINT_IDLE_MS = 100;
const CHECKPOINT_NOTIFY_MS = 50;
// If checkpoints fall behind constant writes, the writer checkpoints itself, delaying writes only.
const WRITER_BACKSTOP_FRAMES = 10_000;

const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
let frames;
let passive;
let idle;
const check = (force) => {
  if (db === undefined) {
    db = new DatabaseSync(workerData.filename);
    db.exec("PRAGMA busy_timeout = 5000;");
    // macOS requires F_FULLFSYNC to flush the drive cache.
    db.exec("PRAGMA checkpoint_fullfsync = ON;");
    frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
    passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  }
  const before = frames.get();
  let state = before;
  if (state.log - state.checkpointed >= workerData.frames || (force && state.log > state.checkpointed)) {
    passive.get();
    state = frames.get();
  }
  // The WAL restarts only once every frame is checkpointed, so catch up when writes pause.
  // A reader pinning the WAL stops progress; the next write retries instead of a timer loop.
  const progressed = !force || state.checkpointed > before.checkpointed;
  if (state.log > state.checkpointed && progressed) {
    idle = setTimeout(() => run(true), workerData.idleMs);
  }
  parentPort.postMessage({ type: "checked", log: state.log, checkpointed: state.checkpointed });
};
const run = (force) => {
  clearTimeout(idle);
  try {
    check(force);
  } catch (error) {
    parentPort.postMessage({ type: "failed", message: String(error && error.message ? error.message : error) });
  }
};
parentPort.on("message", () => run(false));
`;

const sqliteVersion = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    return String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
  } finally {
    db.close();
  }
};

// Returns the writer's per-statement notification, or undefined when the writer checkpoints alone.
const startCheckpointWorker = Effect.fnUntraced(function* (filename: string) {
  const warn = (reason: string) =>
    Effect.logWarning("SQLite checkpoint worker unavailable; the writer checkpoints its own WAL", {
      reason,
    });
  const version = sqliteVersion();
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // Older SQLite treats NOOP as PASSIVE, so counting frames would checkpoint on every write.
  if (major < 3 || (major === 3 && minor < 51)) {
    yield* warn(`SQLite ${version} has no NOOP checkpoint`);
    return undefined;
  }
  const started = Result.try(
    () =>
      new NodeWorkerThreads.Worker(checkpointWorkerSource, {
        eval: true,
        workerData: { filename, frames: CHECKPOINT_FRAMES, idleMs: CHECKPOINT_IDLE_MS },
      }),
  );
  if (Result.isFailure(started)) {
    yield* warn(String(started.failure));
    return undefined;
  }
  const worker = started.success;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let stopped = false;
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = true;
    void worker.terminate();
    runFork(warn(reason));
  };
  worker.on("message", (message: { readonly type?: unknown; readonly message?: unknown }) => {
    if (message?.type === "failed") stop(String(message.message));
  });
  worker.on("error", (cause) => stop(cause.message));
  worker.on("exit", (code) => stop(`exited with code ${code}`));
  // Attaching the "message" listener starts and re-refs the worker port, so unref after listeners are registered.
  worker.unref();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      stopped = true;
      return worker.terminate();
    }),
  );
  let scheduled = false;
  return () => {
    if (stopped || scheduled) return;
    scheduled = true;
    // Writes in the window share one check, which also runs after the last write.
    // oxlint-disable-next-line effecttsgo/global-timers -- Called from the writer's reply callback, outside a fiber.
    setTimeout(() => {
      scheduled = false;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      if (!stopped) worker.postMessage(0);
    }, CHECKPOINT_NOTIFY_MS);
  };
});

const make = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite();
  const isFileDatabase = options.filename !== ":memory:" && options.filename !== "";

  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = yield* Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(options.filename, {
          readOnly: options.readonly ?? false,
          allowExtension: false,
        }),
      catch: (cause) =>
        new SqlError({
          reason: classifyError(cause, "Failed to open database", "open"),
        }),
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.try({
        try: () => db.close(),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to close database", "close"),
          }),
      }).pipe(Effect.orDie),
    );
    const statementStateCache = new WeakMap<
      NodeSqlite.StatementSync,
      { readonly hasRows: boolean; readBigInts: boolean }
    >();
    const statementState = (statement: NodeSqlite.StatementSync) => {
      let state = statementStateCache.get(statement);
      if (state === undefined) {
        state = {
          hasRows: statement.columns().length > 0 || incrementalVacuum.test(statement.sourceSQL),
          readBigInts: false,
        };
        statementStateCache.set(statement, state);
      }
      return state;
    };

    const prepare = (sql: string) =>
      Effect.try({
        try: () => db.prepare(sql),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to prepare statement", "prepare"),
          }),
      });

    const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: PREPARE_CACHE_SIZE,
      // A transient prepare failure must not outlive the lock or missing schema.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
    });

    const statementFor = (sql: string, params: ReadonlyArray<unknown>) =>
      hasLargeBinding(params) ? prepare(sql) : Cache.get(prepareCache, sql);

    const runStatement = (
      statement: NodeSqlite.StatementSync,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values" = "rows",
    ) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        let arrays = false;
        let result: Exit.Exit<ReadonlyArray<unknown>, SqlError>;
        try {
          const state = statementState(statement);
          const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
          if (state.hasRows) {
            if (state.readBigInts !== safeIntegers) {
              statement.setReadBigInts(safeIntegers);
              state.readBigInts = safeIntegers;
            }
            arrays = mode === "values";
            if (arrays) statement.setReturnArrays(true);
            result = Exit.succeed(
              params.length === 0 ? statement.all() : statement.all(...(params as any)),
            );
          } else {
            // `run` reports the connection's last insert rowid even for BEGIN. One above 2^53
            // throws on conversion after the statement already took effect, so a discarded
            // result is read as BigInt.
            const wantBigInts = mode !== "raw" || safeIntegers;
            if (state.readBigInts !== wantBigInts) {
              statement.setReadBigInts(wantBigInts);
              state.readBigInts = wantBigInts;
            }
            const value = params.length === 0 ? statement.run() : statement.run(...(params as any));
            result = Exit.succeed(
              mode === "raw" ? (value as unknown as ReadonlyArray<unknown>) : [],
            );
          }
        } catch (cause) {
          result = Exit.fail(
            new SqlError({
              reason: classifyError(cause, "Failed to execute statement", "execute"),
            }),
          );
        }
        if (arrays) {
          try {
            statement.setReturnArrays(false);
          } catch (cause) {
            return Exit.die(
              new SqlError({
                reason: classifyError(
                  cause,
                  "Failed to reset statement result mode",
                  "resetResultMode",
                ),
              }),
            );
          }
        }
        return result;
      });

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, raw ? "raw" : "rows"),
      );
    const runValues = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, "values"),
      );

    return identity<Connection>({
      execute(sql, params, rowTransform) {
        return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
      },
      executeRaw(sql, params) {
        return run(sql, params, true);
      },
      executeValues(sql, params) {
        return runValues(sql, params);
      },
      executeValuesUnprepared(sql, params) {
        return Effect.flatMap(prepare(sql), (statement) =>
          runStatement(statement, params ?? [], "values"),
        );
      },
      executeUnprepared(sql, params, rowTransform) {
        const effect = prepare(sql).pipe(
          Effect.flatMap((statement) => runStatement(statement, params ?? [])),
        );
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
  });

  const semaphore = yield* Semaphore.make(1);
  const writerWorker = options.writerWorker === true && isFileDatabase;
  let checkpointAfterWrite: (() => void) | undefined;
  const writerConnection: Effect.Effect<Connection, SqlError> = writerWorker
    ? yield* makeWorkerConnection({
        filename: options.filename,
        role: "writer",
        readOnly: options.readonly ?? false,
        onReply: () => checkpointAfterWrite?.(),
      })
    : Effect.succeed(yield* makeConnection);
  // Opening now fails the layer for a file that is not a database, not its first query.
  const opened = yield* writerConnection;
  // Started after the writer, so it stops first and the writer's close can checkpoint.
  if (writerWorker && options.readonly !== true) {
    checkpointAfterWrite = yield* startCheckpointWorker(options.filename);
    if (checkpointAfterWrite !== undefined) {
      yield* opened.executeUnprepared(
        `PRAGMA wal_autocheckpoint = ${WRITER_BACKSTOP_FRAMES}`,
        [],
        undefined,
      );
    }
  }
  const readerPool = { unavailable: false };
  const readers =
    options.readerWorker && isFileDatabase
      ? yield* Effect.forEach(Array.from({ length: READER_POOL_SIZE }), () =>
          Effect.map(
            Effect.all([makeReader(options.filename, readerPool), Semaphore.make(1)]),
            ([acquire, lock]) => ({
              acquire,
              lock,
              claimed: false,
            }),
          ),
        )
      : [];
  // One permit per slot, so a queued read waits for any reader, not one it picked while all were busy.
  const readerAdmission = yield* Semaphore.make(readers.length);

  interface Target {
    readonly name: Acquired["connection"];
    readonly lock: Semaphore.Semaphore;
    readonly connection: Connection;
  }
  const writer = Effect.map(writerConnection, (connection): Target => ({
    name: "writer",
    lock: semaphore,
    connection,
  }));
  let activeWriter: ConnectionOwner | undefined;
  // Callers must run route uninterruptibly and pass `claimed` a finalizer that runs `release` once.
  // Waits use the caller's `restore`, not readOnly's, which may have been captured outside a mask.
  const route = (
    claimed: (release: Effect.Effect<void>) => Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ) =>
    Effect.withFiber((fiber): Effect.Effect<Target, SqlError> => {
      if (readers.length === 0 || readerPool.unavailable || !Context.get(fiber.context, ReadOnly)) {
        return writer;
      }
      const claim = Effect.andThen(
        restore(readerAdmission.take(1)),
        Effect.suspend(() => {
          // Holding a permit leaves a slot idle; the lowest wins, so idle slots never start a worker.
          const reader = readers.find((slot) => !slot.claimed)!;
          reader.claimed = true;
          const release = Effect.andThen(
            Effect.sync(() => {
              reader.claimed = false;
            }),
            readerAdmission.release(1),
          );
          return Effect.as(claimed(release), reader);
        }),
      );
      return Effect.flatMap(
        // A scheduler yield after taking the permit must not precede its release finalizer.
        Effect.provideService(claim, Scheduler.PreventSchedulerYield, true),
        (reader) =>
          Effect.flatMap(
            Effect.provideService(reader.acquire, ReadOnly, restore),
            (readerConnection) =>
              readerConnection === undefined
                ? writer
                : Effect.succeed<Target>({
                    name: "reader",
                    lock: reader.lock,
                    connection: readerConnection,
                  }),
          ),
      );
    });

  const acquired = (
    target: { readonly name: Acquired["connection"] },
    clock: Clock.Clock,
    start: bigint,
  ): Acquired => ({
    connection: target.name,
    lockWaitMs: Number((clock.monotonicTimeNanosUnsafe() - start) / 1000n) / 1000,
  });

  const borrower: Borrower = (use) =>
    Effect.uninterruptibleMask((restore) => {
      let release: Effect.Effect<void> = Effect.void;
      const claimed = (next: Effect.Effect<void>) =>
        Effect.sync(() => {
          release = next;
        });
      // Started before routing, so lock wait includes waiting for reader admission.
      return Effect.withFiber((fiber) => {
        const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
        const reserved = Context.get(fiber.context, ReservedConnection);
        return Effect.flatMap(route(claimed, restore), (target) =>
          reserved === target.connection
            ? restore(use(target.connection))
            : restore(borrowTarget(target, use, start)),
        );
      }).pipe(Effect.ensuring(Effect.suspend(() => release)));
    });
  const borrowTarget = <A, E, R>(
    target: Target,
    use: (connection: Connection) => Effect.Effect<A, E, R>,
    start: bigint,
  ): Effect.Effect<A, E, R> =>
    Effect.withFiber((fiber) => {
      const clock = fiber.getRef(Clock.Clock);
      const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
      const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
      const useConnection = Effect.suspend(() => {
        if (target.name === "writer") activeWriter = owner;
        if (
          fiber.getRef(References.TracerEnabled) &&
          fiber.getRef(Statement.SpanPropagationEnabled)
        ) {
          annotateAcquired(fiber, acquired(target, clock, start), ownerAtWaitStart);
        }
        return use(target.connection);
      });
      const useOwnedConnection =
        target.name === "writer"
          ? Effect.onExit(useConnection, () =>
              Effect.sync(() => {
                if (activeWriter === owner) activeWriter = undefined;
              }),
            )
          : useConnection;
      return target.lock.withPermits(1)(useOwnedConnection);
    });
  const claimedUntilScopeCloses = (release: Effect.Effect<void>) =>
    Effect.withFiber((fiber) =>
      Scope.addFinalizer(Context.getUnsafe(fiber.context, Scope.Scope), release),
    );
  // Started before routing, so lock wait includes waiting for reader admission.
  const transactionAcquirer = Effect.uninterruptibleMask((maskRestore) =>
    Effect.withFiber((fiber) => {
      const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
      const pending = fiber.getRef(TransactionAcquire);
      const restore = pending?.restore ?? maskRestore;
      const reserved = Context.get(fiber.context, ReservedConnection);
      return Effect.flatMap(route(claimedUntilScopeCloses, restore), (target) => {
        if (reserved === target.connection) return Effect.succeed(target.connection);
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        const clock = fiber.getRef(Clock.Clock);
        const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
        const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
        const acquire = Effect.tap(restore(target.lock.take(1)), () => {
          if (target.name === "writer") activeWriter = owner;
          if (pending !== undefined) {
            pending.acquired = acquired(target, clock, start);
            pending.ownerAtWaitStart = ownerAtWaitStart;
          }
          return Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              if (target.name === "writer" && activeWriter === owner) activeWriter = undefined;
            }).pipe(Effect.andThen(target.lock.release(1))),
          );
        });
        return Effect.as(
          // A scheduler yield after taking the permit must not precede its release finalizer.
          Effect.provideService(acquire, Scheduler.PreventSchedulerYield, true),
          target.connection,
        );
      });
    }),
  );

  const client = yield* Client.make({
    driver: "node:sqlite",
    acquirer: transactionAcquirer,
    borrower,
    compiler,
    transactionAcquirer,
    // BEGIN IMMEDIATE avoids read-then-write SQLITE_BUSY_SNAPSHOT, which busy_timeout cannot resolve.
    beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
    onCommitFailure: (conn) =>
      Effect.catchIf(
        conn.executeUnprepared("ROLLBACK", [], undefined),
        isNoTransactionError,
        () => Effect.void,
      ).pipe(Effect.asVoid),
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
  });
  if (writerWorker && !options.readonly) workerClients.add(client);
  const withTransaction = client.withTransaction;
  return Object.assign(client, {
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) => {
        // SqlClient masks setup; acquisition must preserve the caller's interruptibility.
        const pending: {
          acquired?: Acquired;
          ownerAtWaitStart: ConnectionOwner | undefined;
          restore: typeof Effect.interruptible | undefined;
        } = {
          ownerAtWaitStart: undefined,
          restore,
        };
        const body = Effect.withFiber<A, E, R>((fiber) => {
          annotateAcquired(fiber, pending.acquired, pending.ownerAtWaitStart);
          pending.restore = undefined;
          return effect;
        });
        return restore(
          withTransaction(body).pipe(Effect.provideService(TransactionAcquire, pending)),
        );
      }),
  });
});

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient, SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));
