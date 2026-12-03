import * as NodeNet from "node:net";

import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type ThreadId,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** An outage longer than this ends the wait; the thread stays failed for a person to continue. */
export const NETWORK_RECOVERY_WINDOW_MS = 12 * 60 * 60 * 1_000;
const PROBE_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_BACKOFF_MS = 30 * 60 * 1_000;
/** A thread not resumed for this long starts a fresh backoff: the next failure is a new outage. */
const BACKOFF_RESET_MS = 60 * 60 * 1_000;

const PROBE_HOSTS = ["api.anthropic.com", "chatgpt.com", "api.openai.com"] as const;

const NETWORK_CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was cut short because this machine lost its internet connection; it is back now. A command or other action the turn started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

// Node and undici error codes and the wording Claude Code and Codex use when the host is offline.
const NETWORK_FAILURE_PATTERN =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b|can't reach the api server|unable to connect to api|api error: connection error|fetch failed|getaddrinfo|network is unreachable|error sending request for url|stream disconnected before completion/i;

/** True when a turn failed because the API could not be reached, not because the API refused it. */
export function isNetworkOutageFailure(failure: OrchestrationV2ProviderFailure): boolean {
  if (failure.class === "usage_limit" || failure.class === "permission_error") return false;
  return NETWORK_FAILURE_PATTERN.test(failure.message);
}

function networkResumeCommand(
  candidate: ProjectionStore.ProjectionNetworkRecoveryCandidate,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> {
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`command:network-resume:${candidate.runId}`),
    messageId: MessageId.make(`message:network-resume:${candidate.runId}`),
    threadId: candidate.threadId,
    text: NETWORK_CONTINUE_PROMPT,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "The internet connection is back and this turn resumed",
      detail: NETWORK_CONTINUE_PROMPT,
    },
    attachments: [],
    modelSelection: candidate.run.modelSelection,
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

interface Backoff {
  readonly attempts: number;
  readonly lastResumeAtMs: number;
}

/** Resume at once the first time, then wait longer each time the resumed turn fails offline again. */
export function nextResumeAtMs(backoff: Backoff | undefined, nowMs: number): number {
  if (backoff === undefined || nowMs - backoff.lastResumeAtMs >= BACKOFF_RESET_MS) return nowMs;
  return backoff.lastResumeAtMs + Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (backoff.attempts - 1));
}

const connects = (host: string) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.connect({ host, port: 443, timeout: PROBE_TIMEOUT_MS });
    const finish = (reachable: boolean) => {
      socket.destroy();
      resume(Effect.succeed(reachable));
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    return Effect.sync(() => socket.destroy());
  });

/** A TCP connect to a provider API host: resolves DNS and proves a route out, without a request. */
const probeInternet: Effect.Effect<boolean> = Effect.forEach(PROBE_HOSTS, connects, {
  concurrency: "unbounded",
}).pipe(Effect.map((results) => results.some(Boolean)));

const affectsNetworkRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

export const makeSweep = Effect.fn("NetworkOutageRecovery.makeSweep")(function* (
  probe: Effect.Effect<boolean>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  const backoffs = new Map<ThreadId, Backoff>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsNetworkRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("NetworkOutageRecovery.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = (yield* projections.getNetworkRecoveryCandidates(
      DateTime.makeUnsafe(nowMs - NETWORK_RECOVERY_WINDOW_MS),
    )).filter(
      (candidate) =>
        isNetworkOutageFailure(candidate.failure) &&
        (candidate.snoozedUntil === null ||
          DateTime.toEpochMillis(candidate.snoozedUntil) <= nowMs) &&
        resolveProjectSettings(preferences, candidate.projectId).settings
          .continueThreadsAfterServerUpdate,
    );
    for (const threadId of backoffs.keys()) {
      const backoff = backoffs.get(threadId);
      if (backoff !== undefined && nowMs - backoff.lastResumeAtMs >= BACKOFF_RESET_MS)
        backoffs.delete(threadId);
    }
    if (candidates.length === 0) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    const ready = candidates.filter(
      (candidate) => nextResumeAtMs(backoffs.get(candidate.threadId), nowMs) <= nowMs,
    );
    if (ready.length > 0 && (yield* probe)) {
      for (const candidate of ready) {
        const backoff = backoffs.get(candidate.threadId);
        backoffs.set(candidate.threadId, {
          attempts: backoff === undefined ? 1 : backoff.attempts + 1,
          lastResumeAtMs: nowMs,
        });
        yield* Effect.logInfo("orchestration-v2.network-recovery.resume", {
          threadId: candidate.threadId,
          runId: candidate.runId,
        });
        yield* threads.dispatch(networkResumeCommand(candidate)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.network-recovery.dispatch-failed", {
              threadId: candidate.threadId,
              cause,
            }),
          ),
        );
      }
      return;
    }
    const nextResume = Math.min(
      ...candidates.map((candidate) => nextResumeAtMs(backoffs.get(candidate.threadId), nowMs)),
    );
    yield* due.record(readVersion, Math.max(nextResume, nowMs + PROBE_INTERVAL_MS), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep(probeInternet);
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("network-outage-recovery", sweep());
  }),
);
