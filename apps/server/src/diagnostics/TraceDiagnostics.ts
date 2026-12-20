import type {
  ServerTraceDiagnosticsErrorKind,
  ServerTraceDiagnosticsFailureSummary,
  ServerTraceDiagnosticsLogEvent,
  ServerTraceDiagnosticsRecentFailure,
  ServerTraceDiagnosticsResult,
  ServerTraceDiagnosticsSpanOccurrence,
  ServerTraceDiagnosticsSpanSummary,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

interface TraceEventLike {
  readonly name?: unknown;
  readonly timeUnixNano?: unknown;
  readonly attributes?: unknown;
}

export interface TraceDiagnosticsOptions {
  readonly traceFilePath: string;
  readonly maxFiles: number;
  readonly slowSpanThresholdMs?: number;
  readonly readAt?: DateTime.Utc;
}

export class TraceFileReadError extends Schema.TaggedError<
  TraceFileReadError,
  { readonly brand: unique symbol }
>()("TraceFileReadError", {
  traceFilePath: Schema.String,
  causeTag: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read local trace file '${this.traceFilePath}'.`;
  }
}

export class TraceDiagnostics extends Context.Service<
  TraceDiagnostics,
  {
    readonly read: (
      options: TraceDiagnosticsOptions,
    ) => Effect.Effect<ServerTraceDiagnosticsResult>;
  }
>()("t3/diagnostics/TraceDiagnostics") {}

interface TraceDiagnosticsErrorSummary {
  readonly kind: ServerTraceDiagnosticsErrorKind;
  readonly message: string;
}

const DEFAULT_SLOW_SPAN_THRESHOLD_MS = 1_000;
const TOP_LIMIT = 10;
const SUB_THRESHOLD_CANDIDATE_LIMIT = TOP_LIMIT * 10;
const RECENT_LIMIT = 20;

// Spans that wrap a process, connection, whole-turn wait, or long poll measure residency rather than one request.
const LIFECYCLE_SPAN_NAMES: ReadonlySet<string> = new Set([
  "desktop.app",
  "runBackendProcess",
  "desktop.backendProcess.awaitExit",
  "LoopbackTunnel.serve",
  "session/prompt",
  "elicitation/create",
  "AcpAdapter.requestUserInputWithAdmission",
  "ThreadManagementService.waitForThread",
  "OrchestratorMcpService.waitForThread",
  "WechatBridge.receive",
  "WechatClient.updates",
]);

// User-paced install and interactive sign-in workflows exclude their whole subtree from slow-request counts.
const WORKFLOW_SPAN_NAMES: ReadonlySet<string> = new Set([
  "CodexInstallation.install",
  "AntigravityInstallation.install",
  "AntigravityAuth.runSignIn",
  "DeviceToolchain.installTool",
]);

function isLifecycleSpan(name: string): boolean {
  return LIFECYCLE_SPAN_NAMES.has(name) || name.endsWith("Adapter.prompt");
}

function isWorkflowSpan(name: string): boolean {
  return WORKFLOW_SPAN_NAMES.has(name);
}

// A 101 response keeps a WebSocket open for as long as the client subscribes.
function isUpgradeConnection(attributes: Readonly<Record<string, unknown>>): boolean {
  return attributes["http.response.status_code"] === 101;
}

function isLongPollRequest(attributes: Readonly<Record<string, unknown>>): boolean {
  return (
    attributes["t3.trace.long_poll"] === true || attributes["url.path"] === "/ilink/bot/getupdates"
  );
}

const STREAMING_SUBSCRIPTION_METHODS: ReadonlySet<string> = new Set([
  "terminal.observe",
  "terminal.attach",
  "server.getStorageCleanupReport",
  "server.getDatabaseStorage",
  "workflows.counts",
]);

// Streaming RPC subscriptions stay open for the life of a view or socket rather than one request.
function isStreamingSubscriptionSpan(
  name: string,
  attributes: Readonly<Record<string, unknown>>,
): boolean {
  if (name === "EnvironmentRpc.subscribe") return true;
  if (attributes["rpc.system.name"] !== "effect_rpc" && attributes["rpc.system"] !== "effect-rpc") {
    return false;
  }
  const rpcMethod = toStringValue(attributes["rpc.method"]);
  const method = rpcMethod ?? (name.startsWith("ws.rpc.") ? name.slice("ws.rpc.".length) : name);
  return (
    STREAMING_SUBSCRIPTION_METHODS.has(method) ||
    method
      .split(".")
      .some(
        (segment) =>
          segment === "subscribe" ||
          /^subscribe[A-Z]/u.test(segment) ||
          /[a-z]Subscribe$/u.test(segment),
      )
  );
}

/** The first line of a cause, so stack frames do not split one root cause into many entries. */
function summarizeFailureCause(cause: string): string {
  const firstLine = cause.split("\n")[0]?.trim() ?? "";
  return firstLine.length > 0 ? firstLine.slice(0, 240) : "Failure";
}

export function toRotatedTracePaths(
  traceFilePath: string,
  maxFiles: number,
): ReadonlyArray<string> {
  const backupCount = Math.max(0, Math.floor(maxFiles));
  const backups = Array.from(
    { length: backupCount },
    (_, index) => `${traceFilePath}.${backupCount - index}`,
  );
  return [...backups, traceFilePath];
}

function isRecordObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function toStringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function toNumberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toBigIntValue(value: unknown): bigint | null {
  const text = toStringValue(value);
  if (!text) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function unixNanoToDateTime(value: bigint | null): DateTime.Utc | null {
  if (value === null) return null;
  return Option.getOrNull(DateTime.make(Number(value / 1_000_000n)));
}

function readExitTag(exit: unknown): string | null {
  if (!isRecordObject(exit) || !("_tag" in exit)) return null;
  return toStringValue(exit._tag);
}

function readExitCause(exit: unknown): string {
  if (!isRecordObject(exit) || !("cause" in exit)) return "Failure";
  return toStringValue(exit.cause)?.trim() ?? "Failure";
}

function isCauseDoneStatusMessage(message: unknown): boolean {
  const text = toStringValue(message);
  if (!text) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecordObject(parsed) && parsed._tag === "Done" && "~effect/Cause/Done" in parsed;
  } catch {
    return false;
  }
}

function isTraceEvent(value: unknown): value is TraceEventLike {
  return typeof value === "object" && value !== null;
}

function readEventAttributes(event: TraceEventLike): Readonly<Record<string, unknown>> {
  return typeof event.attributes === "object" && event.attributes !== null
    ? (event.attributes as Readonly<Record<string, unknown>>)
    : {};
}

function makeEmptyDiagnostics(input: {
  readonly traceFilePath: string;
  readonly scannedFilePaths: ReadonlyArray<string>;
  readonly readAt: DateTime.Utc;
  readonly slowSpanThresholdMs: number;
  readonly error?: TraceDiagnosticsErrorSummary;
  readonly partialFailure?: boolean;
}): ServerTraceDiagnosticsResult {
  return {
    traceFilePath: input.traceFilePath,
    scannedFilePaths: [...input.scannedFilePaths],
    readAt: input.readAt,
    recordCount: 0,
    parseErrorCount: 0,
    firstSpanAt: Option.none(),
    lastSpanAt: Option.none(),
    failureCount: 0,
    interruptionCount: 0,
    slowSpanThresholdMs: input.slowSpanThresholdMs,
    slowSpanCount: 0,
    logLevelCounts: {},
    topSpansByCount: [],
    slowestSpans: [],
    commonFailures: [],
    latestFailures: [],
    latestWarningAndErrorLogs: [],
    partialFailure: input.partialFailure ? Option.some(true) : Option.none(),
    error: Option.fromNullishOr(input.error),
  };
}

function isNotFoundError(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "NotFound";
}

function insertBounded<A>(
  items: A[],
  item: A,
  limit: number,
  order: (left: A, right: A) => number,
): void {
  if (items.length >= limit && order(item, items[items.length - 1]!) >= 0) {
    return;
  }

  items.push(item);
  items.sort(order);
  if (items.length > limit) {
    items.length = limit;
  }
}

interface SlowSpanCandidate {
  readonly occurrence: ServerTraceDiagnosticsSpanOccurrence;
  readonly spanKey: string;
  readonly parentSpanKey: string | null;
  readonly startNs: bigint;
  readonly endNs: bigint;
}

interface SpanTiming {
  readonly durationMs: number;
  readonly startNs: bigint;
  readonly endNs: bigint;
}

const slowestCandidateFirst = (left: SlowSpanCandidate, right: SlowSpanCandidate) =>
  right.occurrence.durationMs - left.occurrence.durationMs;

const latestEndedFirst = (
  left: ServerTraceDiagnosticsRecentFailure,
  right: ServerTraceDiagnosticsRecentFailure,
) => DateTime.toEpochMillis(right.endedAt) - DateTime.toEpochMillis(left.endedAt);

const latestSeenFirst = (
  left: ServerTraceDiagnosticsLogEvent,
  right: ServerTraceDiagnosticsLogEvent,
) => DateTime.toEpochMillis(right.seenAt) - DateTime.toEpochMillis(left.seenAt);

export function makeTraceDiagnosticsAggregator(
  slowSpanThresholdMs = DEFAULT_SLOW_SPAN_THRESHOLD_MS,
) {
  let parseErrorCount = 0;
  let recordCount = 0;
  let failureCount = 0;
  let interruptionCount = 0;
  let firstSpanAt: DateTime.Utc | null = null;
  let lastSpanAt: DateTime.Utc | null = null;

  const spansByName = new Map<
    string,
    { count: number; failureCount: number; totalDurationMs: number; maxDurationMs: number }
  >();
  const failuresByKey = new Map<string, ServerTraceDiagnosticsFailureSummary>();
  // Effect ends a failing child before its parent, so this marks spans that only replay one.
  const spansWithFailedChild = new Set<string>();
  // Only slow spans can dominate a slow span; keeping fast spans out bounds memory on rotated logs.
  const parentBySlowSpanKey = new Map<string, string>();
  const slowEligibleBySpanKey = new Map<string, SpanTiming>();
  const excludedWorkflowSpanKeys = new Set<string>();
  const latestFailures: ServerTraceDiagnosticsRecentFailure[] = [];
  const slowCandidates: SlowSpanCandidate[] = [];
  const subThresholdCandidates: SlowSpanCandidate[] = [];
  const latestWarningAndErrorLogs: ServerTraceDiagnosticsLogEvent[] = [];
  const logLevelCounts: Record<string, number> = {};

  const addLine = (line: string) => {
    if (line.trim().length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parseErrorCount += 1;
      return;
    }

    if (!isRecordObject(parsed)) {
      parseErrorCount += 1;
      return;
    }

    const name = toStringValue(parsed.name);
    const traceId = toStringValue(parsed.traceId);
    const spanId = toStringValue(parsed.spanId);
    const parentSpanId = toStringValue(parsed.parentSpanId);
    const durationMs = toNumberValue(parsed.durationMs);
    const endNs = toBigIntValue(parsed.endTimeUnixNano);
    const parsedStartNs = toBigIntValue(parsed.startTimeUnixNano);
    const endedAt = unixNanoToDateTime(endNs);
    const startedAt = unixNanoToDateTime(parsedStartNs);

    if (!name || !traceId || !spanId || durationMs === null || endNs === null || !endedAt) {
      parseErrorCount += 1;
      return;
    }
    const startNs = parsedStartNs ?? endNs - BigInt(Math.round(durationMs * 1_000_000));

    recordCount += 1;
    firstSpanAt =
      startedAt && (firstSpanAt === null || DateTime.isLessThan(startedAt, firstSpanAt))
        ? startedAt
        : firstSpanAt;
    lastSpanAt =
      lastSpanAt === null || DateTime.isGreaterThan(endedAt, lastSpanAt) ? endedAt : lastSpanAt;

    const exitTag = readExitTag(parsed.exit);
    const status = isRecordObject(parsed.status) ? parsed.status : {};
    const attributes = isRecordObject(parsed.attributes) ? parsed.attributes : {};
    const isCauseDone =
      exitTag !== "Failure" && status.code === "2" && isCauseDoneStatusMessage(status.message);
    const isFailure = exitTag === "Failure" || (status.code === "2" && !isCauseDone);
    const isInterrupted =
      exitTag === "Interrupted" ||
      attributes["effect.fiber.interrupted"] === true ||
      (status.code === "1" && status.message === "Interrupted");
    if (isInterrupted) interruptionCount += 1;

    const spanSummary = spansByName.get(name) ?? {
      count: 0,
      failureCount: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
    spanSummary.count += 1;
    spanSummary.totalDurationMs += durationMs;
    spanSummary.maxDurationMs = Math.max(spanSummary.maxDurationMs, durationMs);
    if (isFailure) spanSummary.failureCount += 1;
    spansByName.set(name, spanSummary);

    const spanKey = `${traceId}\0${spanId}`;
    const parentSpanKey = parentSpanId !== null ? `${traceId}\0${parentSpanId}` : null;
    if (durationMs >= slowSpanThresholdMs && parentSpanKey !== null) {
      parentBySlowSpanKey.set(spanKey, parentSpanKey);
    }
    if (isWorkflowSpan(name)) {
      excludedWorkflowSpanKeys.add(spanKey);
    }

    const spanItem = { name, durationMs, endedAt, traceId, spanId };
    // Interrupted waits, upgrade connections, long-poll waits, and process/turn wrappers last as
    // long as the thing they cover, so their duration is not the latency of one request.
    if (
      !isInterrupted &&
      !isUpgradeConnection(attributes) &&
      !isLongPollRequest(attributes) &&
      !isStreamingSubscriptionSpan(name, attributes) &&
      !isLifecycleSpan(name) &&
      !isWorkflowSpan(name)
    ) {
      const candidate: SlowSpanCandidate = {
        occurrence: spanItem,
        spanKey,
        parentSpanKey,
        startNs,
        endNs,
      };
      if (durationMs >= slowSpanThresholdMs) {
        const existing = slowEligibleBySpanKey.get(spanKey);
        if (existing === undefined || durationMs > existing.durationMs) {
          slowEligibleBySpanKey.set(spanKey, { durationMs, startNs, endNs });
        }
        slowCandidates.push(candidate);
      } else {
        insertBounded(
          subThresholdCandidates,
          candidate,
          SUB_THRESHOLD_CANDIDATE_LIMIT,
          slowestCandidateFirst,
        );
      }
    }

    if (isFailure) {
      const isPropagatedParentFailure = spansWithFailedChild.has(spanKey);
      if (parentSpanId !== null) spansWithFailedChild.add(`${traceId}\0${parentSpanId}`);
      // A parent that only carries its child's failure is not another occurrence of it.
      if (!isPropagatedParentFailure) {
        failureCount += 1;
        const cause =
          exitTag === "Failure"
            ? readExitCause(parsed.exit)
            : (toStringValue(status.message)?.trim() ?? "Failure");
        insertBounded(latestFailures, { ...spanItem, cause }, RECENT_LIMIT, latestEndedFirst);

        const causeSummary = summarizeFailureCause(cause);
        const failureKey = `${name}\0${causeSummary}`;
        const existing = failuresByKey.get(failureKey);
        const isLatestFailure = !existing || DateTime.isGreaterThan(endedAt, existing.lastSeenAt);
        failuresByKey.set(failureKey, {
          name,
          cause: causeSummary,
          count: (existing?.count ?? 0) + 1,
          lastSeenAt: isLatestFailure ? endedAt : existing!.lastSeenAt,
          traceId: isLatestFailure ? traceId : existing!.traceId,
          spanId: isLatestFailure ? spanId : existing!.spanId,
        });
      }
    }

    if (Array.isArray(parsed.events)) {
      for (const rawEvent of parsed.events) {
        if (!isTraceEvent(rawEvent)) continue;
        const attributes = readEventAttributes(rawEvent);
        const level = toStringValue(attributes["effect.logLevel"]);
        if (!level) continue;

        logLevelCounts[level] = (logLevelCounts[level] ?? 0) + 1;
        const normalizedLevel = level.toLowerCase();
        if (
          normalizedLevel !== "warning" &&
          normalizedLevel !== "warn" &&
          normalizedLevel !== "error" &&
          normalizedLevel !== "fatal"
        ) {
          continue;
        }

        const seenAt = unixNanoToDateTime(toBigIntValue(rawEvent.timeUnixNano)) ?? endedAt;
        const message = toStringValue(rawEvent.name)?.trim() ?? "Log event";
        insertBounded(
          latestWarningAndErrorLogs,
          { spanName: name, level, message, seenAt, traceId, spanId },
          RECENT_LIMIT,
          latestSeenFirst,
        );
      }
    }
  };

  const finish = (input: {
    readonly traceFilePath: string;
    readonly scannedFilePaths: ReadonlyArray<string>;
    readonly readAt: DateTime.Utc;
    readonly error?: TraceDiagnosticsErrorSummary;
    readonly partialFailure?: boolean;
  }): ServerTraceDiagnosticsResult => {
    const subThresholdParentBySpanKey = new Map<string, string>();
    const subThresholdEligibleBySpanKey = new Map<string, SpanTiming>();
    for (const candidate of subThresholdCandidates) {
      if (candidate.parentSpanKey !== null) {
        subThresholdParentBySpanKey.set(candidate.spanKey, candidate.parentSpanKey);
      }
      const existing = subThresholdEligibleBySpanKey.get(candidate.spanKey);
      if (existing === undefined || candidate.occurrence.durationMs > existing.durationMs) {
        subThresholdEligibleBySpanKey.set(candidate.spanKey, {
          durationMs: candidate.occurrence.durationMs,
          startNs: candidate.startNs,
          endNs: candidate.endNs,
        });
      }
    }

    const hasDominatingAncestor = (candidate: SlowSpanCandidate): boolean => {
      const visited = new Set<string>([candidate.spanKey]);
      let ancestorKey = candidate.parentSpanKey;
      while (ancestorKey !== undefined && ancestorKey !== null && !visited.has(ancestorKey)) {
        visited.add(ancestorKey);
        if (excludedWorkflowSpanKeys.has(ancestorKey)) {
          return true;
        }
        const ancestor =
          slowEligibleBySpanKey.get(ancestorKey) ?? subThresholdEligibleBySpanKey.get(ancestorKey);
        if (
          ancestor !== undefined &&
          ancestor.durationMs >= candidate.occurrence.durationMs &&
          ancestor.startNs <= candidate.startNs &&
          ancestor.endNs >= candidate.endNs
        ) {
          return true;
        }
        ancestorKey =
          parentBySlowSpanKey.get(ancestorKey) ??
          subThresholdParentBySpanKey.get(ancestorKey) ??
          null;
      }
      return false;
    };

    const slowestSpans: ServerTraceDiagnosticsSpanOccurrence[] = [];
    const seenSpanKeys = new Set<string>();
    let slowSpanCount = 0;
    for (const candidate of slowCandidates.toSorted(slowestCandidateFirst)) {
      if (seenSpanKeys.has(candidate.spanKey)) continue;
      if (hasDominatingAncestor(candidate)) continue;
      seenSpanKeys.add(candidate.spanKey);
      slowSpanCount += 1;
      if (slowestSpans.length < TOP_LIMIT) {
        slowestSpans.push(candidate.occurrence);
      }
    }
    if (slowestSpans.length < TOP_LIMIT) {
      for (const candidate of subThresholdCandidates.toSorted(slowestCandidateFirst)) {
        if (slowestSpans.length >= TOP_LIMIT) break;
        if (seenSpanKeys.has(candidate.spanKey)) continue;
        if (!hasDominatingAncestor(candidate)) {
          seenSpanKeys.add(candidate.spanKey);
          slowestSpans.push(candidate.occurrence);
        }
      }
    }

    const topSpansByCount: ServerTraceDiagnosticsSpanSummary[] = [...spansByName.entries()]
      .map(([name, span]) => ({
        name,
        count: span.count,
        failureCount: span.failureCount,
        totalDurationMs: span.totalDurationMs,
        averageDurationMs: span.count > 0 ? span.totalDurationMs / span.count : 0,
        maxDurationMs: span.maxDurationMs,
      }))
      .toSorted(
        (left, right) => right.count - left.count || right.maxDurationMs - left.maxDurationMs,
      )
      .slice(0, TOP_LIMIT);

    return {
      traceFilePath: input.traceFilePath,
      scannedFilePaths: input.scannedFilePaths,
      readAt: input.readAt,
      recordCount,
      parseErrorCount,
      firstSpanAt: Option.fromNullishOr(firstSpanAt),
      lastSpanAt: Option.fromNullishOr(lastSpanAt),
      failureCount,
      interruptionCount,
      slowSpanThresholdMs,
      slowSpanCount,
      logLevelCounts,
      topSpansByCount,
      slowestSpans,
      commonFailures: [...failuresByKey.values()]
        .toSorted(
          (left, right) =>
            right.count - left.count ||
            DateTime.toEpochMillis(right.lastSeenAt) - DateTime.toEpochMillis(left.lastSeenAt),
        )
        .slice(0, TOP_LIMIT),
      latestFailures,
      latestWarningAndErrorLogs,
      partialFailure: input.partialFailure ? Option.some(true) : Option.none(),
      error: Option.fromNullishOr(input.error),
    };
  };

  return { addLine, finish };
}

/** Succeeds with false if the file is absent. */
export function streamTraceFileLines(
  fileSystem: FileSystem.FileSystem,
  path: string,
  onLine: (line: string) => void,
): Effect.Effect<boolean, TraceFileReadError> {
  return fileSystem.stream(path).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEachArray((lines) => Effect.sync(() => lines.forEach(onLine))),
    Effect.as(true),
    Effect.catchTags({
      PlatformError: (cause) =>
        isNotFoundError(cause)
          ? Effect.succeed(false)
          : Effect.fail(
              new TraceFileReadError({
                traceFilePath: path,
                causeTag: cause.reason._tag,
                cause,
              }),
            ),
    }),
  );
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;

  const read: TraceDiagnostics["Service"]["read"] = Effect.fn("TraceDiagnostics.read")(
    function* (options) {
      const readAt = options.readAt ?? (yield* DateTime.now);
      const slowSpanThresholdMs = options.slowSpanThresholdMs ?? DEFAULT_SLOW_SPAN_THRESHOLD_MS;
      const paths = toRotatedTracePaths(options.traceFilePath, options.maxFiles);
      const aggregator = makeTraceDiagnosticsAggregator(slowSpanThresholdMs);
      const results = yield* Effect.forEach(
        paths,
        (path) =>
          streamTraceFileLines(fileSystem, path, aggregator.addLine).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to read local trace file.").pipe(
                Effect.annotateLogs({
                  traceFilePath: cause.traceFilePath,
                  errorTag: cause._tag,
                  causeTag: cause.causeTag,
                }),
              ),
            ),
            Effect.result,
          ),
        { concurrency: 1 },
      );
      const foundFile = results.some((result) => Result.isSuccess(result) && result.success);
      const readFailure = results.find(Result.isFailure);
      const readFailureError = readFailure
        ? ({
            kind: "trace-file-read-failed",
            message: readFailure.failure.message,
          } satisfies TraceDiagnosticsErrorSummary)
        : undefined;

      if (!foundFile) {
        return makeEmptyDiagnostics({
          traceFilePath: options.traceFilePath,
          scannedFilePaths: paths,
          readAt,
          slowSpanThresholdMs,
          error:
            readFailureError ??
            ({
              kind: "trace-file-not-found",
              message: "No local trace files were found.",
            } satisfies TraceDiagnosticsErrorSummary),
        });
      }

      return aggregator.finish({
        traceFilePath: options.traceFilePath,
        scannedFilePaths: paths,
        readAt,
        ...(readFailureError ? { partialFailure: true, error: readFailureError } : {}),
      });
    },
  );

  return TraceDiagnostics.of({ read });
});

export const layer = Layer.effect(TraceDiagnostics, make);

export const readTraceDiagnostics = Effect.fn("TraceDiagnostics.readTraceDiagnostics")(function* (
  options: TraceDiagnosticsOptions,
): Effect.fn.Return<ServerTraceDiagnosticsResult, never, TraceDiagnostics> {
  const diagnostics = yield* TraceDiagnostics;
  return yield* diagnostics.read(options);
});
