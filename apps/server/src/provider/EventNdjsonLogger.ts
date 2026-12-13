// oxlint-disable effecttsgo/node-builtin-import -- log maintenance runs in plain Promises over node:fs handles and Dirents; names hash with sha256
/** Native and canonical views share write state to avoid races on the same thread file. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeAsyncRotatingFileSink, rotationSidecarBase } from "@t3tools/shared/logging";
import { errorTag } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import type * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";

const MEBIBYTE = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_BYTES = 10 * MEBIBYTE;
const DEFAULT_MAX_FILES = 10;
const DEFAULT_BATCH_WINDOW_MS = 1_000;
const DEFAULT_MAX_TOTAL_BYTES = 512 * MEBIBYTE;
const DEFAULT_MAX_AGE_MS = 14 * DAY_MS;
const DEFAULT_RETENTION_CHECK_INTERVAL_MS = 5 * 60 * 1_000;
const FLUSH_THRESHOLD_BYTES = MEBIBYTE;
const FLUSH_THRESHOLD_RECORDS = 512;
// Leave room for arrivals while the scheduled flush waits for the writer.
const MAX_BUFFERED_BYTES = 2 * FLUSH_THRESHOLD_BYTES;
const MAX_BUFFERED_RECORDS = 2 * FLUSH_THRESHOLD_RECORDS;
const MAX_RECORD_CHARACTERS = 64 * 1024;
const MAX_RECORD_FIELDS = 1_024;
const MAX_RECORD_DEPTH = 16;
const MAX_TRACKED_RATE_LIMIT_SESSIONS = 128;
const GLOBAL_THREAD_SEGMENT = "_global";
const LOG_SCOPE = "provider-observability";
const encodeUnknownJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const transientCanonicalEventTypes = new Set([
  "content.delta",
  "hook.progress",
  "item.updated",
  "task.progress",
  "thread.realtime.audio.delta",
  "tool.progress",
  "turn.proposed.delta",
]);
const transientNativeMethods = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/plan/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/transcript/delta",
  "turn/diff/updated",
]);
const transientAcpUpdates = new Set(["agent_message_chunk", "agent_thought_chunk"]);
const transientCursorUpdates = new Set([
  "text-delta",
  "thinking-delta",
  "token-delta",
  "shell-output-delta",
  "partial-tool-call",
]);

export type EventNdjsonStream = "native" | "canonical" | "orchestration";

export interface EventNdjsonLogStore {
  readonly filePath: string;
  readonly logger: (stream: EventNdjsonStream) => ProviderEventLoggers.EventNdjsonLogger;
  readonly close: () => Effect.Effect<void>;
}

export interface EventNdjsonLogStoreOptions {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly batchWindowMs?: number;
  readonly attribution?: ResourceAttribution.ResourceAttribution["Service"];
}

export class EventNdjsonLogDirectoryError extends Schema.TaggedError<
  EventNdjsonLogDirectoryError,
  { readonly brand: unique symbol }
>()("EventNdjsonLogDirectoryError", {
  directory: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to create provider event log directory '${this.directory}'`;
  }
}

export type EventNdjsonLogStoreError = EventNdjsonLogDirectoryError;

interface ResolvedOptions {
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly batchWindowMs: number;
  readonly maxTotalBytes: number;
  readonly maxAgeMs: number;
  readonly retentionCheckIntervalMs: number;
  readonly attribution: ResourceAttribution.ResourceAttribution["Service"] | undefined;
}

export interface PendingRecord {
  readonly stream: EventNdjsonStream;
  readonly threadSegment: string;
  readonly line: string;
  readonly bytes: number;
}

type AsyncFileSink = Effect.Success<ReturnType<typeof makeAsyncRotatingFileSink>>;

interface PendingBatch {
  readonly records: Array<PendingRecord>;
  readonly flushRequested: Latch.Latch;
  bytes: number;
  dropped: number;
}

interface WriterState {
  readonly sinks: Map<string, AsyncFileSink>;
  readonly writtenSinceRetention: Set<string>;
  lastRetentionAt: number;
}

interface AttributionSummary {
  readonly stream: EventNdjsonStream;
  readonly count: number;
  readonly logicalWriteBytes: number;
}

interface FileOperationFailure {
  readonly filePath: string;
  readonly cause: unknown;
}

interface RetentionResult {
  readonly failures: ReadonlyArray<FileOperationFailure>;
}

interface DrainResult {
  readonly attributions: ReadonlyArray<AttributionSummary>;
  readonly failures: ReadonlyArray<FileOperationFailure>;
}

function logWarning(message: string, context: Record<string, unknown>): Effect.Effect<void> {
  return Effect.logWarning(message, context).pipe(Effect.annotateLogs({ scope: LOG_SCOPE }));
}

function resolveThreadSegment(raw: string | null | undefined): string {
  if (typeof raw !== "string") return GLOBAL_THREAD_SEGMENT;
  const normalized = toSafeThreadAttachmentSegment(raw);
  if (normalized === null) return GLOBAL_THREAD_SEGMENT;
  // Delegated thread ids share a prefix longer than the segment, so ids that may be cut get a hash.
  if (raw.length <= ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS) return normalized;
  const hash = NodeCrypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${normalized}-${hash}`;
}

function resolveStreamLabel(stream: EventNdjsonStream): string {
  return stream === "native" ? "NTIVE" : stream === "orchestration" ? "ORCH" : "CANON";
}

function providerLogPrefix(filePath: string): string {
  const basename = NodePath.basename(filePath);
  const extension = NodePath.extname(basename);
  return `${extension.length > 0 ? basename.slice(0, -extension.length) : basename}.`;
}

function providerLogPath(directory: string, prefix: string, threadSegment: string): string {
  return NodePath.join(directory, `${prefix}${threadSegment}.log`);
}

export function providerThreadLogPath(providerEventLogPath: string, threadId: string): string {
  return providerLogPath(
    NodePath.dirname(providerEventLogPath),
    providerLogPrefix(providerEventLogPath),
    resolveThreadSegment(threadId),
  );
}

export function shouldPersistProviderEvent(stream: EventNdjsonStream, event: unknown): boolean {
  if (stream === "orchestration" || typeof event !== "object" || event === null) {
    return true;
  }
  try {
    const type = Reflect.get(event, "type");
    if (typeof type === "string" && transientCanonicalEventTypes.has(type)) {
      return false;
    }
    if (stream !== "native") return true;

    const nested = Reflect.get(event, "event");
    const envelope = typeof nested === "object" && nested !== null ? nested : event;
    // Decoded frames preserve raw-frame information without duplicating every token delta.
    if (Reflect.get(envelope, "stage") === "raw") return false;
    const decodedPayload = Reflect.get(envelope, "payload");
    const nativeEvent =
      Reflect.get(envelope, "stage") === "decoded" &&
      typeof decodedPayload === "object" &&
      decodedPayload !== null
        ? decodedPayload
        : envelope;
    const method = Reflect.get(nativeEvent, "method");
    if (
      typeof method === "string" &&
      (transientNativeMethods.has(method) ||
        method.startsWith("claude/stream_event/content_block_delta/"))
    ) {
      return false;
    }

    const nativeType = Reflect.get(nativeEvent, "type");
    if (nativeType === "system" && Reflect.get(nativeEvent, "subtype") === "thinking_tokens") {
      return false;
    }
    if (nativeType === "message.part.delta") return false;
    if (nativeType === "stream_event") {
      const streamEvent = Reflect.get(nativeEvent, "event");
      if (
        typeof streamEvent === "object" &&
        streamEvent !== null &&
        Reflect.get(streamEvent, "type") === "content_block_delta"
      ) {
        return false;
      }
    }

    if (nativeType === "interaction.update") {
      let update = Reflect.get(nativeEvent, "update");
      if (typeof update !== "object" || update === null) return true;
      // Subagent updates arrive wrapped; keep the wrapper when it carries a lifecycle record.
      if (Reflect.get(update, "type") === "tool-call-delta") {
        update = Reflect.get(update, "taskUpdate");
        if (typeof update !== "object" || update === null) return true;
      }
      const updateType = Reflect.get(update, "type");
      return typeof updateType !== "string" || !transientCursorUpdates.has(updateType);
    }

    const payload = Reflect.get(nativeEvent, "payload");
    if (typeof payload !== "object" || payload === null) return true;

    if (method === "session/update") {
      const update = Reflect.get(payload, "update");
      if (typeof update !== "object" || update === null) return true;
      const updateType = Reflect.get(update, "sessionUpdate");
      return typeof updateType !== "string" || !transientAcpUpdates.has(updateType);
    }

    if (nativeType === "message.part.updated") {
      const properties = Reflect.get(payload, "properties");
      if (typeof properties !== "object" || properties === null) return true;
      const part = Reflect.get(properties, "part");
      if (typeof part !== "object" || part === null) return true;
      const partType = Reflect.get(part, "type");
      if (partType === "text" || partType === "reasoning") return false;
      if (partType === "tool") {
        // Running snapshots repeat growing output.
        const state = Reflect.get(part, "state");
        if (typeof state === "object" && state !== null) {
          return Reflect.get(state, "status") !== "running";
        }
      }
      return true;
    }

    return true;
  } catch {
    return true;
  }
}

/**
 * Codex app-server repeats `account/rateLimits/updated` with identical values every few seconds.
 * Only a session's first occurrence and later value changes are worth a log record.
 */
function rateLimitUpdateFingerprint(
  event: unknown,
): { readonly providerSessionId: string; readonly fingerprint: string } | null {
  try {
    if (typeof event !== "object" || event === null) return null;
    const providerSessionId = Reflect.get(event, "providerSessionId");
    if (typeof providerSessionId !== "string" || providerSessionId.length === 0) return null;
    const envelope = Reflect.get(event, "event");
    if (typeof envelope !== "object" || envelope === null) return null;
    const payload = Reflect.get(envelope, "payload");
    const nativeEvent = typeof payload === "object" && payload !== null ? payload : envelope;
    if (Reflect.get(nativeEvent, "method") !== "account/rateLimits/updated") return null;
    const params = Reflect.get(nativeEvent, "params");
    const rateLimits =
      typeof params === "object" && params !== null ? Reflect.get(params, "rateLimits") : undefined;
    return {
      providerSessionId,
      fingerprint: JSON.stringify(rateLimits ?? params ?? null),
    };
  } catch {
    return null;
  }
}

const summaryFields = [
  "provider",
  "protocol",
  "kind",
  "providerSessionId",
  "direction",
  "stage",
  "type",
  "subtype",
  "method",
  "id",
  "threadId",
  "turnId",
  "requestId",
  "session_id",
  "status",
  "is_error",
  "api_error_status",
  "terminal_reason",
  "stop_reason",
  "operation",
  "code",
  "willRetry",
  "message",
  "event",
  "payload",
  "params",
  "result",
  "thread",
  "turn",
  "error",
  "turns",
  "items",
  "content",
] as const;

function summarizeProviderEvent(event: unknown): unknown {
  let remainingFields = 128;
  let remainingCharacters = 8 * 1024;
  const summarize = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") {
      if (value.length > Math.min(1_024, remainingCharacters)) {
        return { omittedCharacters: value.length };
      }
      remainingCharacters -= value.length;
      return value;
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (typeof value !== "object") return undefined;
    if (Array.isArray(value)) return { itemCount: value.length };
    const summary: Record<string, unknown> = { truncated: true };
    if (depth >= 6) return summary;
    for (const key of summaryFields) {
      if (remainingFields <= 0) break;
      const nested = Reflect.get(value, key);
      if (nested === undefined) continue;
      remainingFields -= 1;
      summary[key] = summarize(nested, depth + 1);
    }
    return summary;
  };
  try {
    return summarize(event, 0);
  } catch {
    return { truncated: true };
  }
}

export function boundProviderEventForLogging(event: unknown): unknown {
  let remainingCharacters = MAX_RECORD_CHARACTERS;
  let remainingFields = MAX_RECORD_FIELDS;
  const ancestors = new WeakSet<object>();
  const fits = (value: unknown, depth: number): boolean => {
    if (typeof value === "string") {
      remainingCharacters -= value.length;
      return remainingCharacters >= 0;
    }
    if (typeof value !== "object" || value === null) return true;
    if (depth > MAX_RECORD_DEPTH || ancestors.has(value)) return false;
    if (Array.isArray(value) && value.length > remainingFields) return false;
    ancestors.add(value);
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      remainingFields -= 1;
      remainingCharacters -= key.length;
      if (
        remainingFields < 0 ||
        remainingCharacters < 0 ||
        !fits(Reflect.get(value, key), depth + 1)
      )
        return false;
    }
    ancestors.delete(value);
    return true;
  };
  try {
    if (fits(event, 0)) return event;
  } catch {}
  return summarizeProviderEvent(event);
}

const writeBatchedMessages = Effect.fnUntraced(function* (
  sink: AsyncFileSink,
  records: ReadonlyArray<PendingRecord>,
  maxBytes: number,
  onWritten: (records: ReadonlyArray<PendingRecord>) => void,
) {
  let pendingRecords: Array<PendingRecord> = [];
  let pendingBytes = 0;

  const flush = Effect.gen(function* () {
    if (pendingRecords.length === 0) return;
    const writtenRecords = pendingRecords;
    yield* sink.write(writtenRecords.map((record) => record.line).join(""));
    onWritten(writtenRecords);
    pendingRecords = [];
    pendingBytes = 0;
  });

  for (const record of records) {
    if (pendingBytes > 0 && pendingBytes + record.bytes > maxBytes) {
      yield* flush;
    }
    pendingRecords.push(record);
    pendingBytes += record.bytes;
    if (pendingBytes >= maxBytes) {
      yield* flush;
    }
  }
  yield* flush;
});

async function isProviderLogFile(
  filePath: string,
  fileName: string,
  filePrefix: string,
): Promise<boolean> {
  if (!/\.log(?:\.\d+)?$/u.test(fileName)) return false;
  if (fileName.startsWith(filePrefix)) return true;

  const descriptor = await NodeFS.promises.open(filePath, "r");
  try {
    const header = Buffer.alloc(256);
    const { bytesRead } = await descriptor.read(header, 0, header.byteLength, 0);
    return /^\[[^\]\r\n]+\] (?:NTIVE|CANON|ORCH): /u.test(header.toString("utf8", 0, bytesRead));
  } finally {
    await descriptor.close();
  }
}

async function enforceRetention(input: {
  readonly directory: string;
  readonly maxTotalBytes: number;
  readonly maxAgeMs: number;
  readonly activeFilePaths: ReadonlySet<string>;
  readonly filePrefix: string;
  readonly now: number;
}): Promise<RetentionResult> {
  const failures: Array<FileOperationFailure> = [];
  interface RetentionEntry {
    readonly name: string;
    readonly members: Array<{ path: string; size: number }>;
    mtimeMs: number;
  }
  const files = new Map<string, RetentionEntry>();
  let totalBytes = 0;
  const unreadable = new Set<string>();

  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = await NodeFS.promises.readdir(input.directory, { withFileTypes: true });
  } catch (cause) {
    return { failures: [{ filePath: input.directory, cause }] };
  }

  const pending = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const base = rotationSidecarBase(entry.name);
    if (base?.startsWith(input.filePrefix) && base.endsWith(".log")) pending.add(base);
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = NodePath.join(input.directory, entry.name);
    const sidecar = rotationSidecarBase(entry.name);
    const base = sidecar ?? entry.name.replace(/\.\d+$/u, "");
    const group = pending.has(base) ? base : entry.name;
    try {
      if (
        !(sidecar && pending.has(sidecar)) &&
        !(await isProviderLogFile(filePath, entry.name, input.filePrefix))
      )
        continue;
      const stat = await NodeFS.promises.stat(filePath);
      const file = files.get(group) ?? { name: group, members: [], mtimeMs: stat.mtimeMs };
      file.members.push({ path: filePath, size: stat.size });
      file.mtimeMs = Math.max(file.mtimeMs, stat.mtimeMs);
      totalBytes += stat.size;
      files.set(group, file);
    } catch (cause) {
      unreadable.add(group);
      failures.push({ filePath, cause });
    }
  }

  const removalOrder = (path: string) =>
    path.endsWith(".rotating.json") ? 2 : path.endsWith(".rotating") ? 1 : 0;
  const remove = async (file: RetentionEntry) => {
    if (
      unreadable.has(file.name) ||
      input.activeFilePaths.has(NodePath.join(input.directory, file.name))
    ) {
      return false;
    }
    // Keep the staged file and journal until the other payload files have been removed.
    file.members.sort((left, right) => removalOrder(left.path) - removalOrder(right.path));
    while (file.members.length > 0) {
      const { path: filePath, size } = file.members[0]!;
      try {
        await NodeFS.promises.rm(filePath, { force: true });
      } catch (cause) {
        failures.push({ filePath, cause });
        return false;
      }
      file.members.shift();
      totalBytes -= size;
    }
    return true;
  };

  const retained: RetentionEntry[] = [];
  for (const file of files.values()) {
    if (input.now - file.mtimeMs <= input.maxAgeMs || !(await remove(file))) retained.push(file);
  }

  for (const file of retained.toSorted(
    (left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name),
  )) {
    if (totalBytes <= input.maxTotalBytes) break;
    await remove(file);
  }

  return { failures };
}

function resolveOptions(options: EventNdjsonLogStoreOptions): Effect.Effect<ResolvedOptions> {
  const resolved = {
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
    batchWindowMs: options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS,
    maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
    maxAgeMs: DEFAULT_MAX_AGE_MS,
    retentionCheckIntervalMs: DEFAULT_RETENTION_CHECK_INTERVAL_MS,
    attribution: options.attribution,
  } satisfies ResolvedOptions;

  return Effect.succeed(resolved);
}

const drainPending = Effect.fnUntraced(function* (input: {
  readonly directory: string;
  readonly options: ResolvedOptions;
  readonly state: WriterState;
  readonly records: ReadonlyArray<PendingRecord>;
  readonly filePrefix: string;
  readonly now: number;
  readonly makeSink: (
    filePath: string,
  ) => Effect.Effect<AsyncFileSink, Effect.Error<ReturnType<typeof makeAsyncRotatingFileSink>>>;
}): Effect.fn.Return<DrainResult> {
  const { sinks, writtenSinceRetention: writtenSegments } = input.state;
  const failures: Array<FileOperationFailure> = [];
  const attributionByStream = new Map<
    EventNdjsonStream,
    { count: number; logicalWriteBytes: number }
  >();
  const recordsBySegment = new Map<string, Array<PendingRecord>>();

  for (const record of input.records) {
    const records = recordsBySegment.get(record.threadSegment) ?? [];
    records.push(record);
    recordsBySegment.set(record.threadSegment, records);
  }

  for (const [threadSegment, records] of recordsBySegment) {
    const filePath = providerLogPath(input.directory, input.filePrefix, threadSegment);
    writtenSegments.add(threadSegment);
    let sink = sinks.get(threadSegment);
    if (!sink) {
      const created = yield* input.makeSink(filePath).pipe(Effect.result);
      if (Result.isFailure(created)) {
        failures.push({ filePath, cause: created.failure });
        continue;
      }
      sink = created.success;
      sinks.set(threadSegment, sink);
    }

    const written = yield* writeBatchedMessages(
      sink,
      records,
      input.options.maxBytes,
      (writtenRecords) => {
        for (const record of writtenRecords) {
          const current = attributionByStream.get(record.stream) ?? {
            count: 0,
            logicalWriteBytes: 0,
          };
          attributionByStream.set(record.stream, {
            count: current.count + 1,
            logicalWriteBytes: current.logicalWriteBytes + record.bytes,
          });
        }
      },
    ).pipe(Effect.result);
    if (Result.isFailure(written)) {
      sinks.delete(threadSegment);
      failures.push({ filePath, cause: written.failure });
    }
  }

  const retentionDue =
    input.now - input.state.lastRetentionAt >= input.options.retentionCheckIntervalMs;
  if (retentionDue) {
    // A sink idle for a whole retention interval reopens from disk on its next
    // write, so retention may remove its files without leaving a stale size.
    for (const threadSegment of sinks.keys()) {
      if (!writtenSegments.has(threadSegment)) sinks.delete(threadSegment);
    }
  }
  const retention = retentionDue
    ? yield* Effect.promise(() =>
        enforceRetention({
          directory: input.directory,
          maxTotalBytes: input.options.maxTotalBytes,
          maxAgeMs: input.options.maxAgeMs,
          activeFilePaths: new Set(
            Array.from(writtenSegments, (threadSegment) =>
              providerLogPath(input.directory, input.filePrefix, threadSegment),
            ),
          ),
          filePrefix: input.filePrefix,
          now: input.now,
        }),
      )
    : { failures: [] };

  if (retentionDue) {
    writtenSegments.clear();
    input.state.lastRetentionAt = input.now;
  }
  return {
    attributions: Array.from(attributionByStream, ([stream, value]) => ({ stream, ...value })),
    failures: [...failures, ...retention.failures],
  };
});

const serializeEvent = Effect.fnUntraced(function* (event: unknown) {
  return yield* encodeUnknownJsonString(event).pipe(
    Effect.catch((error) =>
      logWarning("failed to serialize provider event log record", {
        errorTag: errorTag(error),
      }).pipe(Effect.as(undefined)),
    ),
  );
});

export const makeEventNdjsonLogStore = Effect.fnUntraced(function* (
  filePath: string,
  options: EventNdjsonLogStoreOptions = {},
): Effect.fn.Return<
  EventNdjsonLogStore,
  EventNdjsonLogStoreError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* resolveOptions(options);
  const directory = NodePath.dirname(filePath);
  const filePrefix = providerLogPrefix(filePath);

  yield* fs
    .makeDirectory(directory, { recursive: true })
    .pipe(Effect.mapError((cause) => new EventNdjsonLogDirectoryError({ directory, cause })));
  const makeSink = (filePath: string) =>
    makeAsyncRotatingFileSink({
      filePath,
      maxBytes: resolved.maxBytes,
      maxFiles: resolved.maxFiles,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const initializedAt = yield* Clock.currentTimeMillis;
  const initialRetention = yield* Effect.promise(() =>
    enforceRetention({
      directory,
      maxTotalBytes: resolved.maxTotalBytes,
      maxAgeMs: resolved.maxAgeMs,
      activeFilePaths: new Set(),
      filePrefix,
      now: initializedAt,
    }),
  );
  for (const failure of initialRetention.failures) {
    yield* logWarning("provider event log retention failed", {
      filePath: failure.filePath,
      errorTag: errorTag(failure.cause),
    });
  }

  const writer = yield* Semaphore.make(1);
  const writerState: WriterState = {
    sinks: new Map(),
    writtenSinceRetention: new Set(),
    lastRetentionAt: initializedAt,
  };
  const timerScope = yield* Scope.make();
  let pending: PendingBatch | undefined;
  let closed = false;

  const flush = Effect.fnUntraced(function* (records: ReadonlyArray<PendingRecord>) {
    const startedAt = yield* Clock.currentTimeMillis;
    const result = yield* drainPending({
      directory,
      options: resolved,
      state: writerState,
      records,
      filePrefix,
      now: startedAt,
      makeSink,
    });

    for (const failure of result.failures) {
      yield* logWarning("provider event log write or retention failed", {
        filePath: failure.filePath,
        errorTag: errorTag(failure.cause),
      });
    }

    if (resolved.attribution && result.attributions.length > 0) {
      const completedAt = yield* Clock.currentTimeMillis;
      const durationMs = Math.max(0, completedAt - startedAt);
      const totalBytes = result.attributions.reduce(
        (total, entry) => total + entry.logicalWriteBytes,
        0,
      );
      yield* Effect.forEach(
        result.attributions,
        (entry) =>
          resolved.attribution?.record({
            component: "provider-event-log",
            operation: `${entry.stream}.append`,
            logicalWriteBytes: entry.logicalWriteBytes,
            count: entry.count,
            durationMs:
              totalBytes === 0
                ? 0
                : Math.round(durationMs * (entry.logicalWriteBytes / totalBytes)),
          }) ?? Effect.void,
        { discard: true },
      );
    }
  }, Effect.uninterruptible);

  // Detach only after acquiring the writer so at most one batch waits behind the active append.
  const flushPending = writer.withPermit(
    Effect.gen(function* () {
      const batch = pending;
      pending = undefined;
      yield* flush(batch?.records ?? []);
      if (batch && batch.dropped > 0) {
        yield* logWarning("provider event log buffer full", { droppedRecords: batch.dropped });
      }
    }),
  );

  const enqueue = Effect.fnUntraced(function* (record: PendingRecord) {
    if (resolved.batchWindowMs === 0) {
      yield* writer.withPermit(Effect.suspend(() => (closed ? Effect.void : flush([record]))));
      return;
    }
    if (closed) return;

    const scheduleFlush = pending === undefined;
    const batch = (pending ??= {
      records: [],
      bytes: 0,
      dropped: 0,
      flushRequested: Latch.makeUnsafe(),
    });
    if (
      batch.records.length >= MAX_BUFFERED_RECORDS ||
      batch.bytes + record.bytes > MAX_BUFFERED_BYTES
    ) {
      batch.dropped++;
      return;
    }
    batch.records.push(record);
    batch.bytes += record.bytes;
    if (batch.records.length >= FLUSH_THRESHOLD_RECORDS || batch.bytes >= FLUSH_THRESHOLD_BYTES) {
      yield* batch.flushRequested.open;
    }
    if (scheduleFlush) {
      yield* batch.flushRequested.await.pipe(
        Effect.timeoutOption(resolved.batchWindowMs),
        Effect.andThen(flushPending),
        Effect.forkIn(timerScope, { startImmediately: true }),
      );
    }
  }, Effect.uninterruptible);

  const stopAccepting = (drain: Effect.Effect<void>) =>
    Effect.suspend(() => {
      closed = true;
      return drain;
    });
  const shutdown = yield* Effect.cached(
    (resolved.batchWindowMs === 0
      ? writer.withPermit(stopAccepting(flush([])))
      : stopAccepting(flushPending)
    ).pipe(Effect.ensuring(Scope.close(timerScope, Exit.void)), Effect.uninterruptible),
  );

  const loggerViews = new Map<EventNdjsonStream, ProviderEventLoggers.EventNdjsonLogger>();
  const rateLimitFingerprintBySession = new Map<string, string>();
  const logger = (stream: EventNdjsonStream): ProviderEventLoggers.EventNdjsonLogger => {
    const existing = loggerViews.get(stream);
    if (existing) return existing;

    const write = Effect.fnUntraced(function* (event: unknown, threadId: ThreadId | null) {
      if (!shouldPersistProviderEvent(stream, event)) return;
      const rateLimitUpdate = rateLimitUpdateFingerprint(event);
      if (rateLimitUpdate !== null) {
        if (
          rateLimitFingerprintBySession.get(rateLimitUpdate.providerSessionId) ===
          rateLimitUpdate.fingerprint
        ) {
          return;
        }
        // Refresh insertion order so eviction drops the least recently updated session.
        rateLimitFingerprintBySession.delete(rateLimitUpdate.providerSessionId);
        rateLimitFingerprintBySession.set(
          rateLimitUpdate.providerSessionId,
          rateLimitUpdate.fingerprint,
        );
        while (rateLimitFingerprintBySession.size > MAX_TRACKED_RATE_LIMIT_SESSIONS) {
          const oldest = rateLimitFingerprintBySession.keys().next().value;
          if (oldest === undefined) break;
          rateLimitFingerprintBySession.delete(oldest);
        }
      }
      let payload = yield* serializeEvent(boundProviderEventForLogging(event));
      if (payload === undefined) return;
      // Escaping can expand strings beyond their input size.
      if (Buffer.byteLength(payload) > MAX_RECORD_CHARACTERS) {
        payload = yield* serializeEvent(summarizeProviderEvent(event));
        if (payload === undefined) return;
      }

      const observedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
      const line = `[${observedAt}] ${resolveStreamLabel(stream)}: ${payload}\n`;
      const bytes = Buffer.byteLength(line);
      const threadSegment = resolveThreadSegment(threadId);
      yield* enqueue({ stream, threadSegment, line, bytes });
    });

    const view = {
      filePath,
      write,
      close: () => Effect.void,
    } satisfies ProviderEventLoggers.EventNdjsonLogger;
    loggerViews.set(stream, view);
    return view;
  };

  return { filePath, logger, close: () => shutdown } satisfies EventNdjsonLogStore;
});
