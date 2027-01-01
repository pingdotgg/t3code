// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no statfs, and its layer is not a dependency of this client.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Function from "effect/Function";
import * as Latch from "effect/Latch";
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
import type * as SqlConnection from "effect/sql/SqlConnection";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

import * as HostProcess from "./HostProcess.ts";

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
      beginError?: SqlError.SqlError;
      ownerAtWaitStart: ConnectionOwner | undefined;
      restore: typeof Effect.interruptible | undefined;
    }
  | undefined
>("@t3tools/shared/nodeSqliteClient/TransactionAcquire", { defaultValue: () => undefined });

export class UnsupportedNodeSqliteOperationError extends Schema.TaggedError<UnsupportedNodeSqliteOperationError>()(
  "UnsupportedNodeSqliteOperationError",
  {},
) {
  override get message(): string {
    return "Node SQLite does not support executeStream.";
  }
}

// node:sqlite supplies errcode; classifySqliteError expects errno.
const classifyError = (cause: unknown, message: string, operation: string) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return SqlError.classifySqliteError(cause, { message, operation });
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
    let size = 0;
    for (const param of params) {
      if (
        (typeof param === "object" || typeof param === "function") &&
        param !== null &&
        !isBlob(param)
      ) {
        // Named parameters may be callable objects; read data properties only to avoid invoking getters twice.
        for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
          if (!property.enumerable) continue;
          if (!("value" in property)) return true;
          size += bindingSize(property.value);
        }
      } else {
        size += bindingSize(param);
      }
    }
    return size > LARGE_BINDING_SIZE;
  } catch {
    return true;
  }
};

// A reader refuses a database outside WAL mode with this code; retrying cannot change that.
const NOT_WAL = "ERR_SQLITE_NOT_WAL";

// incremental_vacuum yields one zero-column row per freed page. run() stops at the first.
// Only drain small batches: zero and overflowing counts can vacuum the entire free list.
const incrementalVacuum = /^\s*PRAGMA\s+incremental_vacuum\s*\(\s*[1-9]\d{0,3}\s*\)/i;

// Settings that belong to a connection, so a replacement writer needs them again. Values stored in
// the file (journal_mode, user_version) and pragmas that run a command must not be replayed.
const connectionSettings = [
  "analysis_limit",
  "automatic_index",
  "busy_timeout",
  "cache_size",
  "cache_spill",
  "case_sensitive_like",
  "cell_size_check",
  "checkpoint_fullfsync",
  "foreign_keys",
  "fullfsync",
  "ignore_check_constraints",
  "journal_size_limit",
  "legacy_alter_table",
  "locking_mode",
  "max_page_count",
  "mmap_size",
  "query_only",
  "read_uncommitted",
  "recursive_triggers",
  "reverse_unordered_selects",
  "secure_delete",
  "synchronous",
  "temp_store",
  "threads",
  "trusted_schema",
  "wal_autocheckpoint",
  "writable_schema",
];
const settingPragma = new RegExp(
  `^\\s*PRAGMA\\s+((?:\\w+\\s*\\.\\s*)?(?:${connectionSettings.join("|")}))\\s*[=(]`,
  "i",
);

// One thread history page can read more than SQLite's default 2 MiB cache holds.
// Every pooled reader can fill its own cache, and 64 MiB measured no faster than this.
const READER_CACHE_KIB = 16 * 1024;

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
let db;
try {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  const next = new DatabaseSync(workerData.filename, {
    readOnly: workerData.readOnly,
    allowExtension: workerData.allowExtension,
  });
  next.exec("PRAGMA busy_timeout = 5000;");
  if (workerData.readOnly) next.exec("PRAGMA cache_size = -${READER_CACHE_KIB};");
  for (const setting of workerData.settings) next.prepare(setting).all();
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
// Reported as each one succeeds, because a later statement in its batch can still fail.
const reportSetting = (entry, sql) => {
  entry.setting ??= ${settingPragma}.exec(sql)?.[1].toLowerCase() ?? "";
  if (entry.setting === "") return;
  // SQLite silently ignores this one inside a transaction, so report the value in effect.
  const applied = entry.setting.endsWith("foreign_keys")
    ? "PRAGMA foreign_keys = " + db.prepare("PRAGMA foreign_keys").get().foreign_keys
    : sql;
  parentPort.postMessage({ type: "setting", name: entry.setting, sql: applied });
};
const statements = new Map();
// Why the open transaction's BEGIN failed. Its other statements may already be queued behind that
// failure, and running them would commit each one on its own.
let refused;
const prepare = (sql, cached) => {
  if (!cached) return { statement: db.prepare(sql) };
  const entry = statements.get(sql) ?? { statement: db.prepare(sql) };
  statements.delete(sql);
  if (statements.size >= workerData.prepareCacheSize) statements.delete(statements.keys().next().value);
  statements.set(sql, entry);
  return entry;
};
parentPort.on("message", (request) => {
  if (request.type === "close") {
    // Closing lets SQLite checkpoint and remove the WAL, which terminating would skip.
    try {
      if (db !== undefined) db.close();
    } catch {}
    parentPort.close();
    return;
  }
  if (request.type === "end") {
    try {
      db.exec(request.sql);
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
    }
    return;
  }
  const { id, values, raw, safeIntegers, received, savepoints, batch } = request;
  let sql = request.sql;
  let operation = "open";
  let iterator;
  let atomic = false;
  try {
    if (db === undefined) throw new Error("database connection is unavailable");
    operation = "execute";
    if (request.atomic) {
      db.exec("BEGIN IMMEDIATE");
      atomic = true;
    }
    if (sql === "ROLLBACK") refused = undefined;
    if (request.begin !== undefined) {
      try {
        db.exec(request.begin);
      } catch (error) {
        refused = error;
      }
    }
    if (refused !== undefined) {
      // Its savepoints were never made, so there is nothing to roll back to.
      if (!/^ROLLBACK TO /.test(sql)) throw refused;
      parentPort.postMessage({ id, rows: [] });
      return;
    }
    for (const savepoint of savepoints) db.exec(savepoint);
    const canceled = () => workerData.readOnly && Atomics.load(received, 1);
    if (request.cancelBeforePrepare && canceled()) {
      parentPort.postMessage({ id, rows: [] });
      return;
    }
    let rows = [];
    let bytes = 0;
    let pendingBatch = false;
    const counts = batch ? [] : undefined;
    for (const query of batch ?? [request]) {
      sql = query.sql;
      operation = "prepare";
      const entry = prepare(sql, query.cached);
      const { statement } = entry;
      operation = "execute";
      entry.hasRows ??= statement.columns().length > 0 || ${incrementalVacuum}.test(sql);
      if (!entry.hasRows) {
        // A discarded result is read as BigInt: see the same line in the in-process client.
        statement.setReadBigInts(!raw || safeIntegers);
        const result = statement.run(...query.params);
        reportSetting(entry, sql);
        if (raw) rows = result;
        counts?.push(0);
        continue;
      }
      // A sort or aggregate can scan the entire table before yielding its first row.
      if (canceled()) break;
      statement.setReadBigInts(safeIntegers);
      let count = 0;
      // Atomic batches use objects.
      statement.setReturnArrays(values ?? false);
      iterator = statement.iterate(...query.params);
      for (const row of iterator) {
        let rowBytes = 0;
        for (const key in row) {
          const value = row[key];
          rowBytes += typeof value === "string" ? value.length * 2
            : ArrayBuffer.isView(value) ? value.byteLength : 8;
        }
        if (rows.length > 0 && (rows.length >= 16384 || bytes + rowBytes > 8 * 1024 * 1024)) {
          // Build the next batch during receipt, but allow only one unacknowledged message.
          if (pendingBatch) Atomics.wait(received, 0, 0);
          if (canceled()) break;
          Atomics.store(received, 0, 0);
          parentPort.postMessage({ id, rows, more: true });
          rows = [];
          bytes = 0;
          pendingBatch = true;
        }
        rows.push(row);
        count++;
        bytes += rowBytes;
      }
      reportSetting(entry, sql);
      counts?.push(count);
    }
    if (pendingBatch) Atomics.wait(received, 0, 0);
    if (atomic) {
      db.exec("COMMIT");
      atomic = false;
    }
    if (counts) parentPort.postMessage({ id, rows, counts });
    else parentPort.postMessage({ id, rows: canceled() ? [] : rows });
  } catch (error) {
    // A step that throws leaves its statement active; an active write blocks every later COMMIT.
    try {
      iterator?.return();
    } catch {}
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
    statements.delete(sql);
    parentPort.postMessage({
      id,
      error: { operation, ...describe(error) },
      refused: refused !== undefined,
    });
  }
});
`;

const workerClients = new WeakSet<Client.SqlClient>();
// Worker connections send BEGIN with the transaction's first statement. This is separate from
// executeUnprepared because a BEGIN that a caller wrote has to run when it is called.
const deferredBegins = new WeakMap<
  SqlConnection.Connection,
  (
    sql: string,
    onFailure: (error: SqlError.SqlError) => void,
  ) => Effect.Effect<void, SqlError.SqlError>
>();
const AtomicWrite = Context.Reference<boolean>("@t3tools/shared/nodeSqliteClient/AtomicWrite", {
  defaultValue: () => false,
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
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
}

const CancelBeforePrepare = Context.Reference<boolean>(
  "@t3tools/shared/nodeSqliteClient/CancelBeforePrepare",
  { defaultValue: () => false },
);

interface RequestSettlement {
  readonly markPosted: () => void;
  readonly settle: () => void;
}

const RequestSettlementRef = Context.Reference<RequestSettlement | undefined>(
  "@t3tools/shared/nodeSqliteClient/RequestSettlement",
  { defaultValue: () => undefined },
);

const leadingSqlKeyword = (sql: string): string => {
  let index = 0;
  while (index < sql.length) {
    const code = sql.charCodeAt(index);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12) {
      index += 1;
      continue;
    }
    if (code === 45 && sql.charCodeAt(index + 1) === 45) {
      const newline = sql.indexOf("\n", index + 2);
      if (newline === -1) return "";
      index = newline + 1;
      continue;
    }
    if (code === 47 && sql.charCodeAt(index + 1) === 42) {
      const end = sql.indexOf("*/", index + 2);
      if (end === -1) return "";
      index = end + 2;
      continue;
    }
    break;
  }
  let end = index;
  while (end < sql.length) {
    const code = sql.charCodeAt(end);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      end += 1;
    } else {
      break;
    }
  }
  return sql.slice(index, end).toUpperCase();
};

// Pure read-only standalone queries cannot mutate connection state (temp tables, pragmas, transactions).
const isPureStandaloneRead = (sql: string): boolean => {
  const keyword = leadingSqlKeyword(sql);
  if (keyword === "SELECT" || keyword === "VALUES") return true;
  return keyword === "WITH" && !/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
};

type WorkerRequest =
  | (WorkerStatement & {
      readonly values: boolean;
      readonly raw: boolean;
      readonly cancelBeforePrepare?: boolean;
    })
  | { readonly batch: ReadonlyArray<WorkerStatement>; readonly atomic?: boolean };

interface WorkerFailure {
  readonly message: string;
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
}

type WorkerStartup =
  | { readonly type: "ready" }
  | ({ readonly type: "unavailable" } & WorkerFailure);

interface WorkerSetting {
  readonly type: "setting";
  readonly name: string;
  readonly sql: string;
}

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
      /** The transaction's BEGIN failed, so none of its statements ran. */
      readonly refused?: boolean;
    };

const workerFailureMessages = {
  open: "Failed to open database",
  prepare: "Failed to prepare statement",
  execute: "Failed to execute statement",
} as const;

const failed = (cause: unknown, message: string, operation: string) =>
  new SqlError.SqlError({ reason: classifyError(cause, message, operation) });

const failedWith = (
  { message, code, errcode, errstr }: WorkerFailure,
  operation: keyof typeof workerFailureMessages,
) =>
  failed(
    Object.assign(new Error(message), { code, errcode, errstr }),
    workerFailureMessages[operation],
    operation,
  );

const isNoTransactionError = (error: SqlError.SqlError): boolean => {
  const cause = error.reason.cause;
  const message =
    typeof cause === "string"
      ? cause
      : Predicate.hasProperty(cause, "message") && typeof cause.message === "string"
        ? cause.message
        : "";
  return /no transaction is active/i.test(message);
};

// SQLite ends a transaction itself on errors like SQLITE_FULL or SQLITE_IOERR, leaving its ROLLBACK moot.
// A savepoint rollback still fails then, so an enclosing transaction cannot go on writing outside one.
const quietRollback = (
  sql: string,
  effect: Effect.Effect<ReadonlyArray<any>, SqlError.SqlError>,
): Effect.Effect<ReadonlyArray<any>, SqlError.SqlError> =>
  /^\s*ROLLBACK\s*$/i.test(sql)
    ? Effect.catchIf(effect, isNoTransactionError, () => Effect.succeed([]))
    : effect;

// Read-transaction cleanup succeeds after worker exit because it can no longer change anything.
const endsReadTransaction = (sql: string) => /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql);

// WAL readers run concurrently; one worker serialized every read behind the slowest transaction.
const READER_POOL_SIZE = 4;
// Pure standalone reads outside a transaction pipeline onto non-exclusive readers when the
// event loop itself is congested; gating on measured event-loop turn delay keeps idle servers
// (including cold worker startup and slow SQL queries) at 1-per-reader with no head-of-line
// blocking, while the cap bounds per-worker backlog under heavy event-loop load.
const MAX_PIPELINED_READS_PER_READER = 16;
const PIPELINE_EVENT_LOOP_LAG_NS = 8_000_000n;
const EVENT_LOOP_LAG_FRESHNESS_NS = 100_000_000n;
const READER_STARTUP_TIMEOUT = Duration.seconds(10);
const READER_RETRY_DELAY = Duration.seconds(1);
const READER_RETRY_MAX_DELAY = Duration.minutes(1);

type WhileWaiting = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const NFS_SUPER_MAGIC = 0x6969;
const NFS_FLUSH_INTERVAL = Duration.millis(10);

// On Linux NFS, releasing a file lock waits until the process's writes to that file reach the server.
// A page another connection dirties meanwhile, often in the mmapped -shm, stays until the kernel's 5 s
// writeback, and the lock with it. Flush the files while a worker request waits.
const makeNfsFlusher = Effect.fnUntraced(function* (filename: string) {
  const passThrough: WhileWaiting = (effect) => effect;
  if ((yield* HostProcess.Platform) !== "linux") return passThrough;

  const requested = yield* Latch.make(false);
  const files = new Map<string, NodeFSP.FileHandle>();
  let onNfs = true;
  let waiting = 0;

  // Closing any descriptor of a file drops all of the process's locks on it, so these stay open
  // until every connection has closed. Create the flusher before the connections.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      files.values(),
      (file) => Effect.promise(() => file.close().catch(() => undefined)),
      { discard: true },
    ),
  );

  const flush = async (path: string) => {
    try {
      let file = files.get(path);
      if (file === undefined) {
        file = await NodeFSP.open(path, "r");
        files.set(path, file);
      }
      await file.sync();
    } catch {
      // The -wal and -shm files appear with the first WAL access; the next pass retries.
    }
  };

  yield* Effect.gen(function* () {
    yield* requested.await;
    const type = yield* Effect.promise(() =>
      NodeFSP.statfs(filename).then(
        (stats) => stats.type,
        () => undefined,
      ),
    );
    if (type !== NFS_SUPER_MAGIC) {
      onNfs = false;
      return;
    }
    while (true) {
      yield* requested.await;
      yield* Effect.sleep(NFS_FLUSH_INTERVAL);
      if (waiting === 0) {
        requested.closeUnsafe();
        continue;
      }
      for (const suffix of ["-shm", "-wal", ""]) {
        yield* Effect.uninterruptible(Effect.promise(() => flush(filename + suffix)));
      }
    }
  }).pipe(Effect.forkScoped);

  const whileWaiting: WhileWaiting = (effect) =>
    onNfs
      ? Effect.acquireUseRelease(
          Effect.sync(() => {
            waiting++;
            requested.openUnsafe();
          }),
          () => effect,
          () =>
            Effect.sync(() => {
              waiting--;
            }),
        )
      : effect;
  return whileWaiting;
});

// Bind transactions to one worker; fail after its exit instead of resuming outside the transaction on a replacement.
const makeWorkerConnection = Effect.fnUntraced(function* (options: {
  readonly filename: string;
  readonly role: "reader" | "writer";
  readonly readOnly: boolean;
  readonly whileWaiting: WhileWaiting;
  readonly onReply?: () => void;
}) {
  const label = options.role === "reader" ? "Database reader" : "Database writer";
  const readOnly = options.readOnly;
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: SqlConnection.Connection;
        readonly started: Promise<WorkerStartup>;
      }
    | undefined;
  let nextRequestId = 0;
  // Pragmas callers set on the writer, such as foreign_keys; a replacement starts with them.
  const settings = new Map<string, string>();
  let writerClosed = false;

  const start = () => {
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly,
        requireWal: options.role === "reader",
        allowExtension: false,
        prepareCacheSize: 200,
        settings: [...settings.values()],
      },
    });
    // Send BEGIN and nested savepoints with the next statement; empty jobs need no worker round trip.
    let pendingBegin: string | undefined;
    const pendingSavepoints: string[] = [];
    let onBeginFailure: (error: SqlError.SqlError) => void = Function.constVoid;
    // False outside a transaction and after one of its statements failed.
    let transactionIntact = false;
    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let stoppedMessage: string | undefined;
    const pending = new Map<
      number,
      {
        readonly endsTransaction: boolean;
        readonly received: Int32Array;
        readonly rows: Array<unknown>;
        readonly onSettled: (() => void) | undefined;
        readonly resume: (reply: WorkerReply) => void;
      }
    >();
    const stop = (message: string) => {
      stoppedMessage = message;
      announce({ type: "unavailable", message });
      if (current?.worker === worker) current = undefined;
      const inflight = [...pending];
      pending.clear();
      for (const [id, request] of inflight) {
        request.onSettled?.();
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
    };
    worker.on("message", (reply: WorkerReply | WorkerStartup | WorkerSetting) => {
      if ("type" in reply) {
        if (reply.type === "setting") {
          if (options.role === "writer") {
            // Replay in the order last set: a qualified and a bare name can mean the same setting.
            settings.delete(reply.name);
            settings.set(reply.name, reply.sql);
          }
          return;
        }
        announce(reply);
        if (pending.size === 0) worker.unref();
        return;
      }
      const request = pending.get(reply.id);
      if (request === undefined) return;
      if ("rows" in reply && reply.more) {
        for (const row of reply.rows) request.rows.push(row);
        Atomics.store(request.received, 0, 1);
        Atomics.notify(request.received, 0);
        return;
      }
      pending.delete(reply.id);
      if (pending.size === 0) worker.unref();
      if ("error" in reply) transactionIntact = false;
      request.onSettled?.();
      options.onReply?.();
      if ("rows" in reply && request.rows.length > 0) {
        for (const row of reply.rows) request.rows.push(row);
        request.resume({ ...reply, rows: request.rows });
      } else {
        request.resume(reply);
      }
    });
    worker.on("error", (cause) => stop(`${label} failed: ${cause.message}`));
    worker.on("exit", (code) => stop(`${label} exited with code ${code}`));

    const request = (input: WorkerRequest) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError.SqlError>((fiber) => {
        // A COMMIT that never reached a writer must fail; only its ROLLBACK is moot.
        const endsTransaction =
          "sql" in input &&
          (readOnly ? endsReadTransaction(input.sql) : /^\s*ROLLBACK\b/i.test(input.sql));
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const reply = Effect.callback<ReadonlyArray<any>, SqlError.SqlError>((resume) => {
          const id = nextRequestId++;
          const settlement = readOnly
            ? Context.get(fiber.context, RequestSettlementRef)
            : undefined;
          // A late batch acknowledgment in slot 0 must not clear the cancellation flag in slot 1.
          const received = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
          pending.set(id, {
            endsTransaction,
            received,
            rows: [],
            onSettled: settlement?.settle,
            resume: (reply) => {
              if ("error" in reply) {
                const error = failedWith(reply.error, reply.error.operation);
                if (reply.refused) onBeginFailure(error);
                return resume(Effect.fail(error));
              }
              if (!reply.counts) return resume(Effect.succeed(reply.rows));
              let offset = 0;
              return resume(
                Effect.succeed(
                  reply.counts.map((count) => {
                    const rows = reply.rows.slice(offset, offset + count);
                    offset += count;
                    return rows;
                  }),
                ),
              );
            },
          });
          if (pending.size === 1) worker.ref();
          const cached = "sql" in input && input.cached && !hasLargeBinding(input.params);
          const cancelBeforePrepare =
            readOnly && "sql" in input && Context.get(fiber.context, CancelBeforePrepare);
          const message = {
            id,
            safeIntegers,
            ...input,
            ...(cancelBeforePrepare ? { cancelBeforePrepare: true } : {}),
            cached,
            received,
            begin: pendingBegin,
            savepoints: [...pendingSavepoints],
          };
          try {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
            worker.postMessage(message);
          } catch (error) {
            pending.delete(id);
            if (pending.size === 0) worker.unref();
            throw error;
          }
          settlement?.markPosted();
          // Unsent, these must stay queued: the next statement would run outside the transaction, or
          // a rollback would target an older sibling's savepoint.
          pendingBegin = undefined;
          pendingSavepoints.length = 0;
          if (options.role === "writer") return;
          return Effect.sync(() => {
            Atomics.store(received, 1, 1);
          });
        });
        // A posted write runs to the end, as it did on the event loop; the caller and its lock
        // must not move on while the worker is still applying it. Reads stay cancellable.
        return options.whileWaiting(
          options.role === "writer" ? Effect.uninterruptible(reply) : reply,
        );
      });

    const connection = Function.identity<SqlConnection.Connection>({
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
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
            return yield* request({ batch, atomic: true });
          }
          let batch: WorkerStatement[] = [];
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
          if (groups.length === 1) return yield* request({ batch });
          const results = yield* Effect.forEach(groups, (group) => request({ batch: group }));
          return results.flat();
        }),
      }),
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(statement, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const sql = readOnly && /^\s*BEGIN\b/i.test(statement) ? "BEGIN" : statement;
        const effect = Effect.suspend(() => {
          if (/^SAVEPOINT effect_sql_\d+$/.test(sql)) {
            pendingSavepoints.push(sql);
            return Effect.succeed([]);
          }
          const rollback = /^ROLLBACK TO SAVEPOINT (effect_sql_\d+)$/.exec(sql);
          if (rollback !== null) {
            const pending = pendingSavepoints.lastIndexOf(`SAVEPOINT ${rollback[1]}`);
            if (pending !== -1) {
              pendingSavepoints.splice(pending);
              return Effect.succeed([]);
            }
          }
          if (sql === "COMMIT" || sql === "ROLLBACK") {
            pendingSavepoints.length = 0;
            const intact = transactionIntact;
            transactionIntact = false;
            // After a worker exit even an empty transaction's COMMIT has to fail.
            if (stoppedMessage === undefined) {
              if (pendingBegin !== undefined) {
                pendingBegin = undefined;
                return Effect.succeed([]);
              }
              // Every read has its answer, and a reader can write nothing but temporary tables, so
              // ending the snapshot cannot change the outcome. Wait while a canceled read still runs,
              // or the next caller would queue behind it.
              if (readOnly && intact && pending.size === 0) {
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
                worker.postMessage({ type: "end", sql });
                return Effect.succeed([]);
              }
            }
          }
          return quietRollback(
            sql,
            request({
              sql,
              params: params ?? [],
              cached: false,
              values: false,
              raw: false,
            }),
          );
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    deferredBegins.set(connection, (sql, onFailure) =>
      Effect.suspend(() => {
        if (stoppedMessage !== undefined) {
          return Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        pendingBegin = readOnly ? "BEGIN" : sql;
        onBeginFailure = onFailure;
        transactionIntact = true;
        return Effect.void;
      }),
    );
    current = { worker, connection, started };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      writerClosed = options.role === "writer";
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
    if (current?.worker !== worker) return;
    current = undefined;
    void worker.terminate();
  };

  return Effect.suspend((): Effect.Effect<SqlConnection.Connection, SqlError.SqlError> => {
    if (current === undefined && writerClosed) {
      return Effect.fail(failedWith({ message: `${label} is closed` }, "execute"));
    }
    let entry: NonNullable<typeof current>;
    try {
      entry = current ?? start();
    } catch (cause) {
      return Effect.fail(failed(cause, workerFailureMessages.open, "open"));
    }
    const started = Effect.promise(() => entry.started);
    return Effect.flatMap(
      Effect.withFiber((fiber) => {
        const restore = Context.get(fiber.context, ReadOnly) ?? Function.identity;
        // Readers fall back to the writer; the writer has no fallback, so a slow disk only delays it.
        return restore(
          options.role === "reader"
            ? Effect.timeoutOption(started, READER_STARTUP_TIMEOUT)
            : Effect.asSome(started),
        );
      }),
      (startup): Effect.Effect<SqlConnection.Connection, SqlError.SqlError> => {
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

const startFailure = (error: SqlError.SqlError) => {
  const cause = error.reason.cause;
  return {
    reason: cause instanceof Error ? cause.message : error.message,
    permanent: Predicate.hasProperty(cause, "code") && cause.code === NOT_WAL,
  };
};

// A reader that cannot start turns off the whole pool, so routing never picks a dead slot, until
// one background retry starts it again.
const makeReader = Effect.fnUntraced(function* (
  filename: string,
  pool: { unavailable: boolean },
  whileWaiting: WhileWaiting,
) {
  const acquire = yield* makeWorkerConnection({
    filename,
    role: "reader",
    readOnly: true,
    whileWaiting,
  });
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

  return Effect.suspend((): Effect.Effect<SqlConnection.Connection | undefined> =>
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
const CHECKPOINT_FRAMES = 4_000;
// Under synchronous=NORMAL, app crashes lose nothing (WAL stays in the OS page cache), while
// power loss or a kernel panic can roll back commits since the last completed checkpoint without
// corruption. This targets a 30 s sync attempt; a pinned reader can delay sync indefinitely.
const CHECKPOINT_MAX_AGE_MS = 30_000;
const CHECKPOINT_NOTIFY_MS = 50;
// If checkpoints fall behind constant writes, the writer checkpoints itself, delaying writes only.
// Sized well above CHECKPOINT_FRAMES because PASSIVE runs during active writes leave a tail that
// grows the WAL across passes until a quiet gap lets it reset.
const WRITER_BACKSTOP_FRAMES = 20_000;

const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
let frames;
let passive;
let deadline;
let lastAttempt = 0;
const check = (force) => {
  if (db === undefined) {
    db = new DatabaseSync(workerData.filename);
    db.exec("PRAGMA busy_timeout = 5000;");
    // macOS requires F_FULLFSYNC to flush the drive cache.
    db.exec("PRAGMA checkpoint_fullfsync = ON;");
    frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
    passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  }
  let state = frames.get();
  // While a reader pins the WAL, count new frames instead of retrying on every writer reply.
  if (state.log >= 0 && state.log < lastAttempt) lastAttempt = 0;
  const added = state.log - Math.max(state.checkpointed, lastAttempt);
  const attempted = added >= workerData.frames || (force && state.log > state.checkpointed);
  if (attempted) {
    lastAttempt = state.log;
    passive.get();
    state = frames.get();
    if (state.log >= 0 && state.log < lastAttempt) lastAttempt = 0;
  }
  const pending = state.busy || state.log > state.checkpointed;
  if (force || attempted || !pending) {
    clearTimeout(deadline);
    deadline = undefined;
  }
  // Retry even if a reader pinned frame zero and writes have stopped.
  if (pending) deadline ??= setTimeout(() => run(true), workerData.maxAgeMs);
  else lastAttempt = 0;
  parentPort.postMessage({ type: "checked", log: state.log, checkpointed: state.checkpointed });
};
const run = (force) => {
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
        workerData: {
          filename,
          frames: CHECKPOINT_FRAMES,
          maxAgeMs: CHECKPOINT_MAX_AGE_MS,
        },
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
  onOpen?: (db: NodeSqlite.DatabaseSync) => void,
): Effect.fn.Return<Client.SqlClient, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity> {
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
        new SqlError.SqlError({
          reason: classifyError(cause, "Failed to open database", "open"),
        }),
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.try({
        try: () => db.close(),
        catch: (cause) =>
          new SqlError.SqlError({
            reason: classifyError(cause, "Failed to close database", "close"),
          }),
      }).pipe(Effect.orDie),
    );
    onOpen?.(db);
    const statementReaderCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const hasRows = (statement: NodeSqlite.StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0 || incrementalVacuum.test(statement.sourceSQL);
      statementReaderCache.set(statement, value);
      return value;
    };

    const prepare = (sql: string) =>
      Effect.try({
        try: () => db.prepare(sql),
        catch: (cause) =>
          new SqlError.SqlError({
            reason: classifyError(cause, "Failed to prepare statement", "prepare"),
          }),
      });

    const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: 200,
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
      Effect.withFiber<ReadonlyArray<any>, SqlError.SqlError>((fiber) => {
        let arrays = false;
        let result: Exit.Exit<ReadonlyArray<unknown>, SqlError.SqlError>;
        try {
          statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
          if (hasRows(statement)) {
            arrays = mode === "values";
            if (arrays) statement.setReturnArrays(true);
            result = Exit.succeed(statement.all(...(params as any)));
          } else {
            // `run` reports the connection's last insert rowid even for BEGIN. One above 2^53
            // throws on conversion after the statement already took effect, so a discarded
            // result is read as BigInt.
            if (mode !== "raw") statement.setReadBigInts(true);
            const value = statement.run(...(params as any));
            result = Exit.succeed(
              mode === "raw" ? (value as unknown as ReadonlyArray<unknown>) : [],
            );
          }
        } catch (cause) {
          result = Exit.fail(
            new SqlError.SqlError({
              reason: classifyError(cause, "Failed to execute statement", "execute"),
            }),
          );
        }
        if (arrays) {
          try {
            statement.setReturnArrays(false);
          } catch (cause) {
            return Exit.die(
              new SqlError.SqlError({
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

    return Function.identity<SqlConnection.Connection>({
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
        const effect = quietRollback(
          sql,
          prepare(sql).pipe(Effect.flatMap((statement) => runStatement(statement, params ?? []))),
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
  const whileWaiting: WhileWaiting =
    isFileDatabase && options.readonly !== true && (writerWorker || options.readerWorker === true)
      ? yield* makeNfsFlusher(options.filename)
      : (effect) => effect;
  let checkpointAfterWrite: (() => void) | undefined;
  const writerConnection: Effect.Effect<SqlConnection.Connection, SqlError.SqlError> = writerWorker
    ? yield* makeWorkerConnection({
        filename: options.filename,
        role: "writer",
        readOnly: options.readonly ?? false,
        whileWaiting,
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
  interface ReaderSlot {
    readonly acquire: Effect.Effect<SqlConnection.Connection | undefined>;
    readonly lock: Semaphore.Semaphore;
    exclusive: boolean;
    inFlight: number;
  }
  const readers: Array<ReaderSlot> =
    options.readerWorker && isFileDatabase
      ? yield* Effect.forEach(Array.from({ length: READER_POOL_SIZE }), () =>
          Effect.map(
            Effect.all([makeReader(options.filename, readerPool, whileWaiting), Semaphore.make(1)]),
            ([acquire, lock]): ReaderSlot => ({
              acquire,
              lock,
              exclusive: false,
              inFlight: 0,
            }),
          ),
        )
      : [];
  interface ReaderWaiter {
    readonly mode: "shared" | "exclusive";
    active: boolean;
    readonly assign: (slot: ReaderSlot) => void;
    readonly resume: (slot: ReaderSlot) => void;
  }
  const readerWaiters: Array<ReaderWaiter> = [];
  let lagProbeScheduledAt: bigint | undefined;
  let lagProbeHandle: NodeJS.Immediate | undefined;
  let lastEventLoopLagNs = 0n;
  let lastEventLoopLagAt = 0n;
  // Keep the probe ref'd so libuv runs check immediately instead of sleeping in an idle poll.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (lagProbeHandle !== undefined) {
        clearImmediate(lagProbeHandle);
        lagProbeHandle = undefined;
        lagProbeScheduledAt = undefined;
      }
    }),
  );
  const scheduleEventLoopLagProbe = () => {
    if (lagProbeScheduledAt !== undefined) return;
    const scheduledAt = process.hrtime.bigint();
    lagProbeScheduledAt = scheduledAt;
    lagProbeHandle = setImmediate(() => {
      const now = process.hrtime.bigint();
      lagProbeHandle = undefined;
      lagProbeScheduledAt = undefined;
      lastEventLoopLagNs = now - scheduledAt;
      lastEventLoopLagAt = now;
    });
  };
  const isEventLoopCongested = (): boolean => {
    const now = process.hrtime.bigint();
    if (
      lagProbeScheduledAt !== undefined &&
      now - lagProbeScheduledAt >= PIPELINE_EVENT_LOOP_LAG_NS
    ) {
      return true;
    }
    return (
      lastEventLoopLagNs >= PIPELINE_EVENT_LOOP_LAG_NS &&
      now - lastEventLoopLagAt <= EVENT_LOOP_LAG_FRESHNESS_NS
    );
  };
  // Only claim an already-idle slot so a slow query on slot 0 never traps later fast reads or
  // transactions behind it when other readers finish first.
  const pickIdleSlot = (): ReaderSlot | undefined =>
    readers.find((slot) => !slot.exclusive && slot.inFlight === 0);
  const countContiguousSharedWaiters = (): number => {
    let count = 0;
    for (const waiter of readerWaiters) {
      if (!waiter.active) continue;
      if (waiter.mode !== "shared") break;
      count += 1;
    }
    return count;
  };
  let dispatchingReaderWaiters = false;
  let dispatchReaderWaitersAgain = false;
  const dispatchReaderWaiters = () => {
    if (dispatchingReaderWaiters) {
      dispatchReaderWaitersAgain = true;
      return;
    }
    dispatchingReaderWaiters = true;
    try {
      do {
        dispatchReaderWaitersAgain = false;
        while (readerWaiters.length > 0) {
          const head = readerWaiters[0]!;
          if (!head.active) {
            readerWaiters.shift();
            continue;
          }
          const slot = pickIdleSlot();
          if (slot === undefined) break;
          if (head.mode === "exclusive") {
            readerWaiters.shift();
            head.active = false;
            slot.exclusive = true;
            head.assign(slot);
            head.resume(slot);
          } else {
            // Only pipeline >1 onto an idle worker when actual event-loop delay >= 8 ms. On an idle
            // loop (even during cold worker startup or slow queries), 1-per-reader avoids trapping
            // fast reads behind an unknown slow query.
            let batchSize = 1;
            if (isEventLoopCongested()) {
              const contiguousShared = countContiguousSharedWaiters();
              let nonExclusive = 0;
              for (const candidate of readers) {
                if (!candidate.exclusive) nonExclusive += 1;
              }
              batchSize = Math.min(
                MAX_PIPELINED_READS_PER_READER,
                Math.max(1, Math.ceil(contiguousShared / Math.max(1, nonExclusive))),
              );
            }
            let assignedCount = 0;
            while (assignedCount < batchSize && readerWaiters.length > 0) {
              const next = readerWaiters[0]!;
              if (!next.active) {
                readerWaiters.shift();
                continue;
              }
              if (next.mode !== "shared") break;
              readerWaiters.shift();
              next.active = false;
              slot.inFlight += 1;
              assignedCount += 1;
              next.assign(slot);
              next.resume(slot);
            }
          }
        }
      } while (dispatchReaderWaitersAgain);
      if (readerWaiters.some((waiter) => waiter.active)) scheduleEventLoopLagProbe();
    } finally {
      dispatchingReaderWaiters = false;
    }
  };
  const releaseSharedSlot = (slot: ReaderSlot) => {
    slot.inFlight -= 1;
    dispatchReaderWaiters();
  };
  const releaseExclusiveSlot = (slot: ReaderSlot) => {
    slot.exclusive = false;
    dispatchReaderWaiters();
  };
  const acquireReaderSlot = (
    mode: "shared" | "exclusive",
    claimed: (release: () => void) => Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ): Effect.Effect<{ readonly slot: ReaderSlot; readonly release: Effect.Effect<void> }> =>
    Effect.suspend(() => {
      let assigned: ReaderSlot | undefined;
      let released = false;
      let releaseRequested = false;
      const releaseNow = () => {
        releaseRequested = true;
        if (released || assigned === undefined) return;
        released = true;
        const slot = assigned;
        if (mode === "exclusive") releaseExclusiveSlot(slot);
        else releaseSharedSlot(slot);
      };
      const assignSlot = (slot: ReaderSlot) => {
        assigned = slot;
        if (releaseRequested) releaseNow();
      };
      const release = Effect.sync(releaseNow);
      const tryImmediate = (): ReaderSlot | undefined => {
        // Strict FIFO: never let new shared or exclusive callers bypass a queued waiter.
        if (readerWaiters.some((waiter) => waiter.active)) return undefined;
        const slot = pickIdleSlot();
        if (slot === undefined) return undefined;
        if (mode === "shared") {
          slot.inFlight += 1;
        } else {
          slot.exclusive = true;
        }
        assignSlot(slot);
        return slot;
      };
      const waitForSlot = Effect.callback<ReaderSlot>((resume) => {
        const waiter: ReaderWaiter = {
          mode,
          active: true,
          assign: assignSlot,
          resume: (slot) => resume(Effect.succeed(slot)),
        };
        readerWaiters.push(waiter);
        scheduleEventLoopLagProbe();
        return Effect.sync(() => {
          if (waiter.active) {
            waiter.active = false;
            const index = readerWaiters.indexOf(waiter);
            if (index !== -1) readerWaiters.splice(index, 1);
            dispatchReaderWaiters();
          }
        });
      });
      return Effect.flatMap(claimed(releaseNow), () => {
        const immediate = tryImmediate();
        const obtain = immediate !== undefined ? Effect.succeed(immediate) : restore(waitForSlot);
        return Effect.map(obtain, (slot) => ({ slot, release }));
      }).pipe(Effect.onError(() => release));
    });

  interface Target {
    readonly name: Acquired["connection"];
    readonly lock: Semaphore.Semaphore | undefined;
    readonly connection: SqlConnection.Connection;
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
    mode: "shared" | "exclusive",
    claimed: (release: () => void) => Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ) =>
    Effect.withFiber((fiber): Effect.Effect<Target, SqlError.SqlError> => {
      if (readers.length === 0 || readerPool.unavailable || !Context.get(fiber.context, ReadOnly)) {
        return writer;
      }
      return Effect.flatMap(
        // A scheduler yield after taking the slot must not precede its release finalizer.
        Effect.provideService(
          acquireReaderSlot(mode, claimed, restore),
          Scheduler.PreventSchedulerYield,
          true,
        ),
        ({ slot, release }) =>
          Effect.flatMap(
            Effect.provideService(slot.acquire, ReadOnly, restore),
            (readerConnection) =>
              readerConnection === undefined
                ? Effect.andThen(release, writer)
                : Effect.succeed<Target>({
                    name: "reader",
                    lock: mode === "exclusive" ? slot.lock : undefined,
                    connection: readerConnection,
                  }),
          ).pipe(Effect.onError(() => release)),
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

  const borrowWithMode = <A, E, R>(
    mode: "shared" | "exclusive",
    start: bigint,
    use: (connection: SqlConnection.Connection) => Effect.Effect<A, E, R>,
    updateConnectionWait: boolean,
  ): Effect.Effect<A, E | SqlError.SqlError, R> =>
    Effect.uninterruptibleMask((restore) => {
      let releaseNow: () => void = Function.constVoid;
      let pendingPosts = 0;
      let borrowExited = false;
      const claimed = (next: () => void) =>
        Effect.sync(() => {
          releaseNow = next;
        });
      const settlement: RequestSettlement = {
        markPosted: () => {
          pendingPosts += 1;
        },
        settle: () => {
          pendingPosts = Math.max(0, pendingPosts - 1);
          if (borrowExited && pendingPosts === 0) releaseNow();
        },
      };
      return Effect.flatMap(route(mode, claimed, restore), (target) => {
        const exec = borrowTarget(target, use, start, updateConnectionWait);
        if (target.name !== "reader") return restore(exec);
        const tracked = exec.pipe(Effect.provideService(RequestSettlementRef, settlement));
        return restore(
          mode === "shared"
            ? tracked.pipe(Effect.provideService(CancelBeforePrepare, true))
            : tracked,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            borrowExited = true;
            if (pendingPosts === 0) releaseNow();
          }),
        ),
      );
    });

  const borrower: SqlConnection.Borrower = (use) =>
    Effect.withFiber((fiber) => {
      // Started before routing, so lock wait includes waiting for reader admission.
      const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
      if (readers.length === 0 || readerPool.unavailable || !Context.get(fiber.context, ReadOnly)) {
        return borrowWithMode("exclusive", start, use, false);
      }
      // Inspect the SQL before claiming a reader slot: only pure single reads pipeline in shared
      // mode; multi-statement batches, pragmas, DDL, and transaction SQL keep exclusive slots.
      const runSingle = <A>(
        sql: string,
        op: (connection: SqlConnection.Connection) => Effect.Effect<A, SqlError.SqlError>,
      ) => borrowWithMode(isPureStandaloneRead(sql) ? "shared" : "exclusive", start, op, true);
      const routingConnection: SqlConnection.Connection = {
        execute: (sql, params, rowTransform) =>
          runSingle(sql, (connection) => connection.execute(sql, params, rowTransform)),
        executeBatch: (statements) =>
          borrowWithMode(
            "exclusive",
            start,
            (connection) =>
              connection.executeBatch !== undefined
                ? connection.executeBatch(statements)
                : Effect.forEach(statements, ([sql, params]) =>
                    connection.execute(sql, params, undefined),
                  ),
            true,
          ),
        executeRaw: (sql, params) =>
          runSingle(sql, (connection) => connection.executeRaw(sql, params)),
        executeValues: (sql, params) =>
          runSingle(sql, (connection) => connection.executeValues(sql, params)),
        executeValuesUnprepared: (sql, params) =>
          runSingle(sql, (connection) => connection.executeValuesUnprepared(sql, params)),
        executeUnprepared: (sql, params, rowTransform) =>
          runSingle(sql, (connection) => connection.executeUnprepared(sql, params, rowTransform)),
        executeStream: () => Stream.die(new UnsupportedNodeSqliteOperationError()),
      };
      return use(routingConnection);
    });

  const borrowTarget = <A, E, R>(
    target: Target,
    use: (connection: SqlConnection.Connection) => Effect.Effect<A, E, R>,
    start: bigint,
    updateConnectionWait: boolean,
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
          if (updateConnectionWait && fiber.getRef(References.TracerTimingEnabled)) {
            const span = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
            if (span?._tag === "Span" && span.status._tag === "Started") {
              span.attribute(
                "db.client.connection.wait_time_ms",
                Number(clock.currentTimeNanosUnsafe() - span.status.startTime) / 1e6,
              );
            }
          }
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
      return target.lock === undefined
        ? useOwnedConnection
        : target.lock.withPermits(1)(useOwnedConnection);
    });
  const claimedUntilScopeCloses = (release: () => void) =>
    Effect.withFiber((fiber) =>
      Scope.addFinalizer(Context.getUnsafe(fiber.context, Scope.Scope), Effect.sync(release)),
    );
  // Started before routing, so lock wait includes waiting for reader admission.
  const transactionAcquirer = Effect.uninterruptibleMask((maskRestore) =>
    Effect.withFiber((fiber) => {
      const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
      const pending = fiber.getRef(TransactionAcquire);
      const restore = pending?.restore ?? maskRestore;
      return Effect.flatMap(route("exclusive", claimedUntilScopeCloses, restore), (target) => {
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        const clock = fiber.getRef(Clock.Clock);
        const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
        const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
        const lock = target.lock!;
        const acquire = Effect.tap(restore(lock.take(1)), () => {
          if (target.name === "writer") activeWriter = owner;
          if (pending !== undefined) {
            pending.acquired = acquired(target, clock, start);
            pending.ownerAtWaitStart = ownerAtWaitStart;
          }
          return Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              if (target.name === "writer" && activeWriter === owner) activeWriter = undefined;
            }).pipe(Effect.andThen(lock.release(1))),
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
    begin: (conn, statement) =>
      Effect.withFiber((fiber) => {
        const transaction = fiber.getRef(TransactionAcquire);
        const begin = statement ?? (options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE");
        // A statement the caller chose runs when it is called.
        const defer = statement === undefined ? deferredBegins.get(conn) : undefined;
        return defer === undefined
          ? Effect.asVoid(conn.executeUnprepared(begin, [], undefined))
          : defer(begin, (error) => {
              if (transaction !== undefined) transaction.beginError = error;
            });
      }),
    onCommitFailure: (conn) => Effect.asVoid(conn.executeUnprepared("ROLLBACK", [], undefined)),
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
          beginError?: SqlError.SqlError;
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
          withTransaction(body).pipe(
            // The body can meet a failed BEGIN as its first statement's error and map or hide it.
            // Callers retry on the BEGIN error itself.
            Effect.catchCause((cause) =>
              pending.beginError === undefined
                ? Effect.failCause(cause)
                : Effect.fail(pending.beginError),
            ),
            Effect.provideService(TransactionAcquire, pending),
          ),
        );
      }),
  });
});

export const layer = (
  config: SqliteClientConfig,
): Layer.Layer<Client.SqlClient, SqlError.SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));

// Node ships these methods ahead of the SQLite types used by this package.
type SnapshotDatabase = NodeSqlite.DatabaseSync & {
  serialize(): Uint8Array;
  deserialize(data: Uint8Array): void;
};
const supportsSnapshots = (db: NodeSqlite.DatabaseSync): db is SnapshotDatabase =>
  "serialize" in db &&
  typeof db.serialize === "function" &&
  "deserialize" in db &&
  typeof db.deserialize === "function";

/**
 * Each scope gets a private database. Setup runs on every connection, including
 * restored ones, so it must be safe to repeat. Only seed data common to all
 * scopes belongs in the snapshot. Apply per-test writes after setup.
 */
export const layerMemory = <E, R>(setup: Layer.Layer<never, E, R>) => {
  let image: Uint8Array | undefined;
  return Layer.suspend(() => {
    let fresh: SnapshotDatabase | undefined;
    const open = make({ filename: ":memory:" }, (db) => {
      if (!supportsSnapshots(db)) return;
      if (image) db.deserialize(image);
      else fresh = db;
    });
    const client = Layer.effect(Client.SqlClient, open).pipe(Layer.provide(Reactivity.layer));
    // Always reapply connection-local pragmas before exposing the client.
    return Layer.provideMerge(setup, client).pipe(
      Layer.tap(() =>
        Effect.sync(() => {
          if (fresh) image ??= fresh.serialize();
        }),
      ),
    );
  });
};
