import { assert, describe, it } from "@effect/vitest";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";

const HOUR = 3_600_000;
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** One instance whose latest usage check shows these allowances as spent until then. */
const layerChecked = (driver: string, spent: Readonly<Record<string, number>>) =>
  DelegateLaunches.layer.pipe(
    Layer.provide(ProviderInstanceRegistry.layerEmpty),
    Layer.provide(
      ProviderRegistryMock.layer([
        {
          instanceId: ProviderInstanceId.make(driver),
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: at(0),
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: at(0),
            windows: Object.entries(spent).map(([id, resetsAt]) => ({
              id,
              kind: "other",
              label: id,
              usedPercent: 100,
              resetsAt: at(resetsAt),
            })),
          },
        } satisfies ServerProvider,
      ]),
    ),
  );

const knownBlock = Effect.fnUntraced(function* (instance: string, model: string) {
  const launches = yield* DelegateLaunches.DelegateLaunches;
  const known = yield* launches.knownBlock({
    instanceId: ProviderInstanceId.make(instance),
    model,
    cwd: Effect.succeed(null),
  });
  return known && { ...known.block, refused: known.refusal !== undefined };
});

describe("DelegateLaunches.knownBlock", () => {
  // No turn has failed: the usage check is all there is.
  it.effect.each([
    {
      driver: "claudeAgent",
      spent: { five_hour: HOUR, seven_day: 5 * HOUR },
      model: "claude-opus-5",
      expected: { reason: "usage_limit", retryAt: at(5 * HOUR), refused: true },
    },
    {
      driver: "claudeAgent",
      spent: { seven_day_opus: HOUR },
      model: "claude-opus-5",
      expected: { reason: "model_usage_limit", retryAt: at(HOUR), refused: true },
    },
    {
      driver: "claudeAgent",
      spent: { seven_day_opus: HOUR },
      model: "claude-haiku-5",
      expected: undefined,
    },
    {
      driver: "opencode",
      spent: { go_weekly: HOUR },
      model: "opencode-go/big-pickle",
      expected: { reason: "model_usage_limit", retryAt: at(HOUR), refused: true },
    },
    {
      driver: "opencode",
      spent: { go_weekly: HOUR },
      model: "opencode/big-pickle",
      expected: undefined,
    },
  ] as const)(
    "a usage check alone: $model with $spent spent",
    ({ driver, spent, model, expected }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* knownBlock(driver, model), expected);
      }).pipe(Effect.provide(layerChecked(driver, spent))),
  );

  it.effect.each([
    { limit: "a distant quota reset", resetMs: HOUR, retryDelayMs: undefined, refused: true },
    { limit: "a close quota reset", resetMs: 60_000, retryDelayMs: undefined, refused: false },
    { limit: "a retry delay", resetMs: undefined, retryDelayMs: 10_000, refused: false },
  ])("a launch is refused only for longer than a start waits: $limit", (scenario) =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const now = yield* DateTime.now;
      const { resetMs, retryDelayMs, refused } = scenario;
      yield* launches.observe(
        ProviderInstanceId.make("codex"),
        {
          id: TurnItemId.make("item:limit"),
          providerThreadId: null,
          startedAt: now,
          updatedAt: now,
          status: retryDelayMs === undefined ? "failed" : "running",
          failure: {
            class: resetMs === undefined ? "transport_error" : "usage_limit",
            code: resetMs === undefined ? "429" : null,
            message: "Limited",
            retryable: true,
            ...(resetMs !== undefined && { resetAt: at(resetMs) }),
          },
          ...(retryDelayMs !== undefined && {
            retry: { attempt: 1, maxAttempts: null, retryDelayMs },
          }),
        },
        { timedRetries: new Map(), model: "gpt" },
      );
      assert.deepEqual(yield* knownBlock("codex", "gpt"), {
        reason: resetMs === undefined ? "provider_rate_limit" : "usage_limit",
        retryAt: at(resetMs ?? retryDelayMs!),
        refused,
      });
      assert.isUndefined(yield* knownBlock("another-account", "gpt"));
    }).pipe(Effect.provide(layerChecked("codex", {}))),
  );
});
