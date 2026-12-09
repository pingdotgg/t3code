import type { ProviderSessionId, ResourceTelemetryProcess } from "@t3tools/contracts";
import type { CodexAppServerProtocolLogEvent } from "effect-codex-app-server/protocol";
import { CLIENT_REQUEST_METHODS } from "effect-codex-app-server/rpc";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";

const MAX_PENDING_REQUESTS = 32;
const MAX_RECENT_ERRORS = 8;
const MAX_PROCESSES = 32;
const STDERR_ERROR_PATTERNS = [
  ["transport_timeout", /KeepAliveTimedOut|keep.?alive.*timed?\s*out/i],
  [
    "transport_closed",
    /broken pipe|connection reset|stream closed|code-mode (?:host transport failed|session closed)/i,
  ],
  ["transport_protocol_error", /h2 protocol error|HTTP\/2 protocol error/i],
  ["exec_runtime_replaced", /exec runtime was replaced/i],
  ["out_of_memory", /out of memory|allocation failed/i],
  ["panic", /panicked at|fatal runtime error/i],
] as const;

function processTree(processes: ReadonlyArray<ResourceTelemetryProcess>, pid: number) {
  const byPid = new Map(processes.map((entry) => [entry.identity.pid, entry]));
  const children = new Map<number, Array<number>>();
  for (const entry of processes) {
    const siblings = children.get(entry.ppid) ?? [];
    siblings.push(entry.identity.pid);
    children.set(entry.ppid, siblings);
  }
  const queue = [pid];
  const visited = new Set<number>();
  const entries = [];
  while (queue.length > 0 && entries.length < MAX_PROCESSES) {
    const next = queue.shift();
    if (next === undefined) break;
    if (visited.has(next)) continue;
    visited.add(next);
    const entry = byPid.get(next);
    if (entry !== undefined) {
      entries.push({
        pid: entry.identity.pid,
        startTimeMs: entry.identity.startTimeMs,
        ppid: entry.ppid,
        status: entry.status.slice(0, 32),
        cpuPercent: entry.cpuPercent,
        residentBytes: entry.residentBytes,
        peakResidentBytes: entry.peakResidentBytes,
        virtualBytes: entry.virtualBytes,
        runTimeMs: entry.runTimeMs,
      });
    }
    queue.push(...(children.get(next) ?? []));
  }
  return { entries, truncated: queue.length > 0 };
}

export const make = Effect.fn("CodexStallDiagnostics.make")(function* (input: {
  readonly pid: number;
  readonly providerSessionId: ProviderSessionId;
}) {
  const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
  const hostResources = yield* HostResources.HostResources;
  const pending = new Map<
    string | number,
    { readonly method: string; readonly startedAt: number }
  >();
  const recentErrors: Array<{
    readonly at: number;
    readonly category: string;
    readonly code?: number;
  }> = [];
  let droppedRequests = 0;
  let lastIncomingAt: number | null = null;
  let stderrTail = "";
  const decoder = new TextDecoder();
  const recordError = (at: number, category: string, code?: number) => {
    recentErrors.push({ at, category, ...(code === undefined ? {} : { code }) });
    if (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.shift();
  };

  // Protocol and stderr chunks already have tracing boundaries; avoid spans on the streaming path.
  const observeProtocol = Effect.fnUntraced(function* (event: CodexAppServerProtocolLogEvent) {
    if (event.stage === "raw") return;
    const now = yield* Clock.currentTimeMillis;
    if (event.direction === "incoming") lastIncomingAt = now;
    if (event.stage === "decode_failed") {
      recordError(now, "protocol_decode_failed");
      return;
    }
    if (!Predicate.isObject(event.payload)) return;
    const { id, method, error } = event.payload;
    if (typeof id !== "string" && typeof id !== "number") return;
    if (event.direction === "outgoing" && typeof method === "string") {
      if (pending.size === MAX_PENDING_REQUESTS && !pending.has(id)) {
        droppedRequests++;
        return;
      }
      pending.set(id, {
        method: Object.hasOwn(CLIENT_REQUEST_METHODS, method) ? method : "unknown",
        startedAt: now,
      });
    } else if (event.direction === "incoming" && method === undefined) {
      pending.delete(id);
      if (Predicate.isObject(error)) {
        recordError(now, "rpc_error", typeof error.code === "number" ? error.code : undefined);
      }
    }
  });
  const observeStderr = Effect.fnUntraced(function* (chunk: Uint8Array) {
    const text = decoder.decode(chunk, { stream: true });
    const window = stderrTail + text;
    const now = yield* Clock.currentTimeMillis;
    let consumed = 0;
    for (const [category, pattern] of STDERR_ERROR_PATTERNS) {
      const match = pattern.exec(window);
      if (match !== null) {
        recordError(now, category);
        consumed = Math.max(consumed, match.index + match[0].length);
      }
    }
    // Keep only enough overlap to recognize error markers split between chunks; never publish stderr.
    stderrTail = window.slice(Math.max(consumed, window.length - 128));
  });

  const snapshot = Effect.gen(function* () {
    const [resources, host] = yield* Effect.all(
      [
        telemetry.refresh.pipe(
          Effect.timeoutOption("500 millis"),
          Effect.catch(() => Effect.succeedNone),
          Effect.flatMap((fresh) =>
            Option.isSome(fresh) ? Effect.succeed(fresh.value) : telemetry.latest,
          ),
          Effect.timeoutOption("1 second"),
          Effect.catchCause(() => Effect.succeedNone),
        ),
        hostResources.read.pipe(
          Effect.timeoutOption("1 second"),
          Effect.catchCause(() => Effect.succeedNone),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const capturedAt = yield* Clock.currentTimeMillis;
    return {
      pid: input.pid,
      capturedAt,
      lastIncomingAgeMs: lastIncomingAt === null ? null : Math.max(0, capturedAt - lastIncomingAt),
      pendingRequests: [...pending.values()].map(({ method, startedAt }) => ({
        method,
        ageMs: Math.max(0, capturedAt - startedAt),
      })),
      droppedRequests,
      recentErrors: [...recentErrors],
      host: Option.getOrNull(host),
      resources: Option.isSome(resources)
        ? {
            sampledAt: DateTime.toEpochMillis(resources.value.readAt),
            nativeStatus: resources.value.health.native.status,
            ...processTree(resources.value.processes, input.pid),
          }
        : null,
    };
  });
  const capture = Effect.fn("CodexStallDiagnostics.capture")(function* () {
    const diagnostics = yield* snapshot;
    yield* Effect.logWarning("orchestration-v2.codex-stall-diagnostics", {
      providerSessionId: input.providerSessionId,
      ...diagnostics,
    });
  });
  return { observeProtocol, observeStderr, snapshot, capture };
});
