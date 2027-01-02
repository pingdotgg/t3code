// oxlint-disable-next-line effecttsgo/node-builtin-import -- flushSync must write before the process exits.
import * as NodeFS from "node:fs";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as ExitRuntime from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Tracer from "effect/Tracer";
import * as OtlpResource from "effect/observability/OtlpResource";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";

import { makeAsyncRotatingFileSink } from "./logging.ts";
import { keepRoutineSample, ROUTINE_ATTRIBUTE, SLOW_ROUTINE_SPAN_NANOS } from "./routineSpan.ts";

export const OtlpProtocol = Schema.Literals(["http/json", "http/protobuf"]);
export type OtlpProtocol = typeof OtlpProtocol.Type;
export const layerOtlpSerialization = (protocol: OtlpProtocol) =>
  protocol === "http/protobuf" ? OtlpSerialization.layerProtobuf : OtlpSerialization.layerJson;

export interface SignalExport {
  readonly protocol: OtlpProtocol;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly exportIntervalMs: number;
}

/**
 * `process.runtime.*` resource attributes for a Node process, matching the
 * OpenTelemetry Node process detector. Electron embeds Node, so an Electron
 * process reports Node and names Electron in the description.
 */
export const nodeProcessRuntimeAttributes = (): Record<string, string> => ({
  "process.runtime.name": "nodejs",
  "process.runtime.version": process.versions.node,
  "process.runtime.description": process.versions.electron
    ? `Electron ${process.versions.electron}`
    : "Node.js",
});
let generatedServiceInstanceId: string | undefined;

/**
 * `service.instance.id` shared by every resource this process exports. Effect lets code
 * attributes beat `OTEL_RESOURCE_ATTRIBUTES`, so callers pass the operator's in to keep it winning.
 */
export const processServiceInstanceId = (
  operatorAttributes: Readonly<Record<string, string>> = {},
): string => {
  if (operatorAttributes["service.instance.id"]) return operatorAttributes["service.instance.id"];
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- Resources are built synchronously, outside any Effect.
  generatedServiceInstanceId ??= crypto.randomUUID();
  return generatedServiceInstanceId;
};

export const DEFAULT_SIGNAL_EXPORT: SignalExport = {
  protocol: "http/json",
  headers: undefined,
  exportIntervalMs: 10_000,
};

const FLUSH_BUFFER_THRESHOLD = 256;

export type TraceAttributes = Readonly<Record<string, unknown>>;

export interface TraceRecordEvent {
  readonly name: string;
  readonly timeUnixNano: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

export interface TraceRecordLink {
  readonly traceId: string;
  readonly spanId: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

interface BaseTraceRecord {
  readonly name: string;
  readonly kind: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly sampled: boolean;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly durationMs: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: ReadonlyArray<TraceRecordEvent>;
  readonly links: ReadonlyArray<TraceRecordLink>;
}

export interface EffectTraceRecord extends BaseTraceRecord {
  readonly type: "effect-span";
  readonly exit:
    | {
        readonly _tag: "Success";
      }
    | {
        readonly _tag: "Interrupted";
        readonly cause: string;
      }
    | {
        readonly _tag: "Failure";
        readonly cause: string;
      };
}

export interface OtlpTraceRecord extends BaseTraceRecord {
  readonly type: "otlp-span";
  readonly resourceAttributes: Readonly<Record<string, unknown>>;
  readonly scope: Readonly<{
    readonly name?: string;
    readonly version?: string;
    readonly attributes: Readonly<Record<string, unknown>>;
  }>;
  readonly status?:
    | {
        readonly code?: string;
        readonly message?: string;
      }
    | undefined;
}

export type TraceRecord = EffectTraceRecord | OtlpTraceRecord;

function isStructuralTag(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z][A-Za-z0-9._:/-]*$/.test(value)
  );
}

export function errorTag(error: unknown): string {
  try {
    if (typeof error === "object" && error !== null && "_tag" in error) {
      return isStructuralTag(error._tag) ? error._tag : "TaggedError";
    }
    if (error instanceof Error) {
      return isStructuralTag(error.name) ? error.name : "Error";
    }
  } catch {
    return "UnknownError";
  }
  return typeof error;
}

export function causeErrorTag(cause: Cause.Cause<unknown>): string {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) {
    return errorTag(failure.value);
  }
  return cause.reasons[0]?._tag ?? "Empty";
}

export interface TraceSinkOptions {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly batchWindowMs: number;
  readonly onFlush?: (stats: TraceSinkFlushStats) => Effect.Effect<void>;
}

export interface TraceSinkFlushStats {
  readonly logicalWriteBytes: number;
  readonly count: number;
  readonly durationMs: number;
}

export interface TraceSink {
  readonly filePath: string;
  push: (record: TraceRecord) => void;
  flush: Effect.Effect<void>;
  /** Appends buffered records synchronously, for process exit where async writes never land. */
  flushSync: () => void;
  close: () => Effect.Effect<void>;
}

export interface LocalFileTracerOptions extends TraceSinkOptions {
  readonly sampleRoutineSpans?: boolean;
  readonly delegate?: Tracer.Tracer;
  readonly sink?: TraceSink;
}

type OtlpSpan = OtlpTracer.ScopeSpan["spans"][number];
type OtlpSpanEvent = OtlpSpan["events"][number];
type OtlpSpanLink = OtlpSpan["links"][number];
type OtlpSpanStatus = OtlpSpan["status"];
type OtlpScope = OtlpTracer.ScopeSpan["scope"];

interface SerializableSpan {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly status: Tracer.SpanStatus;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;
  readonly attributes: ReadonlyMap<string, unknown>;
  readonly links: ReadonlyArray<Tracer.SpanLink>;
  readonly events: ReadonlyArray<
    readonly [name: string, startTime: bigint, attributes: Record<string, unknown>]
  >;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Repeated references expand once per path, so a small shared graph can grow exponentially.
const TRACE_ATTRIBUTE_MAX_NODES = 10_000;

interface NormalizeState {
  // Only the current ancestors, so a value repeated under two keys is not a cycle.
  readonly seen: WeakSet<object>;
  remainingNodes: number;
}

function enterNode(value: object, state: NormalizeState): string | undefined {
  if (state.seen.has(value)) {
    return "[Circular]";
  }
  if (state.remainingNodes <= 0) {
    return "[Truncated]";
  }
  state.remainingNodes--;
  state.seen.add(value);
  return undefined;
}

function normalizeJsonValue(value: unknown, state: NormalizeState): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value ?? null;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.stack ? { stack: value.stack } : {}),
    };
  }
  if (Array.isArray(value)) {
    const marker = enterNode(value, state);
    if (marker) {
      return marker;
    }
    const normalized = value.map((entry) => normalizeJsonValue(entry, state));
    state.seen.delete(value);
    return normalized;
  }
  if (value instanceof Map) {
    const marker = enterNode(value, state);
    if (marker) {
      return marker;
    }
    const normalized = Object.fromEntries(
      Array.from(value.entries(), ([key, entryValue]) => [
        String(key),
        normalizeJsonValue(entryValue, state),
      ]),
    );
    state.seen.delete(value);
    return normalized;
  }
  if (value instanceof Set) {
    const marker = enterNode(value, state);
    if (marker) {
      return marker;
    }
    const normalized = Array.from(value.values(), (entry) => normalizeJsonValue(entry, state));
    state.seen.delete(value);
    return normalized;
  }
  if (!isPlainObject(value)) {
    return String(value);
  }
  const marker = enterNode(value, state);
  if (marker) {
    return marker;
  }
  const normalized = Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => [key, normalizeJsonValue(entryValue, state)]),
  );
  state.seen.delete(value);
  return normalized;
}

export function compactTraceAttributes(
  attributes: Readonly<Record<string, unknown>>,
): TraceAttributes {
  const state: NormalizeState = { seen: new WeakSet(), remainingNodes: TRACE_ATTRIBUTE_MAX_NODES };
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      entries.push([key, normalizeJsonValue(value, state)]);
    }
  }
  return Object.fromEntries(entries);
}

function formatTraceExit(exit: Exit.Exit<unknown, unknown>): EffectTraceRecord["exit"] {
  if (ExitRuntime.isSuccess(exit)) {
    return { _tag: "Success" };
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return {
      _tag: "Interrupted",
      cause: Cause.pretty(exit.cause),
    };
  }
  return {
    _tag: "Failure",
    cause: Cause.pretty(exit.cause),
  };
}

const TRACE_ATTRIBUTE_MAX_LENGTH = 500;
const TRACE_ATTRIBUTE_TRUNCATED_LENGTH = 200;
const TRACE_ATTRIBUTE_TRUNCATION_SUFFIX = "…[truncated]";
const ALWAYS_TRUNCATED_TRACE_ATTRIBUTES: ReadonlySet<string> = new Set(["db.query.text"]);

function truncateTraceString(value: string, length: number): string {
  const last = value.charCodeAt(length - 1);
  const end = length - (last >= 0xd800 && last <= 0xdbff ? 1 : 0);
  return `${value.slice(0, end)}${TRACE_ATTRIBUTE_TRUNCATION_SUFFIX}`;
}

function truncateNestedValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length <= TRACE_ATTRIBUTE_MAX_LENGTH
      ? value
      : truncateTraceString(value, TRACE_ATTRIBUTE_MAX_LENGTH);
  }
  if (Array.isArray(value)) {
    const truncated = value.map(truncateNestedValue);
    return truncated.some((entry, index) => entry !== value[index]) ? truncated : value;
  }
  if (isPlainObject(value)) {
    let truncated: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(value)) {
      const next = truncateNestedValue(entry);
      if (next === entry) continue;
      truncated ??= { ...value };
      truncated[key] = next;
    }
    return truncated ?? value;
  }
  return value;
}

/** Clones only when clamping; never mutates attributes shared with other tracers. */
function truncateTraceAttributes(attributes: TraceAttributes): TraceAttributes {
  let truncated: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string" && ALWAYS_TRUNCATED_TRACE_ATTRIBUTES.has(key)) {
      if (value.length <= TRACE_ATTRIBUTE_TRUNCATED_LENGTH) continue;
      truncated ??= { ...attributes };
      truncated[key] = truncateTraceString(value, TRACE_ATTRIBUTE_TRUNCATED_LENGTH);
      continue;
    }
    const next = truncateNestedValue(value);
    if (next === value) continue;
    truncated ??= { ...attributes };
    truncated[key] = next;
  }
  return truncated ?? attributes;
}

function spanToTraceRecord(span: SerializableSpan): EffectTraceRecord {
  const status = span.status as Extract<Tracer.SpanStatus, { _tag: "Ended" }>;
  const parentSpanId = Option.getOrUndefined(span.parent)?.spanId;

  return {
    type: "effect-span",
    name: span.name,
    traceId: span.traceId,
    spanId: span.spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    sampled: span.sampled,
    kind: span.kind,
    startTimeUnixNano: String(status.startTime),
    endTimeUnixNano: String(status.endTime),
    durationMs: Number(status.endTime - status.startTime) / 1_000_000,
    attributes: truncateTraceAttributes(
      compactTraceAttributes(Object.fromEntries(span.attributes)),
    ),
    events: span.events.map(([name, startTime, attributes]) => ({
      name,
      timeUnixNano: String(startTime),
      attributes: truncateTraceAttributes(compactTraceAttributes(attributes)),
    })),
    links: span.links.map((link) => ({
      traceId: link.span.traceId,
      spanId: link.span.spanId,
      attributes: truncateTraceAttributes(compactTraceAttributes(link.attributes)),
    })),
    exit: formatTraceExit(status.exit),
  };
}

// WebSocket tickets and their DPoP proofs ride in URL queries and stay valid after the request.
const URL_CREDENTIAL_PARAMS = /(^|[?&"\s])(wsTicket|dpop)=[^&#"\\\s]*/g;

const redactUrlCredentials = (text: string) =>
  text.replace(URL_CREDENTIAL_PARAMS, "$1$2=<redacted>");

export const makeTraceSink = Effect.fn("makeTraceSink")(function* (options: TraceSinkOptions) {
  const sink = yield* makeAsyncRotatingFileSink({
    filePath: options.filePath,
    maxBytes: options.maxBytes,
    maxFiles: options.maxFiles,
  }).pipe(Effect.orDie);

  let buffer: Array<{ readonly text: string; readonly bytes: number }> = [];
  let bufferBytes = 0;
  const maxBufferBytes = Math.max(options.maxBytes, 4 * 1024 * 1024);
  const wakeRequests = yield* Queue.sliding<void>(1);
  const flushRequests = yield* Queue.sliding<void>(1);
  const flushSemaphore = yield* Semaphore.make(1);
  let writeFailing = false;
  let droppedCount = 0;
  let failureReported = false;
  let pendingFlushStats: TraceSinkFlushStats = {
    logicalWriteBytes: 0,
    count: 0,
    durationMs: 0,
  };

  const flushBuffered = Effect.gen(function* () {
    if (buffer.length === 0) {
      return;
    }

    const records = buffer;
    buffer = [];
    bufferBytes = 0;
    let persistedCount = 0;

    while (persistedCount < records.length) {
      const firstRecordBytes = records[persistedCount]!.bytes;
      let nextIndex = persistedCount + 1;
      let chunkBytes = firstRecordBytes;
      while (nextIndex < records.length) {
        const nextRecordBytes = records[nextIndex]!.bytes;
        if (chunkBytes + nextRecordBytes > options.maxBytes) break;
        chunkBytes += nextRecordBytes;
        nextIndex += 1;
      }

      const chunk = records
        .slice(persistedCount, nextIndex)
        .map((record) => record.text)
        .join("");
      const startedAt = performance.now();
      const written = yield* sink.write(chunk).pipe(Effect.result);
      if (Result.isFailure(written)) {
        // Drop the batch after disk failure to avoid an ever-growing retry backlog.
        writeFailing = true;
        droppedCount += records.length - persistedCount;
        return;
      }
      writeFailing = false;
      pendingFlushStats = {
        logicalWriteBytes: pendingFlushStats.logicalWriteBytes + chunkBytes,
        count: pendingFlushStats.count + nextIndex - persistedCount,
        durationMs: pendingFlushStats.durationMs + Math.max(0, performance.now() - startedAt),
      };
      persistedCount = nextIndex;
    }
  });

  const flush = flushSemaphore
    .withPermits(1)(
      Effect.gen(function* () {
        const droppedAtStart = droppedCount;
        yield* flushBuffered;
        const stats = pendingFlushStats;
        pendingFlushStats = {
          logicalWriteBytes: 0,
          count: 0,
          durationMs: 0,
        };
        if (stats.count > 0 && options.onFlush) {
          yield* options.onFlush(stats).pipe(Effect.ignore);
        }
        if (droppedCount > 0 && !failureReported) {
          failureReported = true;
          yield* Effect.logWarning(
            "Trace writer could not keep up, dropping records until it recovers",
            {
              filePath: options.filePath,
            },
          );
        } else if (failureReported && !writeFailing && droppedCount === droppedAtStart) {
          yield* Effect.logInfo("Trace writes recovered", {
            filePath: options.filePath,
            droppedCount,
          });
          failureReported = false;
          droppedCount = 0;
        }
      }),
    )
    .pipe(
      // Cancelled OS writes still finish; await completion before rotation or finalizer drain.
      Effect.uninterruptible,
      Effect.withTracerEnabled(false),
      // Drop the ended makeTraceSink parent span so timed-fiber logs cannot accumulate on it.
      Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
    );

  yield* Effect.addFinalizer(() => flush.pipe(Effect.ignore));
  const waitForBatchWindow = Effect.gen(function* () {
    while (buffer.length < FLUSH_BUFFER_THRESHOLD) {
      yield* Queue.take(flushRequests);
    }
  }).pipe(Effect.timeoutOption(`${options.batchWindowMs} millis`));
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      // Sleep while empty unless a non-disk-error backlog warning is waiting to report recovery.
      while (buffer.length === 0 && (!failureReported || writeFailing)) {
        yield* Queue.take(wakeRequests);
      }
      if (buffer.length < FLUSH_BUFFER_THRESHOLD) yield* waitForBatchWindow;
      yield* flush;
    }).pipe(Effect.forever),
  );

  return {
    filePath: options.filePath,
    push(record) {
      try {
        const text = `${redactUrlCredentials(JSON.stringify(record))}\n`;
        const bytes = Buffer.byteLength(text);
        if (bytes > options.maxBytes) return;
        if (bufferBytes + bytes > maxBufferBytes) {
          droppedCount++;
          return;
        }
        buffer.push({ text, bytes });
        bufferBytes += bytes;
        if (buffer.length === 1) {
          Queue.offerUnsafe(wakeRequests, undefined);
        }
        if (buffer.length >= FLUSH_BUFFER_THRESHOLD) {
          Queue.offerUnsafe(flushRequests, undefined);
        }
      } catch {
        return;
      }
    },
    flush,
    flushSync() {
      if (buffer.length === 0) return;
      const text = buffer.map((record) => record.text).join("");
      buffer = [];
      bufferBytes = 0;
      try {
        NodeFS.appendFileSync(options.filePath, text);
      } catch {
        return;
      }
    },
    close: () => flush,
  } satisfies TraceSink;
});

// Effect's HTTP errors, including failed upgrades, put the request URL in their message.
export function redactCauseCredentials(cause: Cause.Cause<unknown>): Cause.Cause<unknown> {
  if (cause.reasons.length === 0 || Cause.hasInterruptsOnly(cause)) {
    return cause;
  }
  const pretty = Cause.pretty(cause);
  const redacted = redactUrlCredentials(pretty);
  return redacted === pretty ? cause : Cause.die(new Error(redacted));
}

function redactExitCredentials(exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> {
  if (ExitRuntime.isSuccess(exit)) {
    return exit;
  }
  const cause = redactCauseCredentials(exit.cause);
  return cause === exit.cause ? exit : ExitRuntime.failCause(cause);
}

export { routineSpan } from "./routineSpan.ts";

/** Runs real work that a routine context (such as the workflow engine) calls without the routine marker. */
export const withoutRoutineSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.updateService(effect, References.TracerSpanAnnotations, (annotations) => {
    const { [ROUTINE_ATTRIBUTE]: _, ...rest } = annotations;
    return rest;
  });

/** The local file tracer's routine sampling, for client spans that reach the trace file over OTLP. */
export function isDroppableRoutineOtlpRecord(record: OtlpTraceRecord): boolean {
  return (
    record.attributes[ROUTINE_ATTRIBUTE] === true &&
    // Effect's OTLP exporter sends success and interruption as Unset; interruption also sets this.
    record.status?.code === "0" &&
    record.attributes["effect.fiber.interrupted"] !== true &&
    record.events.length === 0 &&
    record.durationMs < Number(SLOW_ROUTINE_SPAN_NANOS) / 1_000_000 &&
    !keepRoutineSample(record.spanId)
  );
}

/**
 * Stall diagnostics: recent span activity, written by the local file tracer and read by the
 * event-loop monitor when a stall is detected, because the trace file rotates out before anyone
 * can look at it. The in-flight map is the truth for spans still running; the ring keeps ended
 * history, and a span whose slot it recycles is put back when it completes.
 */
export interface RecentSpanActivity {
  readonly name: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number | undefined;
}

interface RecentSpanRingEntry {
  readonly spanId: string;
  readonly name: string;
  readonly startedAtMs: number;
  endedAtMs: number | undefined;
  /** Ring slot while the history ring holds the entry, undefined once recycled. */
  ringSlot: number | undefined;
}

const RECENT_SPAN_RING_CAPACITY = 256;
const RECENT_SPAN_IN_FLIGHT_LIMIT = 4096;
const recentSpanRing: Array<RecentSpanRingEntry> = [];
const recentSpanInFlight = new Map<string, RecentSpanRingEntry>();
let recentSpanCursor = 0;

export const noteSpanStart = (name: string, spanId: string, startedAtMs: number): void => {
  const entry: RecentSpanRingEntry = {
    spanId,
    name,
    startedAtMs,
    endedAtMs: undefined,
    ringSlot: undefined,
  };
  if (recentSpanRing.length < RECENT_SPAN_RING_CAPACITY) {
    entry.ringSlot = recentSpanRing.length;
    recentSpanRing.push(entry);
  } else {
    recentSpanRing[recentSpanCursor]!.ringSlot = undefined;
    entry.ringSlot = recentSpanCursor;
    // The slot may hold a span still in flight; its map entry keeps it visible.
    recentSpanRing[recentSpanCursor] = entry;
  }
  recentSpanCursor = (recentSpanCursor + 1) % RECENT_SPAN_RING_CAPACITY;
  // A span that never ends would otherwise accumulate forever.
  if (recentSpanInFlight.size >= RECENT_SPAN_IN_FLIGHT_LIMIT) {
    const oldest = recentSpanInFlight.keys().next().value;
    if (oldest !== undefined) recentSpanInFlight.delete(oldest);
  }
  recentSpanInFlight.set(spanId, entry);
};

export const noteSpanEnd = (spanId: string, endedAtMs: number): void => {
  const entry = recentSpanInFlight.get(spanId);
  if (entry === undefined) return;
  entry.endedAtMs = endedAtMs;
  recentSpanInFlight.delete(spanId);
  if (entry.ringSlot === undefined) {
    // The history ring recycled the slot while the span ran; a completed span still belongs
    // in the record, and the monitor can query a stall up to a sampling interval later.
    const replaced = recentSpanRing[recentSpanCursor]!;
    replaced.ringSlot = undefined;
    entry.ringSlot = recentSpanCursor;
    recentSpanRing[recentSpanCursor] = entry;
    recentSpanCursor = (recentSpanCursor + 1) % RECENT_SPAN_RING_CAPACITY;
  }
};

/**
 * Spans for a stall record: spans running when the gap closed — still open, or completed
 * after `toMs` — newest first, capped at half the limit, then ended spans that overlapped
 * the window, newest first, capped at `limit`.
 */
export const recentSpanActivity = (
  fromMs: number,
  toMs: number,
  limit: number,
): Array<RecentSpanActivity> => {
  const runningAtClose: Array<RecentSpanRingEntry> = [];
  const endedInWindow: Array<RecentSpanRingEntry> = [];
  // A span lives in the in-flight map, the ring, or both; classify each span once.
  const seen = new Set<RecentSpanRingEntry>();
  const consider = (entry: RecentSpanRingEntry) => {
    if (seen.has(entry)) return;
    seen.add(entry);
    if (entry.startedAtMs > toMs) return;
    if (entry.endedAtMs === undefined || entry.endedAtMs > toMs) runningAtClose.push(entry);
    else if (entry.endedAtMs >= fromMs) endedInWindow.push(entry);
  };
  for (const entry of recentSpanInFlight.values()) consider(entry);
  for (const entry of recentSpanRing) consider(entry);
  runningAtClose.sort((a, b) => b.startedAtMs - a.startedAtMs);
  runningAtClose.length = Math.min(runningAtClose.length, Math.ceil(limit / 2));
  endedInWindow.sort((a, b) => b.startedAtMs - a.startedAtMs);
  return [...runningAtClose, ...endedInWindow].slice(0, limit);
};

class LocalFileSpan implements Tracer.Span {
  readonly _tag = "Span";
  readonly name: string;
  readonly spanId: string;
  readonly traceId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Tracer.Span["annotations"];
  readonly links: Array<Tracer.SpanLink>;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;

  status: Tracer.SpanStatus;
  attributes: Map<string, unknown>;
  events: Array<[name: string, startTime: bigint, attributes: Record<string, unknown>]>;
  private readonly delegate: Tracer.Span;
  private readonly lastSample: Map<string, bigint> | undefined;
  private readonly push: (record: EffectTraceRecord) => void;

  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    delegate: Tracer.Span,
    push: (record: EffectTraceRecord) => void,
    lastSample: Map<string, bigint> | undefined,
  ) {
    this.delegate = delegate;
    this.lastSample = lastSample;
    this.push = push;
    this.name = delegate.name;
    this.spanId = delegate.spanId;
    noteSpanStart(this.name, this.spanId, Number(options.startTime / 1_000_000n));
    this.traceId = delegate.traceId;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = [...options.links];
    this.sampled = delegate.sampled;
    this.kind = delegate.kind;
    this.status = {
      _tag: "Started",
      startTime: options.startTime,
    };
    this.attributes = new Map();
    this.events = [];
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    // Cached lookup fibers retain parent spans. Traces need success status, not result payloads.
    const traceExit = ExitRuntime.isSuccess(exit) ? ExitRuntime.void : exit;
    this.status = {
      _tag: "Ended",
      startTime: this.status.startTime,
      endTime,
      exit: traceExit,
    };
    noteSpanEnd(this.spanId, Number(endTime / 1_000_000n));
    this.delegate.end(endTime, redactExitCredentials(traceExit));

    if (this.sampled && !this.isDroppable(endTime, traceExit)) {
      this.push(spanToTraceRecord(this));
    }
  }

  private isDroppable(endTime: bigint, exit: Exit.Exit<unknown, unknown>): boolean {
    if (
      !this.lastSample ||
      !ExitRuntime.isSuccess(exit) ||
      this.events.length > 0 ||
      endTime - this.status.startTime >= 50_000_000n
    )
      return false;
    const last = this.lastSample.get(this.name);
    if (last !== undefined && endTime - last < 60_000_000_000n)
      return !keepRoutineSample(this.spanId);
    // Some span names contain dynamic paths. Bound their lifetime in the tracer.
    this.lastSample.delete(this.name);
    if (this.lastSample.size >= 4096) this.lastSample.delete(this.lastSample.keys().next().value!);
    this.lastSample.set(this.name, endTime);
    return false;
  }

  attribute(key: string, value: unknown): void {
    const recorded =
      (key === "url.full" || key === "url.query") && typeof value === "string"
        ? redactUrlCredentials(value)
        : value;
    this.attributes.set(key, recorded);
    this.delegate.attribute(key, recorded);
  }

  event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    const cause = attributes?.["effect.cause"];
    const nextAttributes =
      typeof cause === "string"
        ? { ...attributes, "effect.cause": redactUrlCredentials(cause) }
        : (attributes ?? {});
    this.events.push([name, startTime, nextAttributes]);
    this.delegate.event(name, startTime, nextAttributes);
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    this.links.push(...links);
    this.delegate.addLinks(links);
  }
}

export const makeLocalFileTracer = Effect.fn("makeLocalFileTracer")(function* (
  options: LocalFileTracerOptions,
) {
  const sink =
    options.sink ??
    (yield* makeTraceSink({
      filePath: options.filePath,
      maxBytes: options.maxBytes,
      maxFiles: options.maxFiles,
      batchWindowMs: options.batchWindowMs,
      ...(options.onFlush ? { onFlush: options.onFlush } : {}),
    }));

  const delegate =
    options.delegate ??
    Tracer.make({
      span: (spanOptions) => new Tracer.NativeSpan(spanOptions),
    });

  const lastSample = options.sampleRoutineSpans ? new Map<string, bigint>() : undefined;
  return Tracer.make({
    span(spanOptions) {
      return new LocalFileSpan(spanOptions, delegate.span(spanOptions), sink.push, lastSample);
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
});

const SPAN_KIND_MAP: Record<number, OtlpTraceRecord["kind"]> = {
  1: "internal",
  2: "server",
  3: "client",
  4: "producer",
  5: "consumer",
};

export function decodeOtlpTraceRecords(
  payload: OtlpTracer.TraceData,
): ReadonlyArray<OtlpTraceRecord> {
  const records: Array<OtlpTraceRecord> = [];

  // OTLP/JSON follows protobuf JSON, which omits unset and empty fields, so a
  // valid batch can leave out any field read here.
  for (const resourceSpan of payload.resourceSpans ?? []) {
    const resourceAttributes = decodeAttributes(resourceSpan.resource?.attributes);

    for (const scopeSpan of resourceSpan.scopeSpans ?? []) {
      const scope: Partial<OtlpScope> = scopeSpan.scope ?? {};
      for (const span of scopeSpan.spans ?? []) {
        records.push(
          otlpSpanToTraceRecord({
            resourceAttributes,
            scopeAttributes: decodeAttributes(
              "attributes" in scope && Array.isArray(scope.attributes) ? scope.attributes : [],
            ),
            scopeName: scope.name,
            scopeVersion: typeof scope.version === "string" ? scope.version : undefined,
            span,
          }),
        );
      }
    }
  }

  return records;
}

function otlpSpanToTraceRecord(input: {
  readonly resourceAttributes: Readonly<Record<string, unknown>>;
  readonly scopeAttributes: Readonly<Record<string, unknown>>;
  readonly scopeName: string | undefined;
  readonly scopeVersion: string | undefined;
  readonly span: OtlpSpan;
}): OtlpTraceRecord {
  return {
    type: "otlp-span",
    name: input.span.name,
    traceId: input.span.traceId,
    spanId: input.span.spanId,
    ...(input.span.parentSpanId ? { parentSpanId: input.span.parentSpanId } : {}),
    sampled: true,
    kind: normalizeSpanKind(input.span.kind),
    startTimeUnixNano: input.span.startTimeUnixNano,
    endTimeUnixNano: input.span.endTimeUnixNano,
    durationMs:
      Number(parseBigInt(input.span.endTimeUnixNano) - parseBigInt(input.span.startTimeUnixNano)) /
      1_000_000,
    attributes: decodeAttributes(input.span.attributes),
    resourceAttributes: input.resourceAttributes,
    scope: {
      ...(input.scopeName ? { name: input.scopeName } : {}),
      ...(input.scopeVersion ? { version: input.scopeVersion } : {}),
      attributes: input.scopeAttributes,
    },
    events: decodeEvents(input.span.events),
    links: decodeLinks(input.span.links),
    status: decodeStatus(input.span.status),
  };
}

function decodeStatus(input: OtlpSpanStatus | undefined): OtlpTraceRecord["status"] {
  const code = String(input?.code ?? 0);
  const message = input?.message;

  return {
    code,
    ...(message ? { message } : {}),
  };
}

function decodeEvents(
  input: ReadonlyArray<OtlpSpanEvent> | undefined,
): ReadonlyArray<TraceRecordEvent> {
  return (input ?? []).map((current) => ({
    name: current.name,
    timeUnixNano: current.timeUnixNano,
    attributes: decodeAttributes(current.attributes),
  }));
}

function decodeLinks(
  input: ReadonlyArray<OtlpSpanLink> | undefined,
): ReadonlyArray<TraceRecordLink> {
  return (input ?? []).flatMap((current) => {
    const traceId = current.traceId;
    const spanId = current.spanId;
    return {
      traceId,
      spanId,
      attributes: decodeAttributes(current.attributes),
    };
  });
}

function decodeAttributes(
  input: ReadonlyArray<OtlpResource.KeyValue> | undefined,
): Readonly<Record<string, unknown>> {
  const entries: Record<string, unknown> = {};

  for (const attribute of input ?? []) {
    entries[attribute.key] = decodeValue(attribute.value);
  }

  return truncateTraceAttributes(compactTraceAttributes(entries));
}

function decodeValue(input: OtlpResource.AnyValue | null | undefined): unknown {
  if (input == null) {
    return null;
  }
  if ("stringValue" in input) {
    return input.stringValue;
  }
  if ("boolValue" in input) {
    return input.boolValue;
  }
  if ("intValue" in input) {
    return input.intValue;
  }
  if ("doubleValue" in input) {
    return input.doubleValue;
  }
  if ("bytesValue" in input) {
    return input.bytesValue;
  }
  if (input.arrayValue) {
    return (input.arrayValue.values ?? []).map((entry) => decodeValue(entry));
  }
  if (input.kvlistValue) {
    return decodeAttributes(input.kvlistValue.values);
  }
  return null;
}

function normalizeSpanKind(input: number): OtlpTraceRecord["kind"] {
  return SPAN_KIND_MAP[input] || "internal";
}

function parseBigInt(input: string): bigint {
  try {
    return BigInt(input);
  } catch {
    return 0n;
  }
}

export const OtlpHeadersFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.String),
    SchemaTransformation.transformEffect({
      decode: (input) => {
        const headers: Record<string, string> = {};
        for (const pair of input.split(",")) {
          if (pair.trim() === "") {
            continue;
          }
          const separator = pair.indexOf("=");
          const key = separator === -1 ? "" : pair.slice(0, separator).trim();
          if (key === "") {
            return Effect.fail(
              new SchemaIssue.InvalidValue({
                message: `Expected key=value but received ${JSON.stringify(pair.trim())}.`,
              }),
            );
          }
          try {
            headers[key] = decodeURIComponent(pair.slice(separator + 1).trim());
          } catch {
            return Effect.fail(
              new SchemaIssue.InvalidValue({
                message: `Header ${JSON.stringify(key)} has a malformed percent-encoded value.`,
              }),
            );
          }
        }
        return Effect.succeed(headers);
      },
      encode: (headers) =>
        Effect.succeed(
          Object.entries(headers)
            .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
            .join(","),
        ),
    }),
  ),
);
