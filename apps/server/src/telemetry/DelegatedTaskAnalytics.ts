/**
 * Record one `mcp.delegated_task.finished` event per app-owned task reaching final status.
 *
 * @module DelegatedTaskAnalytics
 */
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { sendingTelemetryTier } from "@t3tools/contracts/server";
import { isTelemetryTierBelow, type TelemetryTier } from "@t3tools/contracts/settings";
import { scrubModelId } from "@t3tools/shared/telemetryScrub";
import * as Clock from "effect/Clock";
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

type EventProperties = Readonly<Record<string, unknown>>;

const FINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const MAX_RECENT_TASKS = 2_048;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const analytics = yield* AnalyticsService.AnalyticsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  // A task can be re-reported with the same final status; count each recent task once. A refused
  // event is kept so the next update retries it without another lookup.
  const recent = new Map<
    string,
    "queued" | { readonly finishedAt: number | undefined; readonly properties: EventProperties }
  >();
  // Tasks finished before the tier was last raised are never sent at the higher tier.
  let raisedAt: number | undefined;
  let lastTier: TelemetryTier | undefined;
  yield* analytics.statusChanges.pipe(
    Stream.runForEach((status) =>
      Effect.gen(function* () {
        const tier = sendingTelemetryTier(status);
        if (lastTier !== undefined && isTelemetryTierBelow(lastTier, tier))
          raisedAt = yield* Clock.currentTimeMillis;
        lastTier = tier;
      }),
    ),
    Effect.forkScoped,
  );

  const eventProperties = Effect.fnUntraced(function* (task: SubagentEvent["payload"]) {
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
      if (task.origin !== "app_owned" || !FINAL_STATUSES.has(task.status)) return;
      const last = recent.get(task.id);
      if (last === "queued") return;
      const finishedAt =
        task.completedAt === null ? undefined : DateTime.toEpochMillis(task.completedAt);
      if (raisedAt !== undefined && (finishedAt === undefined || finishedAt <= raisedAt)) return;
      // A continued task finishes again at another time, so its kept event no longer fits.
      const properties =
        last !== undefined && last.finishedAt === finishedAt
          ? last.properties
          : yield* eventProperties(task);
      const queued = yield* analytics.record("mcp.delegated_task.finished", properties);
      // Only after recording: a failed lookup leaves the next final update to report it.
      recent.set(task.id, queued ? "queued" : { finishedAt, properties });
      if (recent.size > MAX_RECENT_TASKS) recent.delete(recent.keys().next().value!);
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
