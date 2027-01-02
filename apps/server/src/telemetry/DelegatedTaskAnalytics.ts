/**
 * Record one `mcp.delegated_task.finished` event per app-owned task reaching final status.
 *
 * @module DelegatedTaskAnalytics
 */
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { scrubModelId } from "@t3tools/shared/telemetryScrub";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { crossProvider, providerDimensions } from "./ProviderDimensions.ts";

type SubagentEvent = Extract<OrchestrationV2DomainEvent, { readonly type: "subagent.updated" }>;

const FINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

// The bound `ProviderUsageAnalytics` puts on its tracked runs.
const MAX_TRACKED_TASKS = 2_048;

/** A finished task whose report is not queued yet, with the consent its finish was seen under. */
interface PendingReport {
  readonly consent: AnalyticsService.TelemetryConsent;
  /** Absent until the parent lookup succeeds. */
  readonly properties?: Readonly<Record<string, unknown>>;
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const analytics = yield* AnalyticsService.AnalyticsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  // A task is re-reported with the same final status; count it once per process. A `null`
  // report needs nothing more: it is queued, or the task finished while telemetry was off.
  const finished = new Map<
    string,
    { readonly completedAt: number; readonly report: PendingReport | null }
  >();
  // The latest completion among the tasks `finished` has dropped. A final update for an unknown
  // task may repeat one of them unless the task completed later, as one recovered after a
  // restart does, or this process saw it unfinished, which also holds when the clock went back.
  let forgottenThrough: number | undefined;
  const unfinished = new Set<string>();

  const describe = Effect.fnUntraced(function* (task: SubagentEvent["payload"]) {
    const parent = yield* orchestrator.getThreadShell(task.threadId);
    const providers = yield* registry.getProviders;
    const parentDimensions =
      parent === null
        ? { provider: "unknown" }
        : providerDimensions(providers, parent.modelSelection);
    const child = providerDimensions(providers, {
      instanceId: task.providerInstanceId,
      model: task.model ?? "",
    });
    const cross = crossProvider(parentDimensions.provider, child.provider);
    const durationSeconds =
      task.startedAt !== null && task.completedAt !== null
        ? Math.max(
            0,
            Math.round(
              (DateTime.toEpochMillis(task.completedAt) - DateTime.toEpochMillis(task.startedAt)) /
                1000,
            ),
          )
        : undefined;
    return {
      status: task.status,
      callerProvider: parentDimensions.provider,
      ...(parentDimensions.model === undefined ? {} : { callerModel: parentDimensions.model }),
      // Raw model names are Full only: `eventProjection.ts` drops them at Minimal.
      callerRawModel: parent === null ? undefined : scrubModelId(parent.modelSelection.model),
      targetRawModel: task.model == null ? undefined : scrubModelId(task.model),
      targetProvider: child.provider,
      ...(child.model === undefined ? {} : { targetModel: child.model }),
      ...(cross === undefined ? {} : { crossProvider: cross }),
      ...(task.completionWake === undefined ? {} : { completionWake: task.completionWake }),
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
    };
  });

  // Runs for every subagent update; most return early, so avoid a span per event.
  const onSubagent = Effect.fnUntraced(
    function* (event: SubagentEvent) {
      const task = event.payload;
      if (task.origin !== "app_owned") return;
      const known = finished.get(task.id);
      if (!FINAL_STATUSES.has(task.status)) {
        if (known !== undefined) return;
        unfinished.add(task.id);
        if (unfinished.size > MAX_TRACKED_TASKS) unfinished.delete(unfinished.keys().next().value!);
        return;
      }
      const completedAt =
        task.completedAt === null
          ? Number.NEGATIVE_INFINITY
          : DateTime.toEpochMillis(task.completedAt);
      let pending = known?.report;
      if (known === undefined) {
        const finishing = unfinished.delete(task.id);
        if (forgottenThrough !== undefined && completedAt <= forgottenThrough && !finishing) return;
        // Read before the parent lookup: the report never gains from consent raised after the
        // finish, and a task that finished while telemetry was off is never reported.
        const consent = yield* analytics.consent;
        pending = consent.tier === "off" ? null : { consent };
        finished.set(task.id, { completedAt, report: pending });
        if (finished.size > MAX_TRACKED_TASKS) {
          const [oldest, dropped] = finished.entries().next().value!;
          finished.delete(oldest);
          forgottenThrough = Math.max(forgottenThrough ?? dropped.completedAt, dropped.completedAt);
        }
      }
      if (pending == null) return;
      // A failed lookup or a refused record leaves the next final update to report it.
      const properties = pending.properties ?? (yield* describe(task));
      const queued = yield* analytics.record(
        "mcp.delegated_task.finished",
        properties,
        pending.consent,
      );
      if (finished.has(task.id)) {
        finished.set(task.id, {
          completedAt,
          report: queued ? null : { consent: pending.consent, properties },
        });
      }
    },
    (effect) => effect.pipe(Effect.ignoreCause),
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
      event.type === "subagent.updated" ? onSubagent(event) : Effect.void,
    ),
  );
});

export const layer = Layer.effectDiscard(make);
