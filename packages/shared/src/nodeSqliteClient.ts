// @effect-diagnostics-next-line nodeBuiltinImport:off -- Checks the WAL file size synchronously outside Effect before lazily spawning the checkpoint worker.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeV8 from "node:v8";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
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
  /** Maximum lazy reader workers when `readerWorker` is enabled. Defaults to `READER_POOL_SIZE`. */
  readonly readerPoolSize?: number | undefined;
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
const LARGE_BINDING_SIZE = 8 * 1024;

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
// Bounds per-connection prepared statements while keeping workerData.prepareCacheSize stable.
const WORKER_PREPARE_CACHE_CAP = 48;
const WORKER_SHRINK_IDLE_MS = 12_000;
const WORKER_COMPACT_QUERY_THRESHOLD = 8;
const WORKER_COMPACT_HEAP_THRESHOLD_BYTES = 4 * 1024 * 1024;
const WRITER_IDLE_CHECKPOINT_MIN_WAL_BYTES = 64 * 1024;
const WRITER_IDLE_TRUNCATE_MIN_WAL_BYTES = 4 * 1024 * 1024;
const MULTI_PRAGMA_BATCH_PATTERN = /^\s*(?:PRAGMA\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*[^;]+;\s*){2,}$/i;
const IDLE_SHRINK_EXEMPT_SQL_PATTERN = /^\s*PRAGMA\s+(?:freelist_count|shrink_memory)\s*;?\s*$/i;
const SHRINK_MEMORY_SQL_PATTERN = /^\s*PRAGMA\s+shrink_memory\s*;?\s*$/i;

const activeWriterCompactors = new Set<() => void>();
const activeIdleReaderReapers = new Set<() => void>();

/**
 * Triggers best-effort idle compaction on idle SQLite writer workers and reaps idle
 * SQLite reader workers so post-burst page caches and V8 isolates return to the OS.
 */
export const compactActiveSqliteWriters = (): void => {
  for (const compact of activeWriterCompactors) {
    try {
      compact();
    } catch {}
  }
  for (const reap of activeIdleReaderReapers) {
    try {
      reap();
    } catch {}
  }
};

let exposeGcAttempted = false;
const ensureExposeGcFlag = (): void => {
  if (exposeGcAttempted) return;
  exposeGcAttempted = true;
  try {
    NodeV8.setFlagsFromString("--expose_gc");
  } catch {
    // Non-V8 or restricted runtimes skip explicit idle worker heap compaction.
  }
};

const isMultiPragmaBatch = (sql: string, params: ReadonlyArray<unknown>): boolean =>
  params.length === 0 && MULTI_PRAGMA_BATCH_PATTERN.test(sql);

// Inline worker source also runs in bundles and single-executable builds without module files.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const v8 = require("node:v8");
const describe = (error) => ({
  message: String(error && error.message ? error.message : error),
  code: error && error.code,
  errcode: error && error.errcode,
  errstr: error && error.errstr,
});
const maxPreparedStatements = Math.min(workerData.prepareCacheSize, ${WORKER_PREPARE_CACHE_CAP});
const multiPragmaBatchPattern = ${MULTI_PRAGMA_BATCH_PATTERN};
const idleShrinkExemptPattern = ${IDLE_SHRINK_EXEMPT_SQL_PATTERN};
const shrinkMemoryPattern = ${SHRINK_MEMORY_SQL_PATTERN};
let db;
let shrinkTimer;
let queriesSinceCompact = 0;
const statements = new Map();
const runWorkerForceGc = () => {
  try {
    try {
      v8.setFlagsFromString("--expose_gc");
    } catch {}
    const gcFn = typeof globalThis.gc === "function" ? globalThis.gc : undefined;
    if (gcFn === undefined) return;
    try {
      gcFn({ type: "major", execution: "sync", flavor: "last-resort" });
    } catch {
      gcFn();
    }
  } catch {}
};
const compactWorkerHeap = () => {
  try {
    const gcFn = typeof globalThis.gc === "function" ? globalThis.gc : undefined;
    if (gcFn === undefined) return;
    const heapTotal = v8.getHeapStatistics().total_heap_size;
    if (
      queriesSinceCompact < ${WORKER_COMPACT_QUERY_THRESHOLD} &&
      heapTotal < ${WORKER_COMPACT_HEAP_THRESHOLD_BYTES}
    ) {
      return;
    }
    queriesSinceCompact = 0;
    runWorkerForceGc();
  } catch {}
};
const scheduleShrink = () => {
  clearTimeout(shrinkTimer);
  if (db === undefined) return;
  shrinkTimer = setTimeout(() => {
    shrinkTimer = undefined;
    try {
      if (db !== undefined && !db.isTransaction) {
        compactWorkerHeap();
        db.exec("PRAGMA shrink_memory;");
      }
    } catch {}
  }, ${WORKER_SHRINK_IDLE_MS});
  shrinkTimer.unref();
};
try {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  const next = new DatabaseSync(workerData.filename, {
    readOnly: workerData.readOnly,
    allowExtension: workerData.allowExtension,
  });
  next.exec(
    "PRAGMA busy_timeout = 5000; PRAGMA cache_size = " +
      (workerData.readOnly ? "-2000" : "-4000") +
      "; PRAGMA mmap_size = 0;",
  );
  // Reads the header, so a file that is not a database fails here rather than on first use.
  const mode = String(next.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  // Without WAL a reader's shared lock blocks the writer's commits, so refuse.
  if (workerData.requireWal && mode !== "wal") {
    throw Object.assign(new Error("database uses journal_mode " + mode + ", not wal"), { code: ${JSON.stringify(NOT_WAL)} });
  }
  const sqliteVersion = workerData.readOnly
    ? undefined
    : String(next.prepare("SELECT sqlite_version() AS version").get().version);
  db = next;
  parentPort.postMessage({ type: "ready", sqliteVersion });
} catch (error) {
  parentPort.postMessage({ type: "unavailable", ...describe(error) });
}
const prepare = (sql, cached) => {
  if (!cached) return db.prepare(sql);
  let statement = statements.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    if (statements.size >= maxPreparedStatements) statements.delete(statements.keys().next().value);
  } else {
    statements.delete(sql);
  }
  statements.set(sql, statement);
  return statement;
};
parentPort.on("message", (request) => {
  if (request.type === "close") {
    clearTimeout(shrinkTimer);
    shrinkTimer = undefined;
    // Closing lets SQLite checkpoint and remove the WAL, which terminating would skip.
    try {
      if (db !== undefined) db.close();
    } catch {}
    parentPort.close();
    return;
  }
  if (request.type === "idleCompact") {
    clearTimeout(shrinkTimer);
    shrinkTimer = undefined;
    try {
      if (db !== undefined && !db.isTransaction) {
        queriesSinceCompact = 0;
        db.exec("PRAGMA shrink_memory;");
        if (!workerData.readOnly) {
          let walBytes = 0;
          try {
            walBytes = fs.statSync(workerData.filename + "-wal").size;
          } catch {}
          if (walBytes > ${WRITER_IDLE_TRUNCATE_MIN_WAL_BYTES}) {
            try {
              db.exec("PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);");
            } catch {}
            try {
              db.exec("PRAGMA busy_timeout = 5000; PRAGMA shrink_memory;");
            } catch {}
          } else if (walBytes > ${WRITER_IDLE_CHECKPOINT_MIN_WAL_BYTES}) {
            try {
              db.exec("PRAGMA wal_checkpoint(PASSIVE); PRAGMA shrink_memory;");
            } catch {}
          }
        }
        runWorkerForceGc();
      }
    } catch {}
    return;
  }
  const { id, sql, params, cached, values, raw, safeIntegers, received, savepoints } = request;
  const skipShrinkSchedule =
    params.length === 0 && savepoints.length === 0 && idleShrinkExemptPattern.test(sql);
  if (!skipShrinkSchedule || shrinkMemoryPattern.test(sql)) {
    clearTimeout(shrinkTimer);
    shrinkTimer = undefined;
  }
  let operation = "open";
  let iterator;
  try {
    if (db === undefined) throw new Error("database connection is unavailable");
    operation = "execute";
    for (const savepoint of savepoints) db.exec(savepoint);
    if (!raw && params.length === 0 && multiPragmaBatchPattern.test(sql)) {
      db.exec(sql);
      parentPort.postMessage({ id, rows: [] });
      if (!skipShrinkSchedule) {
        queriesSinceCompact += 1;
        if (!db.isTransaction) scheduleShrink();
      }
      return;
    }
    operation = "prepare";
    const statement = prepare(sql, cached);
    operation = "execute";
    statement.setReadBigInts(safeIntegers);
    if (statement.columns().length > 0) {
      statement.setReturnArrays(values);
      let rows = [];
      let bytes = 0;
      let pendingBatch = false;
      iterator = statement.iterate(...params);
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
          Atomics.store(received, 0, 0);
          parentPort.postMessage({ id, rows, more: true });
          rows = [];
          bytes = 0;
          pendingBatch = true;
        }
        rows.push(row);
        bytes += rowBytes;
      }
      if (pendingBatch) Atomics.wait(received, 0, 0);
      parentPort.postMessage({ id, rows });
    } else {
      // A discarded result is read as BigInt: see the same line in the in-process client.
      if (!raw) statement.setReadBigInts(true);
      const result = statement.run(...params);
      parentPort.postMessage({ id, rows: raw ? result : [] });
    }
    if (!skipShrinkSchedule) {
      queriesSinceCompact += 1;
      if (!db.isTransaction) scheduleShrink();
    }
  } catch (error) {
    // A step that throws leaves its statement active; an active write blocks every later COMMIT.
    try {
      iterator?.return();
    } catch {}
    // A failed iterator can report its previous SQLite error when the statement is reused.
    statements.delete(sql);
    parentPort.postMessage({ id, error: { operation, ...describe(error) } });
  }
});
`;

interface WorkerRequest {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
  readonly values: boolean;
  readonly raw: boolean;
}

interface WorkerFailure {
  readonly message: string;
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
}

type WorkerStartup =
  | { readonly type: "ready"; readonly sqliteVersion?: string | undefined }
  | ({ readonly type: "unavailable" } & WorkerFailure);

type WorkerReply =
  | { readonly id: number; readonly rows: ReadonlyArray<any>; readonly more?: boolean }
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
const endsReadTransaction = (sql: string) => /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql);

// WAL readers run concurrently; one worker serialized every read behind the slowest transaction.
const READER_POOL_SIZE = 4;
const READER_PRIMARY_IDLE_TTL_MS = 12_000;
const READER_OVERFLOW_IDLE_TTL_MS = 5_000;
const WORKER_GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;
const READER_STARTUP_TIMEOUT = Duration.seconds(10);
const READER_RETRY_DELAY = Duration.seconds(1);
const READER_RETRY_MAX_DELAY = Duration.minutes(1);

// Bind transactions to one worker; fail after its exit instead of resuming outside the transaction on a replacement.
const makeWorkerConnection = Effect.fnUntraced(function* (options: {
  readonly filename: string;
  readonly role: "reader" | "writer";
  readonly readOnly: boolean;
  readonly idleTtlMs?: number | undefined;
  readonly onReply?: () => void;
}) {
  const label = options.role === "reader" ? "Database reader" : "Database writer";
  const readOnly = options.readOnly;
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: Connection;
        readonly started: Promise<WorkerStartup>;
        readonly isReady: () => boolean;
        readonly pendingCount: () => number;
        readonly closeGracefully: () => void;
      }
    | undefined;
  let sqliteVersionValue: string | undefined;
  let claimed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let nextRequestId = 0;
  // Materialize nested savepoints with the next statement; empty jobs need no worker round trip.
  const pendingSavepoints: string[] = [];
  // A replacement writer would lose the pragmas callers set on it, such as foreign_keys.
  let writerStopped: string | undefined;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const reapIdle = () => {
    if (claimed || current === undefined || !current.isReady() || current.pendingCount() > 0) {
      return;
    }
    clearIdleTimer();
    const closing = current;
    current = undefined;
    closing.closeGracefully();
  };

  const scheduleIdleReap = () => {
    clearIdleTimer();
    if (
      options.idleTtlMs === undefined ||
      claimed ||
      current === undefined ||
      current.pendingCount() > 0
    ) {
      return;
    }
    // @effect-diagnostics-next-line globalTimers:off -- Unref'd worker idle reaper runs outside an Effect fiber.
    idleTimer = setTimeout(reapIdle, options.idleTtlMs);
    idleTimer.unref();
  };

  const start = () => {
    ensureExposeGcFlag();
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      resourceLimits: {
        maxYoungGenerationSizeMb: options.role === "reader" ? 2 : 4,
        maxOldGenerationSizeMb: options.role === "reader" ? 16 : 32,
      },
      workerData: {
        filename: options.filename,
        readOnly,
        requireWal: options.role === "reader",
        allowExtension: false,
        prepareCacheSize: 200,
      },
    });
    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let stoppedMessage: string | undefined;
    let ready = false;
    let reaping = false;
    const pending = new Map<
      number,
      {
        readonly endsTransaction: boolean;
        readonly received: Int32Array;
        readonly rows: Array<unknown>;
        readonly resume: (reply: WorkerReply) => void;
      }
    >();
    const stop = (message: string) => {
      if (reaping) return;
      stoppedMessage = message;
      if (options.role === "writer") writerStopped = message;
      announce({ type: "unavailable", message });
      if (current?.worker === worker) {
        current = undefined;
        clearIdleTimer();
      }
      for (const [id, request] of pending) {
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
    };
    const closeGracefully = () => {
      reaping = true;
      stoppedMessage = `${label} closed while idle`;
      announce({ type: "unavailable", message: stoppedMessage });
      // @effect-diagnostics-next-line globalTimers:off -- Fallback terminate guard for a closing idle worker.
      const killTimer = setTimeout(() => void worker.terminate(), WORKER_GRACEFUL_CLOSE_TIMEOUT_MS);
      killTimer.unref();
      worker.once("exit", () => clearTimeout(killTimer));
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      worker.postMessage({ type: "close" });
    };
    worker.on("message", (reply: WorkerReply | WorkerStartup) => {
      if ("type" in reply) {
        if (reply.type === "ready") {
          ready = true;
          if (typeof reply.sqliteVersion === "string") {
            sqliteVersionValue = reply.sqliteVersion;
          }
        }
        announce(reply);
        if (pending.size === 0) {
          worker.unref();
          if (current?.worker === worker) scheduleIdleReap();
        }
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
      if (pending.size === 0) {
        worker.unref();
        if (current?.worker === worker) scheduleIdleReap();
      }
      options.onReply?.();
      if ("rows" in reply && request.rows.length > 0) {
        for (const row of reply.rows) request.rows.push(row);
        request.resume({ id: reply.id, rows: request.rows });
      } else {
        request.resume(reply);
      }
    });
    worker.on("error", (cause) => stop(`${label} failed: ${cause.message}`));
    worker.on("exit", (code) => stop(`${label} exited with code ${code}`));

    const request = (input: WorkerRequest) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        // A COMMIT that never reached a writer must fail; only its ROLLBACK is moot.
        const endsTransaction = readOnly
          ? endsReadTransaction(input.sql)
          : /^\s*ROLLBACK\b/i.test(input.sql);
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const reply = Effect.callback<ReadonlyArray<any>, SqlError>((resume) => {
          const id = nextRequestId++;
          const received = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
          pending.set(id, {
            endsTransaction,
            received,
            rows: [],
            resume: (reply) =>
              resume(
                "rows" in reply
                  ? Effect.succeed(reply.rows)
                  : Effect.fail(failedWith(reply.error, reply.error.operation)),
              ),
          });
          if (pending.size === 1) {
            clearIdleTimer();
            worker.ref();
          }
          const cached = input.cached && !hasLargeBinding(input.params);
          const message = {
            id,
            safeIntegers,
            ...input,
            cached,
            received,
            savepoints: [...pendingSavepoints],
          };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          worker.postMessage(message);
          // An unsent savepoint must stay queued, or its rollback would target an older sibling's.
          pendingSavepoints.length = 0;
        });
        // A posted write runs to the end, as it did on the event loop; the caller and its lock
        // must not move on while the worker is still applying it. Reads stay cancellable.
        return options.role === "writer" ? Effect.uninterruptible(reply) : reply;
      });

    const connection = identity<Connection>({
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const statement = readOnly && /^\s*BEGIN\b/i.test(sql) ? "BEGIN" : sql;
        const effect = Effect.suspend(() => {
          if (!readOnly && /^SAVEPOINT effect_sql_\d+$/.test(statement)) {
            pendingSavepoints.push(statement);
            return Effect.succeed([]);
          }
          const rollback = /^ROLLBACK TO SAVEPOINT (effect_sql_\d+)$/.exec(statement);
          if (rollback !== null) {
            const pending = pendingSavepoints.lastIndexOf(`SAVEPOINT ${rollback[1]}`);
            if (pending !== -1) {
              pendingSavepoints.splice(pending);
              return Effect.succeed([]);
            }
          }
          if (statement === "COMMIT" || statement === "ROLLBACK") pendingSavepoints.length = 0;
          return request({
            sql: statement,
            params: params ?? [],
            cached: false,
            values: false,
            raw: false,
          });
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    current = {
      worker,
      connection,
      started,
      isReady: () => ready,
      pendingCount: () => pending.size,
      closeGracefully,
    };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      clearIdleTimer();
      const open = current;
      current = undefined;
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
      current = undefined;
      clearIdleTimer();
    }
    void worker.terminate();
  };

  const acquire = Effect.suspend((): Effect.Effect<Connection, SqlError> => {
    if (current === undefined && writerStopped !== undefined) {
      return Effect.fail(failedWith({ message: writerStopped }, "execute"));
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

  return {
    acquire,
    onClaimed: () => {
      claimed = true;
      clearIdleTimer();
    },
    onReleased: () => {
      claimed = false;
      scheduleIdleReap();
    },
    idleCompact: () => {
      if (claimed || current === undefined || current.pendingCount() > 0) return;
      try {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        current.worker.postMessage({ type: "idleCompact" });
      } catch {}
    },
    reapIdle,
    sqliteVersion: () => sqliteVersionValue,
  };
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
const makeReader = Effect.fnUntraced(function* (
  filename: string,
  pool: { unavailable: boolean },
  slotIndex: number,
) {
  const worker = yield* makeWorkerConnection({
    filename,
    role: "reader",
    readOnly: true,
    idleTtlMs: slotIndex === 0 ? READER_PRIMARY_IDLE_TTL_MS : READER_OVERFLOW_IDLE_TTL_MS,
  });
  activeIdleReaderReapers.add(worker.reapIdle);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      activeIdleReaderReapers.delete(worker.reapIdle);
    }),
  );
  const acquire = worker.acquire;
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

  return {
    onClaimed: worker.onClaimed,
    onReleased: worker.onReleased,
    acquire: Effect.suspend((): Effect.Effect<Connection | undefined> =>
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
    ),
  };
});

// A checkpoint copies WAL pages into the database and syncs it. On the writer's thread every
// write would wait for that sync, so a second connection checkpoints beside the writes.
const CHECKPOINT_FRAMES = 1000;
const CHECKPOINT_IDLE_MS = 100;
const CHECKPOINT_IDLE_REAP_MS = 3_500;
const CHECKPOINT_SPAWN_WAL_BYTES = 256 * 1024;
// If checkpoints fall behind constant writes, the writer checkpoints itself, delaying writes only.
const WRITER_BACKSTOP_FRAMES = 10_000;

const CHECKPOINT_TRUNCATE_WAL_BYTES = 256 * 1024;
const CHECKPOINT_JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;

const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
let db;
let frames;
let passive;
let truncate;
let idle;
let truncateRetries = 0;
const walPath = workerData.filename + "-wal";
const check = (force) => {
  if (db === undefined) {
    db = new DatabaseSync(workerData.filename);
    // macOS requires F_FULLFSYNC to flush the drive cache.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA cache_size = -2000; PRAGMA mmap_size = 0; PRAGMA checkpoint_fullfsync = ON; PRAGMA journal_size_limit = ${CHECKPOINT_JOURNAL_SIZE_LIMIT_BYTES};");
    frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
    passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
    truncate = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  const before = frames.get();
  let state = before;
  if (state.log - state.checkpointed >= workerData.frames || (force && state.log > state.checkpointed)) {
    passive.get();
    try {
      db.exec("PRAGMA shrink_memory;");
    } catch {}
    state = frames.get();
  }
  let scheduledTruncateRetry = false;
  if (force && state.log > 0 && state.log === state.checkpointed) {
    let walSize = 0;
    try {
      walSize = fs.statSync(walPath).size;
    } catch {}
    if (walSize >= ${CHECKPOINT_TRUNCATE_WAL_BYTES}) {
      let busy = 0;
      try {
        db.exec("PRAGMA busy_timeout = 0;");
        const res = truncate.get();
        busy = res && typeof res.busy === "number" ? res.busy : 0;
      } catch {} finally {
        try {
          db.exec("PRAGMA busy_timeout = 5000; PRAGMA shrink_memory;");
        } catch {}
      }
      state = frames.get();
      if (busy !== 0 && state.log > 0 && truncateRetries < 2) {
        truncateRetries += 1;
        scheduledTruncateRetry = true;
        clearTimeout(idle);
        idle = setTimeout(() => run(true), 500);
      } else {
        truncateRetries = 0;
      }
    }
  }
  // The WAL restarts only once every frame is checkpointed, so catch up when writes pause.
  // A reader pinning the WAL stops progress; the next write retries instead of a timer loop.
  const progressed = !force || state.checkpointed > before.checkpointed;
  if (!scheduledTruncateRetry && state.log > state.checkpointed && progressed) {
    idle = setTimeout(() => run(true), workerData.idleMs);
  }
  parentPort.postMessage({ type: "checked", log: state.log, checkpointed: state.checkpointed });
  if (!scheduledTruncateRetry && !force && state.log > 0 && state.log === state.checkpointed) {
    let walSize = 0;
    try {
      walSize = fs.statSync(walPath).size;
    } catch {}
    if (walSize >= ${CHECKPOINT_TRUNCATE_WAL_BYTES}) {
      idle = setTimeout(() => run(true), workerData.idleMs);
    }
  }
};
const run = (force) => {
  clearTimeout(idle);
  try {
    check(force);
  } catch (error) {
    parentPort.postMessage({ type: "failed", message: String(error && error.message ? error.message : error) });
  }
};
parentPort.on("message", (message) => {
  if (message && message.type === "close") {
    clearTimeout(idle);
    try {
      if (db !== undefined) db.close();
    } catch {}
    parentPort.close();
    return;
  }
  truncateRetries = 0;
  run(false);
});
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
// Spawns the checkpoint worker lazily only when the WAL grows past CHECKPOINT_SPAWN_WAL_BYTES,
// and reaps it after CHECKPOINT_IDLE_REAP_MS of inactivity.
const startCheckpointWorker = Effect.fnUntraced(function* (
  filename: string,
  detectedSqliteVersion?: string | undefined,
) {
  const warn = (reason: string) =>
    Effect.logWarning("SQLite checkpoint worker unavailable; the writer checkpoints its own WAL", {
      reason,
    });
  const version = detectedSqliteVersion ?? sqliteVersion();
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // Older SQLite treats NOOP as PASSIVE, so counting frames would checkpoint on every write.
  if (major < 3 || (major === 3 && minor < 51)) {
    yield* warn(`SQLite ${version} has no NOOP checkpoint`);
    return undefined;
  }
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let active:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly closeGracefully: () => void;
      }
    | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let closed = false;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const reapIdle = () => {
    idleTimer = undefined;
    const current = active;
    if (current === undefined) return;
    active = undefined;
    current.closeGracefully();
  };

  const armIdleReap = () => {
    clearIdleTimer();
    if (active === undefined || stopped || closed) return;
    // @effect-diagnostics-next-line globalTimers:off -- Unref'd checkpoint worker idle reaper runs outside an Effect fiber.
    idleTimer = setTimeout(reapIdle, CHECKPOINT_IDLE_REAP_MS);
    idleTimer.unref();
  };

  const ensureWorker = (): NodeWorkerThreads.Worker | undefined => {
    if (active !== undefined) return active.worker;
    if (stopped || closed) return undefined;
    const started = Result.try(
      () =>
        new NodeWorkerThreads.Worker(checkpointWorkerSource, {
          eval: true,
          resourceLimits: { maxYoungGenerationSizeMb: 2, maxOldGenerationSizeMb: 16 },
          workerData: { filename, frames: CHECKPOINT_FRAMES, idleMs: CHECKPOINT_IDLE_MS },
        }),
    );
    if (Result.isFailure(started)) {
      stopped = true;
      runFork(warn(String(started.failure)));
      return undefined;
    }
    const worker = started.success;
    worker.unref();
    let reaped = false;
    const stop = (reason: string) => {
      if (reaped || stopped || closed) return;
      stopped = true;
      clearIdleTimer();
      if (active?.worker === worker) active = undefined;
      void worker.terminate();
      runFork(warn(reason));
    };
    const closeGracefully = () => {
      reaped = true;
      // @effect-diagnostics-next-line globalTimers:off -- Fallback terminate guard for a closing checkpoint worker.
      const killTimer = setTimeout(() => void worker.terminate(), WORKER_GRACEFUL_CLOSE_TIMEOUT_MS);
      killTimer.unref();
      worker.once("exit", () => clearTimeout(killTimer));
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      worker.postMessage({ type: "close" });
    };
    worker.on("message", (message: { readonly type?: unknown; readonly message?: unknown }) => {
      if (message?.type === "failed") {
        stop(String(message.message));
        return;
      }
      if (active?.worker === worker) armIdleReap();
    });
    worker.on("error", (cause) => stop(cause.message));
    worker.on("exit", (code) => stop(`exited with code ${code}`));
    active = { worker, closeGracefully };
    return worker;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      closed = true;
      clearIdleTimer();
      const current = active;
      active = undefined;
      if (current === undefined) return Promise.resolve(0);
      return current.worker.terminate();
    }),
  );

  const walPath = `${filename}-wal`;
  let scheduled = false;
  return () => {
    if (stopped || closed || scheduled) return;
    scheduled = true;
    // One check per event-loop turn is enough, however many statements finished in it.
    setImmediate(() => {
      scheduled = false;
      if (stopped || closed) return;
      let target = active?.worker;
      if (target === undefined) {
        let walBytes = 0;
        try {
          walBytes = NodeFS.statSync(walPath).size;
        } catch {
          return;
        }
        if (walBytes < CHECKPOINT_SPAWN_WAL_BYTES) return;
        target = ensureWorker();
        if (target === undefined) return;
      }
      armIdleReap();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      target.postMessage(0);
    });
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
      try: () => {
        const database = new NodeSqlite.DatabaseSync(options.filename, {
          readOnly: options.readonly ?? false,
          allowExtension: false,
        });
        if (isFileDatabase) {
          database.exec("PRAGMA cache_size = -2000; PRAGMA mmap_size = 0;");
        }
        return database;
      },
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
    const statementReaderCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const hasRows = (statement: NodeSqlite.StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0;
      statementReaderCache.set(statement, value);
      return value;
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
      capacity: WORKER_PREPARE_CACHE_CAP,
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

    const execMultiPragmaBatch = (sql: string) =>
      Effect.try({
        try: () => {
          db.exec(sql);
          return [] as ReadonlyArray<any>;
        },
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to execute statement", "execute"),
          }),
      });

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      !raw && isMultiPragmaBatch(sql, params)
        ? execMultiPragmaBatch(sql)
        : Effect.flatMap(statementFor(sql, params), (statement) =>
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
        const resolvedParams = params ?? [];
        const effect = isMultiPragmaBatch(sql, resolvedParams)
          ? execMultiPragmaBatch(sql)
          : prepare(sql).pipe(
              Effect.flatMap((statement) => runStatement(statement, resolvedParams)),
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
  const writerWorkerHandle = writerWorker
    ? yield* makeWorkerConnection({
        filename: options.filename,
        role: "writer",
        readOnly: options.readonly ?? false,
        onReply: () => checkpointAfterWrite?.(),
      })
    : undefined;
  if (writerWorkerHandle !== undefined && options.readonly !== true) {
    const compactWriter = writerWorkerHandle.idleCompact;
    activeWriterCompactors.add(compactWriter);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activeWriterCompactors.delete(compactWriter);
      }),
    );
  }
  const writerConnection: Effect.Effect<Connection, SqlError> =
    writerWorkerHandle !== undefined
      ? writerWorkerHandle.acquire
      : Effect.succeed(yield* makeConnection);
  // Opening now fails the layer for a file that is not a database, not its first query.
  const opened = yield* writerConnection;
  // Started after the writer, so it stops first and the writer's close can checkpoint.
  if (writerWorker && options.readonly !== true) {
    checkpointAfterWrite = yield* startCheckpointWorker(
      options.filename,
      writerWorkerHandle?.sqliteVersion(),
    );
    if (checkpointAfterWrite !== undefined) {
      yield* opened.executeUnprepared(
        `PRAGMA wal_autocheckpoint = ${WRITER_BACKSTOP_FRAMES}`,
        [],
        undefined,
      );
    }
  }
  const readerPool = { unavailable: false };
  const readerPoolSize = Math.max(1, Math.floor(options.readerPoolSize ?? READER_POOL_SIZE));
  const readers =
    options.readerWorker && isFileDatabase
      ? yield* Effect.forEach(Array.from({ length: readerPoolSize }), (_, slotIndex) =>
          Effect.map(
            Effect.all([makeReader(options.filename, readerPool, slotIndex), Semaphore.make(1)]),
            ([reader, lock]) => ({
              acquire: reader.acquire,
              onClaimed: reader.onClaimed,
              onReleased: reader.onReleased,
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
          reader.onClaimed();
          const release = Effect.andThen(
            Effect.sync(() => {
              reader.claimed = false;
              reader.onReleased();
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
        return Effect.flatMap(route(claimed, restore), (target) =>
          restore(borrowTarget(target, use, start)),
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
      return Effect.flatMap(route(claimedUntilScopeCloses, restore), (target) => {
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
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
  });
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
