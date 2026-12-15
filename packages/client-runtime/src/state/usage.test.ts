import { summarizeWrapped } from "./wrapped.ts";
import { wrappedFrame, wrappedPosition, wrappedSlides } from "./wrappedSlides.ts";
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
    expect(wrappedSlides([b, a], "UTC", "en", mSource)).toHaveLength(9);
  });
  it("combines each time profile with every model mix", () => {
    const mixes = [[20], [14, 6], [10, 7, 3], [8, 6, 6]];
    for (const [time, hour] of [4, 9, 12, 17, 20, 0].entries()) {
      for (const [mix, counts] of mixes.entries()) {
        const a = machine(1, hour, counts);
        const b = machine(3, time === 5 ? 12 : hour, counts);
        expect(summarizeWrapped([a, b])?.pair).toEqual({ time, mix });
      }
    }
  });
  it("keeps the same slide when a machine with mobile prompts reconnects", () => {
    const base = [machine(1, 4, [20]), machine(3, 4, [20])];
    const before = wrappedSlides(base, "UTC", "en", mSource);
    const after = wrappedSlides([...base, machine(5, 4, [20], 20)], "UTC", "en", mSource);
    const current = wrappedPosition(before, "Models");
    expect(current.previous).toBe("Personality");
    const loading = wrappedPosition([], current.page?.id);
    expect(loading.previous).toBe("Models");
    expect(loading.next).toBe("Models");
    const connected = wrappedPosition(after, loading.next);
    expect(connected.index).toBe(current.index + 1);
    expect(connected.previous).toBe("Mobile");
    expect(connected.next).toBe("Recap");
    expect(wrappedPosition(after, connected.next).next).toBe("Cover");
    const withoutMobile = wrappedPosition(before, "Mobile");
    expect(withoutMobile.page?.id).toBe("Models");
    expect(withoutMobile.next).toBe("Recap");
    const shorter = wrappedSlides(base.slice(0, 1), "UTC", "en", mSource);
    const withoutProfile = wrappedPosition(shorter, "Personality");
    expect(withoutProfile.page?.id).toBe("Recap");
    expect(withoutProfile.previous).toBe("Busiest day");
    expect(withoutProfile.next).toBe("Cover");
  });
  it("skips unsupported breakdowns and escapes provider model names", () => {
    const a = machine(1, 3, [15]),
      b = machine(3, 6, [15]);
    expect(summarizeWrapped([a, b])?.pair).toEqual({ time: 5, mix: 0 });
    const legacy = { ...b, unknownSurface: 15, models: [] };
    expect(wrappedSlides([{ ...a, mobile: 2 }, legacy], "UTC", "en", mSource)).toHaveLength(7);
    const unsafe = { ...b, models: [{ model: "</text><script>", count: 15 }] };
    const slides = wrappedSlides([a, unsafe], "UTC", "en", mSource);
    expect(slides.some((s) => s.mobile.includes("&lt;script&gt;"))).toBe(true);
    expect(slides.some((s) => s.desktop.includes("<script>"))).toBe(false);
    const models = slides.find((slide) => slide.id === "Models");
    const phone = wrappedFrame(models, 350, 844);
    const landscape = wrappedFrame(models, 804, 390);
    expect(phone.source.html).toContain('viewBox="0 0 390 740"');
    expect(landscape.source.html).toContain('viewBox="0 0 1120 660"');
    for (const frame of [phone, landscape]) {
      expect(frame.source.html).not.toContain("<script>");
      expect(frame.source.html).toContain("&lt;script&gt;");
    }
  });
});
