import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type { ResetCreditAutoUse } from "@t3tools/contracts/settings";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Whether a thread limited until `limitResetAt` should spend one of `credits` now. */
export function shouldAutoUseResetCredit(
  mode: ResetCreditAutoUse,
  credits: ServerProviderResetCredits | undefined,
  limitResetAt: string | null | undefined,
): boolean {
  if (mode === "off" || !credits || credits.availableCount === 0) return false;
  if (mode === "whenLimited") return true;
  const expiresMs = credits.nextExpiresAt ? Date.parse(credits.nextExpiresAt) : Number.NaN;
  const resetMs = limitResetAt ? Date.parse(limitResetAt) : Number.NaN;
  return Number.isFinite(expiresMs) && Number.isFinite(resetMs) && expiresMs <= resetMs;
}

const affectsAutoUse = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const due = DueHint.make();
  // One redemption per limited run, so a provider that keeps refusing cannot loop.
  const attempted = new Set<string>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsAutoUse(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("ResetCreditAutoUseWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const mode = (yield* settings.getSettings).autoUseResetCredits;
    if (mode !== "off") {
      const limited = yield* projections.getLimitRecoveryCandidates({
        now,
        autoResume: false,
        snooze: false,
        activeLimitsOnly: true,
      });
      const byInstance = Map.groupBy(
        limited.filter(
          (thread) =>
            thread.latestRunId !== null &&
            thread.archivedAt === null &&
            thread.settledOverride !== "settled" &&
            thread.pendingRuntimeRequest === null &&
            !attempted.has(`${thread.id}:${thread.latestRunId}`),
        ),
        (thread) => thread.providerInstanceId,
      );
      for (const [instanceId, group] of byInstance) {
        const instance = yield* instances.getInstance(instanceId);
        if (!instance?.enabled || instance.consumeResetCredit === undefined) continue;
        const credits = (yield* instance.snapshot.getSnapshot).usageLimits?.resetCredits;
        const eligible = group.filter((thread) =>
          shouldAutoUseResetCredit(mode, credits, thread.usageLimitResetAt),
        );
        if (eligible.length === 0) continue;
        for (const thread of eligible) attempted.add(`${thread.id}:${thread.latestRunId}`);
        const outcome = yield* instance.consumeResetCredit(undefined).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.reset-credit-auto-use.redeem-failed", {
              instanceId,
              cause,
            }).pipe(Effect.as(null)),
          ),
        );
        // "nothingToReset" means the limit already lifted; limit recovery owns that case.
        if (outcome !== "reset") continue;
        for (const thread of eligible) {
          const identity = `reset-credit-resume:${thread.id}:${thread.latestRunId}`;
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(identity),
              messageId: MessageId.make(identity),
              threadId: thread.id,
              // A prompted turn, like limit auto-resume: native resume is not on every provider.
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.reset-credit-auto-use.resume-failed", {
                  threadId: thread.id,
                  cause,
                }),
              ),
            );
        }
      }
    }
    yield* due.record(readVersion, Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("reset-credit-auto-use", sweep());
  }),
);
