import { NodeId, ProviderThreadId, ProviderTurnId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import { projectEvent } from "./eventProjection.ts";
import { modelLabel } from "./ProviderDimensions.ts";
import {
  ProviderTurnAnalytics,
  layer,
  providerTurnProperties,
  type ProviderTurnAnalyticsContext,
  type ProviderTurnSegment,
} from "./ProviderUsageAnalytics.ts";

const makeServerProvider = (driver: string, models: ReadonlyArray<string>): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-01T12:00:00.000Z",
  models: models.map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
});

const providers: ReadonlyArray<ServerProvider> = [
  makeServerProvider("codex", ["gpt-6-sol"]),
  makeServerProvider("claudeAgent", ["claude-opus-5-5"]),
];
const label = (driver: string, model: string) => modelLabel(providers, driver, model);

const at = (ms: number) => DateTime.makeUnsafe(ms);
const complete = (
  input: number,
  output: number,
  extra: Partial<Extract<TurnTokenUsage, { readonly usageStatus: "complete" }>> = {},
): TurnTokenUsage => ({
  usageStatus: "complete",
  usageScope: "main_agent",
  hasSubagents: false,
  inputTokens: input,
  outputTokens: output,
  ...extra,
});

const turn = (id: string, usage: TurnTokenUsage): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: at(1_000),
  completedAt: at(4_000),
  turnTokenUsage: usage,
});

const context = (runId: string, segment: ProviderTurnSegment): ProviderTurnAnalyticsContext => ({
  runId: RunId.make(runId),
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-sol",
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "priority" },
    ],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  origin: { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
  segment,
});

const settled = (runId: string) => ({
  runId: RunId.make(runId),
  status: "completed" as const,
  completedAt: at(9_000),
  childrenRunning: false,
});

describe("provider usage reporting", () => {
  it.effect(
    "records one request across a continuation, a child, a replay, and a late child",
    () => {
      const recorded: Array<readonly [string, Readonly<Record<string, unknown>> | undefined]> = [];
      const layerTest = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              AnalyticsService.AnalyticsService,
              AnalyticsService.AnalyticsService.of({
                ...makeTestAnalytics((event, properties) =>
                  Effect.sync(() => {
                    recorded.push([event, properties]);
                    return true;
                  }),
                ),
                recordMilestone: () => Effect.void,
                sendNow: () => Effect.succeed(false),
                enabled: true,
                preference: Effect.succeed({ enabled: true, lockedBy: null }),
                setUserEnabled: (enabled) => Effect.succeed({ enabled, lockedBy: null }),
                sessionId: undefined,
                internalDevice: Effect.succeed(false),
                setInternalDevice: (enabled) => Effect.succeed(enabled),
              }),
            ),
            Layer.effect(
              ProviderRegistry.ProviderRegistry,
              Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...base,
                  getProviders: Effect.succeed(providers),
                }),
              ),
            ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
          ),
        ),
      );
      return Effect.gen(function* () {
        const analytics = yield* ProviderTurnAnalytics;
        const root = context("run-a", "initial");
        yield* analytics.runStarted({ runId: RunId.make("run-a"), driver: "codex", context: root });
        const first = { driver: "codex", context: root };
        const firstTurn = turn("root", complete(100, 10, { models: ["gpt-6-sol"] }));
        yield* analytics.turnCompleted({ ...first, providerTurn: firstTurn });
        yield* analytics.turnCompleted({ ...first, providerTurn: firstTurn });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "continuation"),
          providerTurn: turn("goal", complete(50, 5, { models: ["gpt-6-sol"] })),
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          providerTurn: turn("child", complete(20, 2)),
        });
        yield* analytics.runSettled(settled("run-a"));
        yield* analytics.turnCompleted({
          driver: "codex",
          context: context("run-a", "native_child"),
          providerTurn: turn("late-child", complete(7, 1)),
        });
        yield* analytics.runSettled(settled("run-a"));
        yield* analytics.runStarted({
          runId: RunId.make("run-b"),
          driver: "codex",
          context: context("run-b", "initial"),
        });
        yield* analytics.runSettled(settled("run-b"));

        const requests = recorded.filter(([event]) => event === "provider.request.completed");
        expect(recorded.filter(([event]) => event === "provider.turn.completed")).toHaveLength(5);
        expect(requests).toHaveLength(2);
        const sentAt = (tier: "minimal" | "full") =>
          projectEvent(tier, "provider.request.completed", requests[0]?.[1])?.properties;
        // Raw model names leave at Full only.
        expect(sentAt("full")).toMatchObject({ rawModel: "gpt-6-sol" });
        // The whole Minimal payload: no run, turn, or thread ids, prompts, or raw model names.
        expect(sentAt("minimal")).toEqual({
          reportVersion: 2,
          provider: "codex",
          requestKind: "user",
          terminalStatus: "completed",
          lifecycleObserved: true,
          model: "gpt-6-sol",
          effort: "xhigh",
          serviceTier: "fast",
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          scheduled: false,
          subagent: false,
          providerTurns: 2,
          continuations: 1,
          steeringRestarts: 0,
          usageStatus: "complete",
          inputTokens: 150,
          outputTokens: 15,
          nativeChildTurns: 1,
          childUsageStatus: "complete",
          childInputTokens: 20,
          childOutputTokens: 2,
          durationMs: 8_000,
        });
        expect(requests[1]?.[1]).toMatchObject({ providerTurns: 0, usageStatus: "unavailable" });
      }).pipe(Effect.provide(layerTest));
    },
  );

  it("reports catalog models by slug, custom models by driver, and closed efforts only", () => {
    const routed = (model: string, variant: string) =>
      providerTurnProperties(
        {
          driver: "opencode",
          context: {
            modelSelection: {
              instanceId: ProviderInstanceId.make("opencode"),
              model,
              options: [{ id: "variant", value: variant }],
            },
          },
          providerTurn: turn("t", complete(1, 1, { models: [model] })),
        },
        label,
      );
    expect(routed("my-proxy/claude-opus-5-5", "high")).toMatchObject({
      model: "claude-opus-5-5",
      observedModel: "claude-opus-5-5",
      effort: "high",
    });
    const local = routed("ollama/acme-internal", "secret-variant");
    expect(local).toMatchObject({
      model: "custom:opencode",
      observedModel: "custom:opencode",
    });
    expect(local).not.toHaveProperty("effort");
  });
});
