import type { AutoQuotaEntitlement, AutoQuotaRoute } from "./autoQuotaCapacity.ts";
import { autoQuotaSeriesKey, type AutoQuotaCalibration } from "./autoQuotaCalibration.ts";

export type AutoQuotaRefill =
  | { readonly kind: "renew" }
  | { readonly kind: "add"; readonly percent: number };

export interface AutoQuotaPoolFacts {
  readonly calibration: AutoQuotaCalibration | null;
  /** Charged work not reflected in this specific reading, in comparable turns. */
  readonly outstandingTurns: number | null;
  readonly protectedTurns: number | null;
  /** A provider-declared or historically verified lower bound on the next refill. */
  readonly refill: AutoQuotaRefill | null;
}

export interface AutoQuotaRouteFacts {
  readonly pools: ReadonlyMap<string, AutoQuotaPoolFacts>;
  /** False when native fallback pools can charge separately and the actual debit path is uncertain. */
  readonly knownChargePath: boolean;
  readonly needsSignIn: boolean;
  readonly acceptedContributionsLost: number | null;
  readonly prospectiveContributionsLost: number | null;
  readonly flexibleStartsInEpoch: number;
  readonly lastProviderStart: number | null;
  readonly lastEntitlementStart: number | null;
  readonly lastInstanceStart: number | null;
}

export interface AutoQuotaPolicyTime {
  readonly nowMs: number;
  readonly epochStartMs: number;
  readonly expiryHorizonMs: number;
  readonly flexibleArrivalsPerHour: number | null;
}

interface PoolBudget {
  readonly remaining: number;
  readonly full: number;
  readonly reserved: number;
  readonly fixedPerHour: number | null;
  readonly resetAtMs: number | null;
  readonly refill: number | null;
  readonly chargeDelayMs: number | null;
}

export interface AutoQuotaCandidate {
  readonly entitlement: AutoQuotaEntitlement;
  readonly route: AutoQuotaRoute;
  readonly facts: AutoQuotaRouteFacts;
  readonly budgets: readonly PoolBudget[] | null;
}

const nonnegative = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;
const HOUR = 3_600_000;

export function prepareAutoQuotaCandidates(
  accounts: readonly AutoQuotaEntitlement[],
  workClass: string,
  factsFor: (account: AutoQuotaEntitlement, route: AutoQuotaRoute) => AutoQuotaRouteFacts,
): AutoQuotaCandidate[] {
  return accounts.flatMap((entitlement) =>
    entitlement.routes.flatMap((route) => {
      if (route.recovery.kind !== "ready") return [];
      const facts = factsFor(entitlement, route);
      const budgets: PoolBudget[] = [];
      if (
        entitlement.key !== null &&
        route.inventory === "measured" &&
        !route.onCredits &&
        facts.knownChargePath
      ) {
        for (const window of route.windows) {
          if (window.definitionKey === null) break;
          const meter = facts.pools.get(window.definitionKey);
          const cost = meter?.calibration;
          if (
            !meter ||
            !cost ||
            cost.series !== autoQuotaSeriesKey(window.definitionKey, route.selection, workClass) ||
            !Number.isFinite(cost.percentPerTurn) ||
            cost.percentPerTurn <= 0 ||
            !nonnegative(meter.outstandingTurns) ||
            !nonnegative(meter.protectedTurns) ||
            window.evidence !== "measured" ||
            !nonnegative(window.remainingPercent)
          )
            break;
          const full = 100 / cost.percentPerTurn;
          const refill = meter.refill;
          budgets.push({
            remaining: Math.max(
              0,
              window.remainingPercent / cost.percentPerTurn - meter.outstandingTurns,
            ),
            full: Math.max(0, full - meter.outstandingTurns),
            reserved: meter.protectedTurns,
            fixedPerHour: nonnegative(cost.fixedTurnsPerHour) ? cost.fixedTurnsPerHour : null,
            resetAtMs: window.resetsAt === null ? null : Date.parse(window.resetsAt),
            refill:
              refill?.kind === "renew"
                ? full
                : refill?.kind === "add" && nonnegative(refill.percent) && refill.percent <= 100
                  ? refill.percent / cost.percentPerTurn
                  : null,
            chargeDelayMs: nonnegative(cost.chargeDelayMs) ? cost.chargeDelayMs : null,
          });
        }
      }
      return [
        {
          entitlement,
          route,
          facts,
          budgets: budgets.length && budgets.length === route.windows.length ? budgets : null,
        },
      ];
    }),
  );
}

/** Room after the forecast charge and the pending workflow must survive in every intersecting pool. */
function usefulAutoQuotaReset(
  candidate: AutoQuotaCandidate,
  time: AutoQuotaPolicyTime,
): number | null {
  const windows = candidate.budgets;
  if (!windows?.length || windows.some((w) => w.chargeDelayMs === null || w.fixedPerHour === null))
    return null;
  const chargeBy = time.nowMs + Math.max(...windows.map((w) => w.chargeDelayMs!));
  if (windows.some((w) => w.resetAtMs !== null && w.resetAtMs <= chargeBy)) return null;
  if (
    windows.some(
      (w) => w.remaining - w.reserved - w.fixedPerHour! * ((chargeBy - time.nowMs) / HOUR) < 1,
    )
  )
    return null;
  const deadlines = [
    ...new Set(
      windows.flatMap((w) =>
        w.resetAtMs !== null &&
        w.refill !== null &&
        w.resetAtMs > chargeBy &&
        w.resetAtMs <= time.nowMs + time.expiryHorizonMs
          ? [w.resetAtMs]
          : [],
      ),
    ),
  ].sort((a, b) => a - b);
  for (const deadline of deadlines) {
    if (windows.some((w) => w.resetAtMs !== null && w.resetAtMs <= deadline && w.refill === null))
      continue;
    // A cost that might post after an earlier refill cannot be assumed to vanish at that refill.
    const room = (serve: number) =>
      Math.min(
        ...windows.map((w) => {
          const elapsed = (deadline - time.nowMs) / HOUR;
          let after = w.remaining - serve - w.fixedPerHour! * elapsed;
          if (
            w.resetAtMs !== null &&
            w.resetAtMs > chargeBy &&
            w.resetAtMs <= deadline &&
            w.refill !== null
          ) {
            const atReset =
              w.remaining - serve - w.fixedPerHour! * ((w.resetAtMs - time.nowMs) / HOUR);
            if (atReset < w.reserved) return -Infinity;
            after =
              Math.min(w.full, atReset + w.refill) -
              w.fixedPerHour! * ((deadline - w.resetAtMs) / HOUR);
          }
          return after - w.reserved;
        }),
      );
    const served = room(1);
    if (served >= 1 && Math.abs(served - room(0)) <= 1e-8) return deadline;
  }
  return null;
}

function minimum<T>(items: readonly T[], score: (item: T) => number): T[] {
  const values = items.map(score);
  const best = Math.min(...values);
  return items.filter((_, i) => values[i] === best);
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function rotatedAutoQuotaRoute(routes: readonly AutoQuotaCandidate[]): AutoQuotaCandidate {
  const provider = minimum(routes, (r) => r.facts.lastProviderStart ?? -Infinity)
    .map((r) => r.entitlement.driver)
    .sort(compareId)[0]!;
  const accounts = minimum(
    routes.filter((r) => r.entitlement.driver === provider),
    (r) => r.facts.lastEntitlementStart ?? -Infinity,
  );
  const account = accounts.map((r) => r.entitlement.key ?? "").sort(compareId)[0]!;
  return minimum(
    accounts.filter((r) => (r.entitlement.key ?? "") === account),
    (r) => r.facts.lastInstanceStart ?? -Infinity,
  ).sort(
    (a, b) =>
      compareId(a.route.selection.instanceId, b.route.selection.instanceId) ||
      compareId(a.route.selection.model, b.route.selection.model),
  )[0]!;
}

/** Equalizes the first binding meter's exhaustion time, including unavoidable consumption on that meter. */
function balanced(routes: readonly AutoQuotaCandidate[], time: AutoQuotaPolicyTime) {
  const arrivals = time.flexibleArrivalsPerHour;
  if (time.epochStartMs > time.nowMs) return "future_epoch" as const;
  if (!nonnegative(arrivals) || arrivals === 0) return "missing_arrivals" as const;
  if (routes.some((r) => !r.budgets?.length)) return "missing_budget" as const;
  if (routes.some((r) => r.budgets!.some((w) => w.fixedPerHour === null)))
    return "missing_fixed_demand" as const;
  const elapsedHours = (time.nowMs - time.epochStartMs) / HOUR;
  const constraints = routes.map((r) =>
    r.budgets!.map((w) => ({
      jobs:
        Math.max(0, w.remaining - w.reserved) +
        r.facts.flexibleStartsInEpoch +
        w.fixedPerHour! * elapsedHours,
      fixed: w.fixedPerHour!,
    })),
  );
  if (constraints.some((pools) => pools.some((p) => p.jobs <= 0))) return "no_capacity" as const;
  const rate = (index: number, pace: number) =>
    Math.max(0, Math.min(...constraints[index]!.map((p) => p.jobs * pace - p.fixed)));
  let low = 0;
  let high = Math.max(
    ...constraints.flatMap((pools) => pools.map((p) => (arrivals + p.fixed) / p.jobs)),
  );
  for (let n = 0; n < 48; n++) {
    const mid = (low + high) / 2;
    if (routes.reduce((sum, _, i) => sum + rate(i, mid), 0) >= arrivals) high = mid;
    else low = mid;
  }
  const scores = routes.map((r, i) => {
    const target = rate(i, high);
    return target > 0 ? (r.facts.flexibleStartsInEpoch + 1) / target : Infinity;
  });
  const best = Math.min(...scores);
  return routes.filter((_, i) => scores[i]! <= best + Math.max(1, best) * 1e-9);
}

function leastWorkflowLoss(
  routes: AutoQuotaCandidate[],
  field: "acceptedContributionsLost" | "prospectiveContributionsLost",
) {
  const best = Math.min(...routes.map((r) => r.facts[field] ?? Infinity));
  return routes.filter((r) => r.facts[field] === best || (r.facts[field] === null && best !== 0));
}

export type AutoQuotaReason =
  | "only_available"
  | "ordinary_allowance"
  | "tools_available"
  | "independent_review"
  | "workflow_required"
  | "workflow_headroom"
  | "available_capacity"
  | "upcoming_reset"
  | "depletion_balance"
  | "provider_rotation";

export function chooseAutoQuotaRoute(
  candidates: readonly AutoQuotaCandidate[],
  time: AutoQuotaPolicyTime,
  reviewOfDriver?: AutoQuotaEntitlement["driver"],
  tierDistance?: (candidate: AutoQuotaCandidate) => number,
) {
  if (candidates.length === 0) return null;
  let routes = [...candidates];
  let reason: AutoQuotaReason = "only_available";
  let alternative: AutoQuotaCandidate | null = null;
  const narrow = (next: AutoQuotaCandidate[], why: AutoQuotaReason) => {
    if (next.length === routes.length) return;
    alternative = routes.find((r) => !next.includes(r)) ?? null;
    reason = why;
    routes = next;
  };
  narrow(
    minimum(routes, (r) => Number(r.route.onCredits)),
    "ordinary_allowance",
  );
  narrow(
    minimum(routes, (r) => Number(r.facts.needsSignIn)),
    "tools_available",
  );
  narrow(leastWorkflowLoss(routes, "acceptedContributionsLost"), "workflow_required");
  if (reviewOfDriver !== undefined) {
    narrow(
      minimum(routes, (r) => Number(r.entitlement.driver === reviewOfDriver)),
      "independent_review",
    );
  }
  // Tier filtering and alias consolidation can later remove the candidate
  // that prevented this comparison.
  let workflowFailure: "accepted_workflow" | "prospective_workflow" | undefined;
  if (routes.some((r) => r.facts.acceptedContributionsLost === null)) {
    workflowFailure = "accepted_workflow";
  } else {
    narrow(leastWorkflowLoss(routes, "prospectiveContributionsLost"), "workflow_headroom");
    if (routes.some((r) => r.facts.prospectiveContributionsLost === null))
      workflowFailure = "prospective_workflow";
  }
  const expiry = new Map<AutoQuotaCandidate, number | null>();
  if (!workflowFailure) {
    narrow(
      minimum(routes, (r) => Number(r.budgets?.some((w) => w.remaining < 1) ?? false)),
      "available_capacity",
    );
  }
  if (tierDistance) {
    routes = minimum(routes, tierDistance);
  }
  if (!workflowFailure) {
    for (const route of routes) expiry.set(route, usefulAutoQuotaReset(route, time));
    narrow(
      minimum(routes, (r) => expiry.get(r) ?? Infinity),
      "upcoming_reset",
    );
  }
  // Multiple aliases or profiles can spend one entitlement. Give it exactly one share.
  const groups = Map.groupBy(routes, (r) =>
    JSON.stringify([r.entitlement.driver, r.entitlement.key]),
  );
  routes = [...groups.values()].map(rotatedAutoQuotaRoute);
  const comparison = routes.length > 1 ? (workflowFailure ?? balanced(routes, time)) : undefined;
  const comparisonFailure = typeof comparison === "string" ? comparison : undefined;
  if (Array.isArray(comparison)) narrow(comparison, "depletion_balance");
  const winner = rotatedAutoQuotaRoute(routes);
  if (routes.length > 1) {
    reason = "provider_rotation";
    alternative = routes.find((r) => r !== winner)!;
  }
  return {
    winner,
    reason,
    alternative,
    comparisonUnavailable: comparisonFailure !== undefined,
    ...(comparisonFailure ? { comparisonFailure } : {}),
    effectiveResetAtMs: expiry.get(winner) ?? null,
    alternativeResetAtMs: alternative ? (expiry.get(alternative) ?? null) : null,
  };
}

export function compareAutoQuotaChoices(
  candidates: readonly AutoQuotaCandidate[],
  time: AutoQuotaPolicyTime,
  legacySelection: AutoQuotaRoute["selection"] | null,
) {
  const decision = chooseAutoQuotaRoute(candidates, time);
  return {
    proposed: decision?.winner.route.selection ?? null,
    reason: decision?.reason ?? null,
    rotation: candidates.length ? rotatedAutoQuotaRoute(candidates).route.selection : null,
    legacy: legacySelection,
  };
}
