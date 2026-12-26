import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderFallbackPolicy } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveProviderFallback } from "./providerFallbackResolver.ts";

const NOW_MS = Date.parse("2026-12-26T20:00:00.000Z");
const CHECKED_AT = "2026-12-26T19:59:30.000Z";
const RESET_AT = "2026-12-26T23:00:00.000Z";

function makeProvider(
  instanceId: string,
  driver: string,
  usedPercent: number,
  resetCreditsAvailable = 0,
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName: instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    slashCommands: [],
    skills: [],
    checkedAt: CHECKED_AT,
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: driver === "claudeAgent" ? "five_hour" : "primary",
          kind: "session",
          label: "5h",
          usedPercent,
          resetsAt: RESET_AT,
        },
      ],
      ...(resetCreditsAvailable > 0
        ? {
            resetCredits: {
              availableCount: resetCreditsAvailable,
              nextCreditId: "credit-1",
            },
          }
        : {}),
    },
  } as unknown as ServerProvider;
}

describe("resolveProviderFallback", () => {
  it.effect(
    "automatically redeems one mock reset credit before switching and stays on current provider when quota recovers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const redeemCalls = yield* Ref.make<Array<string | undefined>>([]);
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider("claude", "claudeAgent", 100, 1),
          makeProvider("codex", "codex", 10, 0),
        ]);

        const policy: ProviderFallbackPolicy = {
          enabled: true,
          order: [
            { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" },
            { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          ],
          switchBelowPercent: 5,
          minimumTargetPercent: 20,
          autoRedeem: true,
          includeMainThreads: false,
        };

        const testLayer = Layer.mergeAll(
          ServerSettings.layerTest({ providerFallback: policy }),
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Ref.get(providersRef),
            refreshInstance: (instanceId: ProviderInstanceId) =>
              Ref.updateAndGet(providersRef, (current) =>
                current.map((provider) =>
                  provider.instanceId === instanceId
                    ? makeProvider("claude", "claudeAgent", 0, 0)
                    : provider,
                ),
              ),
            streamChanges: Stream.empty,
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: (instanceId: ProviderInstanceId) =>
              Effect.succeed(
                instanceId === ProviderInstanceId.make("claude")
                  ? ({
                      instanceId,
                      enabled: true,
                      consumeResetCredit: (creditId?: string) =>
                        Ref.update(redeemCalls, (calls) => [...calls, creditId]).pipe(
                          Effect.as("reset" as const),
                        ),
                    } as never)
                  : undefined,
              ),
          } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
        );

        const resolution = yield* resolveProviderFallback({
          currentSelection: {
            instanceId: ProviderInstanceId.make("claude"),
            model: "claude-sonnet-4-6",
          },
          confirmedLimit: true,
          allowAutoRedeem: true,
        }).pipe(Effect.provide(testLayer));

        assert.deepEqual(yield* Ref.get(redeemCalls), ["credit-1"]);
        assert.equal(resolution.action, "redeemed");
        if (resolution.action === "redeemed") {
          assert.equal(resolution.selection.instanceId, ProviderInstanceId.make("claude"));
        }
      }),
  );

  it.effect(
    "falls back to highest-ranked eligible model when no reset credit is available and respects device overrides",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const providers: ReadonlyArray<ServerProvider> = [
          makeProvider("codex", "codex", 98, 0), // 2% remaining
          makeProvider("claude", "claudeAgent", 85, 0), // 15% remaining (< 20% min)
          makeProvider("antigravity", "antigravity", 30, 0), // 70% remaining
        ];

        const globalPolicy: ProviderFallbackPolicy = {
          enabled: true,
          order: [
            { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" },
            { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
            { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          ],
          switchBelowPercent: 5,
          minimumTargetPercent: 20,
          autoRedeem: true,
          includeMainThreads: false,
        };
        const disabledOverride: ProviderFallbackPolicy = {
          ...globalPolicy,
          enabled: false,
        };

        const testLayer = Layer.mergeAll(
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("antigravity")]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                config: { enabled: true },
              },
            } as never,
            providerFallback: globalPolicy,
            providerFallbackByDevice: { "dev-off": disabledOverride },
          }),
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed(providers),
            refreshInstance: () => Effect.succeed(providers),
            streamChanges: Stream.empty,
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: () => Effect.undefined,
          } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
        );

        const switched = yield* resolveProviderFallback({
          currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          confirmedLimit: false,
        }).pipe(Effect.provide(testLayer));

        assert.equal(switched.action, "switch");
        if (switched.action === "switch") {
          assert.equal(switched.selection.instanceId, ProviderInstanceId.make("antigravity"));
          assert.equal(switched.selection.model, "gemini-4-neon");
        }

        const blockedByDevice = yield* resolveProviderFallback({
          currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          deviceId: "dev-off",
          confirmedLimit: true,
          requireEnabled: true,
        }).pipe(Effect.provide(testLayer));

        assert.equal(blockedByDevice.action, "none");
      }),
  );
});
