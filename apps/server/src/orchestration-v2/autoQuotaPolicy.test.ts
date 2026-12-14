import * as DateTime from "effect/DateTime";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import type { AutoQuotaEntitlement, AutoQuotaRoute } from "./autoQuotaCapacity.ts";
import {
  autoQuotaChargeIntervals,
  autoQuotaSeriesKey,
  estimateAutoQuotaConsumption,
  observedAutoQuotaRefill,
  type AutoQuotaInterval,
} from "./autoQuotaCalibration.ts";
import {
  chooseAutoQuotaRoute,
  compareAutoQuotaChoices,
  prepareAutoQuotaCandidates,
  type AutoQuotaCandidate,
  type AutoQuotaPoolFacts,
  type AutoQuotaPolicyTime,
} from "./autoQuotaPolicy.ts";
import {
  replayAutoQuotaChoices,
  summarizeAutoQuotaOutcomes,
  type AutoQuotaOutcome,
} from "./autoQuotaReplay.ts";

const min = 60_000,
  hour = 60 * min;
const now = 24 * hour;
const time: AutoQuotaPolicyTime = {
  nowMs: now,
  epochStartMs: now,
  expiryHorizonMs: hour,
  flexibleArrivalsPerHour: 6,
};
const workClass = "interactive";
type Meter = {
  jobs: number;
  full?: number;
  resetMinutes?: number;
  refill?: "renew" | number | null;
  fixed?: number;
  reserved?: number;
  pending?: number;
  delay?: number;
};
function candidate(
  driver: string,
  meters: Meter[] = [],
  opts: {
    account?: string;
    instance?: string;
    accepted?: number;
    prospective?: number;
    credits?: boolean;
    known?: boolean;
    epochStarts?: number;
  } = {},
): AutoQuotaCandidate {
  const account = opts.account ?? driver;
  const selection = {
    instanceId: ProviderInstanceId.make(opts.instance ?? account),
    model: "default",
  };
  const windows = meters.map((m, i) => ({
    id: "pool" + i,
    definitionKey: account + "/pool" + i,
    scope: "account" as const,
    evidence: "measured" as const,
    observedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    remainingPercent: (100 * m.jobs) / (m.full ?? 100),
    resetsAt:
      m.resetMinutes === undefined
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(now + m.resetMinutes * min)),
    timeToResetMs: m.resetMinutes === undefined ? null : m.resetMinutes * min,
  }));
  const route: AutoQuotaRoute = {
    selection,
    windows,
    inventory: windows.length ? "measured" : "unknown",
    recovery: { kind: "ready" },
    onCredits: opts.credits ?? false,
  };
  const entitlement: AutoQuotaEntitlement = {
    driver: ProviderDriverKind.make(driver),
    key: account,
    routes: [route],
  };
  const pools = new Map(
    windows.map((w, i) => {
      const m = meters[i]!;
      return [
        w.definitionKey,
        {
          calibration:
            opts.known === false
              ? null
              : {
                  series: autoQuotaSeriesKey(w.definitionKey, selection, workClass),
                  percentPerTurn: 100 / (m.full ?? 100),
                  fixedTurnsPerHour: m.fixed ?? 0,
                  chargeDelayMs: m.delay ?? min,
                  intervals: 4,
                },
          outstandingTurns: m.pending ?? 0,
          protectedTurns: m.reserved ?? 0,
          refill:
            m.refill === null
              ? null
              : typeof m.refill === "number"
                ? { kind: "add", percent: m.refill }
                : { kind: "renew" },
        } satisfies AutoQuotaPoolFacts,
      ];
    }),
  );
  return prepareAutoQuotaCandidates([entitlement], workClass, () => ({
    pools,
    knownChargePath: true,
    needsSignIn: false,
    acceptedContributionsLost: opts.accepted ?? 0,
    prospectiveContributionsLost: opts.prospective ?? 0,
    flexibleStartsInEpoch: opts.epochStarts ?? 0,
    lastEntitlementStart: null,
    lastInstanceStart: null,
    lastProviderStart: null,
  }))[0]!;
}

const driverOf = (route: AutoQuotaCandidate) => route.entitlement.driver;
function replayStarts(initial: AutoQuotaCandidate[], count: number) {
  let candidates = initial;
  const starts: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = chooseAutoQuotaRoute(candidates, time)!.winner;
    starts.push(driverOf(r));
    candidates = candidates.map((c) => {
      const sameEntitlement =
        c.entitlement.key === r.entitlement.key && driverOf(c) === driverOf(r);
      return {
        ...c,
        facts: {
          ...c.facts,
          flexibleStartsInEpoch: c.facts.flexibleStartsInEpoch + Number(sameEntitlement),
          lastEntitlementStart: sameEntitlement ? i : c.facts.lastEntitlementStart,
          lastInstanceStart:
            c.route.selection.instanceId === r.route.selection.instanceId
              ? i
              : c.facts.lastInstanceStart,
          lastProviderStart: driverOf(c) === driverOf(r) ? i : c.facts.lastProviderStart,
        },
        budgets:
          c.budgets?.map((w) => ({ ...w, remaining: w.remaining - Number(sameEntitlement) })) ??
          null,
      };
    });
  }
  return starts;
}

describe("Auto quota routing", () => {
  it("gives near expiry priority only when charging before it preserves effective room after every required pool and workflow", () => {
    const other = candidate("healthy");
    const expiring = (
      weekly: number,
      opts: Parameters<typeof candidate>[2] = {},
      short: Partial<Meter> = {},
    ) =>
      candidate(
        "opus",
        [
          { jobs: 4, full: 10, resetMinutes: 40, reserved: 2, ...short },
          { jobs: weekly, full: 100, resetMinutes: 240, reserved: 2 },
        ],
        opts,
      );
    const assigned = (c: AutoQuotaCandidate) => chooseAutoQuotaRoute([c, other], time)!;
    expect(assigned(expiring(20))).toMatchObject({
      reason: "upcoming_reset",
      effectiveResetAtMs: now + 40 * min,
      alternativeResetAtMs: null,
    });
    const later = chooseAutoQuotaRoute(
      [
        candidate("opus", [{ jobs: 4, full: 10, resetMinutes: 40, reserved: 2 }]),
        candidate("sonnet", [{ jobs: 4, full: 10, resetMinutes: 55, reserved: 2 }]),
      ],
      time,
    )!;
    expect(later.reason).toBe("upcoming_reset");
    expect(later.effectiveResetAtMs).toBe(now + 40 * min);
    expect(later.alternativeResetAtMs).toBe(now + 55 * min);
    expect(assigned(expiring(2, { accepted: 1 })).winner).toBe(other);
    expect(assigned(expiring(20, { prospective: 1 })).winner).toBe(other);
    expect(assigned(expiring(20, {}, { delay: 41 * min })).effectiveResetAtMs).toBeNull();
    expect(assigned(expiring(20, {}, { refill: 10 })).effectiveResetAtMs).toBeNull();
    expect(assigned(expiring(20, {}, { refill: null })).effectiveResetAtMs).toBeNull();
    expect(assigned(expiring(20, {}, { pending: 2 })).effectiveResetAtMs).toBeNull();
    expect(chooseAutoQuotaRoute([expiring(2, { accepted: 1 })], time)?.reason).toBe(
      "only_available",
    );
  });

  it("balances the pace of unique entitlements across a burst and leaves a pinned bottleneck to its fixed work", () => {
    const measured = [
      candidate("a", [{ jobs: 6 }]),
      candidate("b", [{ jobs: 12 }]),
      candidate("c", [{ jobs: 18 }]),
    ];
    const burst = replayStarts(
      [...measured, candidate("c", [{ jobs: 18 }], { instance: "c-copy" })],
      12,
    );
    for (const [i, size] of [6, 12].entries()) {
      expect(
        ["a", "b", "c"].map((d) => burst.slice(0, size).filter((r) => r === d).length),
      ).toEqual([1, 2, 3].map((x) => x * (i + 1)));
    }
    const fixed = replayStarts(
      [candidate("a", [{ jobs: 6 }, { jobs: 30, fixed: 30 }]), ...measured.slice(1)],
      6,
    );
    expect(fixed).not.toContain("a");
    expect(replayStarts(measured, 0)).toEqual([]);
  });

  it("uses provider-first rotation for unknown coverage without multiplying a provider's accounts or charging a funded fallback first", () => {
    const routes = [
      ...Array.from({ length: 5 }, (_, i) => candidate("a", [], { account: "a" + i })),
      candidate("b"),
      candidate("c"),
      candidate("d", [{ jobs: 80 }]),
    ];
    expect(chooseAutoQuotaRoute(routes, time)).toMatchObject({
      reason: "provider_rotation",
      comparisonUnavailable: true,
      comparisonFailure: "missing_budget",
    });
    const tied = [candidate("a", [{ jobs: 5 }]), candidate("b", [{ jobs: 5 }])];
    expect(chooseAutoQuotaRoute(tied, time)).toMatchObject({
      reason: "provider_rotation",
      comparisonUnavailable: false,
    });
    const knownLoss = candidate("a", [{ jobs: 4, resetMinutes: 10 }], { accepted: 1 });
    const unknown = {
      ...candidate("b"),
      facts: {
        ...candidate("b").facts,
        acceptedContributionsLost: null,
        prospectiveContributionsLost: null,
      },
    };
    const safe = candidate("c");
    expect(chooseAutoQuotaRoute([knownLoss, unknown, safe], time)).toMatchObject({
      winner: safe,
      reason: "workflow_required",
    });
    expect(chooseAutoQuotaRoute([knownLoss, unknown], time)).toMatchObject({
      winner: knownLoss,
      alternative: unknown,
      comparisonFailure: "accepted_workflow",
      reason: "provider_rotation",
      comparisonUnavailable: true,
    });
    // Tier preference drops the unknown account after it already prevented comparison.
    const third = candidate("c", [{ jobs: 4 }], { accepted: 1 });
    expect(
      chooseAutoQuotaRoute([knownLoss, unknown, third], time, undefined, (r) =>
        Number(r === unknown),
      ),
    ).toMatchObject({
      comparisonFailure: "accepted_workflow",
      reason: "provider_rotation",
    });
    const owner = candidate("a");
    const independent = candidate("b");
    const reviewer = (choices: AutoQuotaCandidate[]) =>
      chooseAutoQuotaRoute(choices, time, owner.entitlement.driver);
    expect(reviewer([owner, independent])).toMatchObject({
      winner: independent,
      reason: "independent_review",
    });
    expect(reviewer([owner])?.winner).toBe(owner);
    expect(reviewer([owner, candidate("b", [], { credits: true })])?.winner).toBe(owner);
    const actual = replayStarts(routes, 12);
    expect(["a", "b", "c", "d"].map((p) => actual.filter((x) => p === x).length)).toEqual([
      3, 3, 3, 3,
    ]);
    const paid = candidate("a", [{ jobs: 2, resetMinutes: 2 }], { credits: true });
    expect(chooseAutoQuotaRoute([paid, candidate("b")], time)).toMatchObject({
      reason: "ordinary_allowance",
    });
  });
});

describe("observed allowance calibration", () => {
  const read = (i: number, pct: number) => ({
    definitionKey: "ordinary",
    atMs: now + (i - 4) * 10 * min,
    resetAtMs: now + hour,
    usedPercent: pct,
  });
  const turns = [0, 1, 2].map((i) => ({
    id: "turn-" + i,
    series: "alpha",
    flexible: true,
    startedAtMs: read(i, 0).atMs + min,
    endedAtMs: read(i + 1, 0).atMs - min,
  }));
  const base = {
    definitionKey: "ordinary",
    series: "alpha",
    samples: [read(0, 2), read(1, 7), read(2, 12), read(3, 17), read(4, 27)],
    turns: [...turns, turns[0]!],
    coveredSinceMs: now - hour,
    nowMs: now,
  };
  const intervals = autoQuotaChargeIntervals(base);
  it("prices only distinct comparable starts within a meter epoch and separates outside burn", () => {
    expect(estimateAutoQuotaConsumption("alpha", intervals, now - hour, now)).toMatchObject({
      percentPerTurn: 5,
      intervals: 3,
      fixedTurnsPerHour: 3,
      chargeDelayMs: 9 * min,
    });
    const mixed = autoQuotaChargeIntervals({
      ...base,
      turns: [...turns, { ...turns[1]!, id: "foreign", series: "beta" }],
    });
    expect(estimateAutoQuotaConsumption("alpha", mixed, now - hour, now)).toBeNull();
    expect(estimateAutoQuotaConsumption("beta", intervals, now - hour, now)).toBeNull();
    expect(estimateAutoQuotaConsumption("alpha", intervals, now - hour, now - 15 * min)).toBeNull();
    const noDebit = intervals.map((r) => ({
      ...r,
      after: { ...r.after, usedPercent: r.before.usedPercent },
    }));
    expect(estimateAutoQuotaConsumption("alpha", noDebit, now - hour, now)).toBeNull();
    const crossed = intervals.map((r) => ({
      ...r,
      after: { ...r.after, resetAtMs: now + 2 * hour },
    }));
    expect(estimateAutoQuotaConsumption("alpha", crossed, now - hour, now)).toBeNull();
  });
  it("learns only the replenishment actually witnessed over independent quiet reset boundaries", () => {
    const boundary = (i: number, used: number): AutoQuotaInterval => ({
      ...intervals[0]!,
      flexibleTurns: 0,
      earliestStartMs: null,
      before: { atMs: i * hour - min, resetAtMs: i * hour, usedPercent: used },
      after: { atMs: i * hour + min, resetAtMs: (i + 1) * hour, usedPercent: 0 },
    });
    const quiet = [boundary(2, 20), boundary(3, 35)];
    expect(observedAutoQuotaRefill("alpha", quiet, 0, now)).toBe(20);
    expect(observedAutoQuotaRefill("alpha", [quiet[0]!, quiet[0]!], 0, now)).toBeNull();
  });
});

describe("quota policy replay", () => {
  it("compares one flexible request before a required two-round panel and reports only the outcomes supplied for its policy", () => {
    const seat = candidate("a", [{ jobs: 2 }], { accepted: 1 });
    const peer = candidate("b", [{ jobs: 2 }], { accepted: 1 });
    const spare = candidate("c", [{ jobs: 4 }]);
    const candidates = [seat, peer, spare];
    const snapshot = { requestId: "flex", time, candidates, legacySelection: seat.route.selection };
    const comparisons = replayAutoQuotaChoices([snapshot, snapshot]);
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0]).toMatchObject({
      legacy: seat.route.selection,
      rotation: seat.route.selection,
      proposed: spare.route.selection,
      reason: "workflow_required",
    });
    const decision = comparisons[0]!;
    const simulate = (choice: typeof decision.proposed): AutoQuotaOutcome => {
      const jobs = new Map([
        ["a", 2],
        ["b", 2],
        ["c", 4],
      ]);
      if (choice) jobs.set(choice.instanceId, jobs.get(choice.instanceId)! - 1);
      let completedRounds = 0;
      for (let round = 0; round < 2; round++) {
        if (["a", "b"].some((id) => jobs.get(id)! < 1)) break;
        for (const id of ["a", "b"]) jobs.set(id, jobs.get(id)! - 1);
        completedRounds++;
      }
      return {
        requestId: "requested-panel",
        completed: completedRounds === 2,
        calibrationKnown: true,
        quotaStopped: false,
        avoidableUnavailability: completedRounds < 2,
        usefulDemandBeforeExpiry: null,
        qualityAccepted: null,
        paidUsd: null,
        latencyMs: null,
        panel: { requestedRounds: 2, completedRounds, started: completedRounds > 0 },
      };
    };
    const counts = [decision.legacy, decision.rotation, decision.proposed].map((pick) => {
      const simulated = simulate(pick);
      return summarizeAutoQuotaOutcomes([simulated, simulated]);
    });
    expect(
      counts.map((count) => [
        count.panels.full,
        count.panels.partial,
        count.panels.completedRounds,
      ]),
    ).toEqual([
      [0, 1, 1],
      [0, 1, 1],
      [1, 0, 2],
    ]);
    expect(counts[2]).toMatchObject({
      requested: 1,
      qualityAccepted: { known: 0 },
      paid: { usd: null, known: 0 },
      latency: { p95Ms: null, known: 0 },
    });
    expect(compareAutoQuotaChoices([], time, null)).toEqual({
      proposed: null,
      reason: null,
      rotation: null,
      legacy: null,
    });
  });
});
