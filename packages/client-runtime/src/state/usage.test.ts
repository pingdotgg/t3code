import { summarizeWrapped } from "./wrapped.ts";
import { wrappedFrame, wrappedSlides } from "./wrappedSlides.ts";
import { mSource } from "gt-i18n";
import {
  EnvironmentId,
  WrappedSummary,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { refreshUsage, refreshUsageLimits } from "./usage.ts";

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"], modelFilters: Record<string, UsageModelFilter> = {}) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, Error>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const requested: { environmentId: EnvironmentId; input: UsageSummaryInput }[] = [];
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: (target: { environmentId: EnvironmentId; input: UsageSummaryInput }) => {
        requested.push(target);
        return get(target.environmentId).query;
      },
      usageModelFilterAtom: (environmentId: EnvironmentId) =>
        Atom.make<UsageModelFilter | undefined>(modelFilters[environmentId]),
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) =>
          Effect.promise(() => get(environmentId).rates.promise).pipe(
            Effect.flatMap((result) =>
              AsyncResult.isSuccess(result)
                ? Effect.succeed(result.value)
                : Effect.failCause(result.cause),
            ),
          ),
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, requested, refresh: () => refreshUsage(options) };
}

describe("manual usage refresh", () => {
  it.each(["success"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("rescans each environment with its own configured model filter", async () => {
    const modelFilter = { include: [{ provider: "claude" as const, model: "orbit-1" }] };
    const { environments, requested, refresh } = harness(["filtered", "plain"], {
      filtered: modelFilter,
    });
    const refreshing = refresh();
    for (const entry of environments) {
      entry.rates.resolve(AsyncResult.success(pricing));
      entry.scan.resolve(summary);
    }
    await refreshing;
    expect(requested).toEqual([
      { environmentId: "filtered", input: { ...input, modelFilter } },
      { environmentId: "plain", input },
    ]);
  });
});

describe("limits refresh cooldown", () => {
  it("runs a manual refresh after an automatic one and shares it with later refreshes", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    const otherManual = vi.fn(async () => "other limits");
    const joined = refreshUsageLimits(id, otherManual);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("new limits");
    expect(await joined).toBe("new limits");
    expect(newCheck).toHaveBeenCalledTimes(1);
    expect(otherManual).not.toHaveBeenCalled();
  });
});

describe("Wrapped", () => {
  function machine(start: number, hour: number, counts: number[], mobile = 0) {
    const total = counts.reduce((a, b) => a + b, 0);
    return WrappedSummary.make({
      firstThread: "2026-01-0" + start + "T00:00:00Z",
      commitsBeforeBeta: 20,
      threads: 2,
      mobile,
      unknownSurface: 0,
      days: Object.fromEntries(
        [0, 1, 2].map((offset) => ["2026-01-0" + (start + offset), offset ? 1 : total - 2]),
      ),
      hours: Array.from({ length: 24 }, (_, i) => (i === hour ? total : 0)),
      models: counts.map((count, i) => ({ model: "model " + i, count })),
    });
  }
  it("merges overlapping calendars, hours and models before assigning profiles", () => {
    const a = machine(1, 21, [9, 3], 4),
      b = machine(3, 18, [12, 6]);
    expect(summarizeWrapped([b])?.pair).toBeNull();
    expect(summarizeWrapped([b, a])).toMatchObject({
      active: 5,
      streak: 5,
      total: 30,
      threads: 4,
      mobile: 4,
      origin: a,
      pair: { time: 3, mix: 1 },
    });
  });
  it("escapes provider model names in both Wrapped frames", () => {
    const a = machine(1, 3, [15]),
      b = machine(3, 6, [15]);
    const unsafe = { ...b, models: [{ model: "</text><script>", count: 15 }] };
    const slides = wrappedSlides([a, unsafe], "UTC", "en", mSource);
    const models = slides.find((slide) => slide.id === "Models");
    const phone = wrappedFrame(models, 350, 844);
    const landscape = wrappedFrame(models, 804, 390);
    for (const frame of [phone, landscape]) {
      expect(frame.source.html).not.toContain("<script>");
      expect(frame.source.html).toContain("&lt;script&gt;");
    }
  });
});
