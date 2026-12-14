import type { EnvironmentId, NodeId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type AcceptedWorkflowRoute,
  bindWorkflowParticipant,
  type ProviderWorkflowRounds,
  waivableWorkflowParticipants,
  workflowDependents,
  workflowTargetRank,
} from "@t3tools/contracts/providerWorkflow";

export interface QuotaWorkflow {
  readonly declarationTaskId?: NodeId;
  readonly projectId: ProjectId;
  readonly rounds: ProviderWorkflowRounds;
  /** Live or completed assignments have already started. Their outstanding charge is accounted for by the meter. */
  readonly assignments: ReadonlyMap<string, ProviderDriverKind>;
  /** The routes accepted participants took, where known. */
  readonly members?: ReadonlyMap<string, AcceptedWorkflowRoute>;
  /** Participants whose task failed, was cancelled, or was interrupted. */
  readonly ended?: ReadonlySet<string>;
}

const workflowWaivers = (workflow: QuotaWorkflow) =>
  waivableWorkflowParticipants(workflow.rounds, workflow.ended);

export interface WorkflowChargeRoute {
  readonly projectId: ProjectId;
  readonly environmentId?: EnvironmentId;
  readonly driver: ProviderDriverKind;
  readonly selection: ModelSelection;
  readonly role?: DelegatedTaskRole;
  /** Stable entitlement and window keys shared by aliases and models that use the same quota. */
  readonly entitlementKey: string | null;
  readonly meters:
    | readonly {
        readonly key: string;
        readonly remainingPercent: number;
        readonly percentPerTurn: number;
      }[]
    | null;
}

export interface WorkflowQuotaClaim {
  readonly declarationTaskId: NodeId;
  readonly participant: string;
}
export interface WorkflowPressure {
  readonly acceptedContributionsLost: number | null;
  readonly prospectiveContributionsLost: number | null;
  /** Comparable turns that all optimal assignments require, keyed by the candidate's meter key. */
  readonly protectedTurns: ReadonlyMap<string, number> | null;
}

const meterKey = (entitlement: string, window: string) => JSON.stringify([entitlement, window]);
const measured = (route: WorkflowChargeRoute) =>
  !!route.entitlementKey &&
  !!route.meters?.length &&
  new Set(route.meters.map((m) => m.key)).size === route.meters.length &&
  route.meters.every(
    (meter) =>
      Number.isFinite(meter.remainingPercent) &&
      meter.remainingPercent >= 0 &&
      Number.isFinite(meter.percentPerTurn) &&
      meter.percentPerTurn > 0,
  );
const epsilon = 1e-8;

type Contributions = { readonly required: number; readonly optional: number };
type Score = Contributions & { readonly fallbackSeats: number; readonly fallbackRank: number };
const emptyScore: Score = { required: 0, optional: 0, fallbackSeats: 0, fallbackRank: 0 };

interface WorkRound {
  readonly workflow: QuotaWorkflow;
  readonly round: ProviderWorkflowRounds[number];
  readonly nextWorkflow: number;
}

// Exact matching is bounded independently of catalog size. An unresolved search contributes no strong routing evidence.
const MAX_SEARCH_STATES = 40_000;
function solve(
  rounds: readonly WorkRound[],
  routes: readonly WorkflowChargeRoute[],
  original: ReadonlyMap<string, number>,
  budget: { remaining: number },
  prepaid?: { claim: WorkflowQuotaClaim; route: WorkflowChargeRoute },
  allowUnpriced?: ReadonlySet<WorkflowChargeRoute>,
) {
  const remaining = new Map(original);
  const waivers = new Map(rounds.map((work) => [work.workflow, workflowWaivers(work.workflow)]));
  // Only a seat some target names can have a dependent, and a seat credited in this branch has its route here.
  const named = new Map(
    rounds.map((work) => [
      work.workflow,
      new Set(
        work.workflow.rounds.flatMap((round) =>
          round.participants.flatMap(
            (p) => p.targets?.flatMap((t) => t.differentDriverFrom ?? []) ?? [],
          ),
        ),
      ),
    ]),
  );
  const credited = new Map(
    rounds.map((work) => [work.workflow, new Map<string, AcceptedWorkflowRoute>()]),
  );
  let best: Score | null = null;
  const minimumDebit = new Map<string, number>();
  let completed = true;
  const choices = routes.flatMap((route) =>
    measured(route) ? [route] : allowUnpriced?.has(route) ? [{ ...route, meters: [] }] : [],
  );
  const bounds: Contributions[][] = [];
  let potential: Contributions = emptyScore;
  for (let r = rounds.length - 1; r >= 0; r--) {
    const work = rounds[r]!;
    const counts: Contributions[] = [];
    counts[work.round.participants.length] = potential;
    for (let p = work.round.participants.length - 1; p >= 0; p--) {
      const member = work.round.participants[p]!;
      if (!work.workflow.assignments.has(member.id))
        potential = {
          required: potential.required + Number(!member.maySkip),
          optional: potential.optional + Number(!!member.maySkip),
        };
      counts[p] = potential;
    }
    bounds[r] = counts;
  }
  const consider = (score: Score) => {
    const comparison =
      best === null
        ? 1
        : score.required - best.required ||
          score.optional - best.optional ||
          best.fallbackSeats - score.fallbackSeats ||
          best.fallbackRank - score.fallbackRank;
    if (comparison < 0) return;
    best = score;
    for (const [key, total] of original) {
      const used = total - remaining.get(key)!;
      minimumDebit.set(key, comparison > 0 ? used : Math.min(minimumDebit.get(key) ?? used, used));
    }
  };
  const spend = (route: WorkflowChargeRoute, direction: 1 | -1) => {
    for (const meter of route.meters!) {
      const key = meterKey(route.entitlementKey!, meter.key);
      remaining.set(key, remaining.get(key)! + direction * meter.percentPerTurn);
    }
  };
  const visit = (
    roundIndex: number,
    seatIndex: number,
    assigned: Map<string, ProviderDriverKind>,
    score: Score,
    inRound: Score,
  ) => {
    if (--budget.remaining < 0) {
      completed = false;
      return;
    }
    const work = rounds[roundIndex];
    if (!work) {
      consider(score);
      return;
    }
    if (best) {
      const bound = bounds[roundIndex]![seatIndex]!;
      const required = score.required + inRound.required + bound.required;
      if (
        required < best.required ||
        (required === best.required &&
          score.optional + inRound.optional + bound.optional < best.optional)
      )
        return;
    }
    const seat = work.round.participants[seatIndex];
    if (!seat) {
      const drivers = new Set(
        work.round.participants.flatMap((p) => (assigned.has(p.id) ? [assigned.get(p.id)!] : [])),
      );
      const diverse = drivers.size >= (work.round.minimumDistinctDrivers ?? 0);
      const fulfillsRound =
        diverse && work.round.participants.every((p) => p.maySkip || assigned.has(p.id));
      const next = fulfillsRound ? roundIndex + 1 : work.nextWorkflow;
      const total = diverse
        ? {
            required: score.required + inRound.required,
            optional: score.optional + inRound.optional,
            fallbackSeats: score.fallbackSeats + inRound.fallbackSeats,
            fallbackRank: score.fallbackRank + inRound.fallbackRank,
          }
        : score;
      visit(
        next,
        0,
        next === work.nextWorkflow ? new Map(rounds[next]?.workflow.assignments) : assigned,
        total,
        emptyScore,
      );
      return;
    }
    if (assigned.has(seat.id)) {
      visit(roundIndex, seatIndex + 1, assigned, score, inRound);
      return;
    }
    // Seats are visited in declaration order, so a reference this branch skipped is waived here.
    const bound = bindWorkflowParticipant(seat, assigned, waivers.get(work.workflow)!);
    const taken = credited.get(work.workflow)!;
    // A participant that took a target naming this seat while the reference was waived needs a different driver.
    const independentOf = named.get(work.workflow)!.has(seat.id)
      ? new Set(
          workflowDependents(
            work.workflow.rounds,
            seat.id,
            new Map(
              [...assigned].map(([id, driver]) => [
                id,
                taken.get(id) ?? work.workflow.members?.get(id) ?? { driver },
              ]),
            ),
            waivers.get(work.workflow)!,
          ).map((dependent) => dependent.driver),
        )
      : undefined;
    const credit = (route: WorkflowChargeRoute, targetRank: number) => {
      assigned.set(seat.id, route.driver);
      taken.set(seat.id, route);
      visit(roundIndex, seatIndex + 1, assigned, score, {
        required: inRound.required + Number(!seat.maySkip),
        optional: inRound.optional + Number(!!seat.maySkip),
        fallbackSeats: inRound.fallbackSeats + Number(targetRank > 0),
        fallbackRank: inRound.fallbackRank + targetRank,
      });
      assigned.delete(seat.id);
      taken.delete(seat.id);
    };
    if (
      prepaid &&
      work.workflow.declarationTaskId === prepaid.claim.declarationTaskId &&
      seat.id === prepaid.claim.participant
    ) {
      const route = prepaid.route;
      const rank = workflowTargetRank(
        bound,
        route.driver,
        route.selection,
        assigned,
        route.environmentId,
      );
      if (
        route.projectId === work.workflow.projectId &&
        rank !== null &&
        !independentOf?.has(route.driver)
      ) {
        credit(route, rank);
        return;
      }
    }
    const tried = new Set<string>();
    for (const route of choices) {
      if (--budget.remaining < 0) {
        completed = false;
        return;
      }
      if (
        route.projectId !== work.workflow.projectId ||
        (route.role && route.role !== (seat.role ?? "general"))
      )
        continue;
      const rank = workflowTargetRank(
        bound,
        route.driver,
        route.selection,
        assigned,
        route.environmentId,
      );
      if (rank === null || independentOf?.has(route.driver)) continue;
      const meters = route.meters!;
      // Identical charges and driver have the same future consequences for this seat.
      const key = JSON.stringify([
        route.driver,
        route.entitlementKey,
        rank,
        meters.map((m) => [m.key, m.percentPerTurn]).toSorted(),
      ]);
      if (tried.has(key)) continue;
      tried.add(key);
      if (
        !meters.every(
          (m) =>
            remaining.get(meterKey(route.entitlementKey!, m.key))! + epsilon >= m.percentPerTurn,
        )
      )
        continue;
      spend(route, -1);
      credit(route, rank);
      spend(route, 1);
      if (!completed) return;
    }
    visit(roundIndex, seatIndex + 1, assigned, score, inRound);
  };
  visit(0, 0, new Map(rounds[0]?.workflow.assignments), emptyScore, emptyScore);
  return completed && best ? { score: best as Score, minimumDebit } : null;
}

/** One potential contribution per available driver when the caller hasn't supplied a more specific upcoming workflow. */
export function prospectiveProviderExchange(
  projectId: ProjectId,
  routes: readonly WorkflowChargeRoute[],
): QuotaWorkflow | undefined {
  const drivers = [
    ...new Set(
      routes
        .filter((route) => route.projectId === projectId && !route.environmentId)
        .map((route) => route.driver),
    ),
  ].sort();
  if (drivers.length < 2) return undefined;
  const [first, ...rest] = drivers;
  const seat = (driverKind: ProviderDriverKind) => ({
    id: driverKind,
    targets: [{ driverKind }] as const,
  });
  return {
    projectId,
    assignments: new Map(),
    rounds: [{ id: "providers", participants: [seat(first!), ...rest.map(seat)] }],
  };
}

function pendingWorkflowPools(
  candidates: readonly WorkflowChargeRoute[],
  available: readonly WorkflowChargeRoute[],
  workflows: readonly QuotaWorkflow[],
  claim?: WorkflowQuotaClaim,
) {
  const routes = [...available, ...candidates];
  const driverKey = (r: WorkflowChargeRoute) => JSON.stringify([r.projectId, r.driver]);
  const unknownAccounts = new Set(routes.filter((r) => !r.entitlementKey).map(driverKey));
  const poolKey = (r: WorkflowChargeRoute) =>
    JSON.stringify([
      r.projectId,
      r.driver,
      unknownAccounts.has(driverKey(r)) ? null : r.entitlementKey,
    ]);
  // Workflows can constrain each other through any allowance either could spend.
  const groups: { pools: Set<string>; unpriced: Set<WorkflowChargeRoute>; hasClaim: boolean }[] =
    [];
  for (const workflow of workflows) {
    const seats = workflow.rounds
      .flatMap((r) => r.participants)
      .filter((seat) => !workflow.assignments.has(seat.id));
    const waivable = workflowWaivers(workflow);
    const prepaid =
      claim && workflow.declarationTaskId === claim.declarationTaskId
        ? seats.find(
            (seat) =>
              seat.id === claim.participant &&
              candidates.every(
                (c) =>
                  c.projectId === workflow.projectId &&
                  workflowTargetRank(
                    bindWorkflowParticipant(seat, workflow.assignments, waivable),
                    c.driver,
                    c.selection,
                    workflow.assignments,
                    c.environmentId,
                  ) !== null,
              ),
          )
        : undefined;
    const pending = seats
      .filter((s) => s !== prepaid)
      .map((seat) => ({
        ...seat,
        targets: seat.targets?.map((t) => ({
          ...t,
          differentDriverFrom: t.differentDriverFrom?.filter((id) => workflow.assignments.has(id)),
        })) as typeof seat.targets,
      }));
    const future = available.filter(
      (r) =>
        r.projectId === workflow.projectId &&
        pending.some(
          (s) =>
            (!r.role || r.role === (s.role ?? "general")) &&
            workflowTargetRank(s, r.driver, r.selection, workflow.assignments, r.environmentId) !==
              null,
        ),
    );
    const group = {
      pools: new Set(future.map(poolKey)),
      unpriced: new Set(future.filter((r) => !measured(r))),
      hasClaim: prepaid !== undefined,
    };
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i]!;
      if (group.pools.isDisjointFrom(other.pools)) continue;
      group.pools = group.pools.union(other.pools);
      group.unpriced = group.unpriced.union(other.unpriced);
      group.hasClaim ||= other.hasClaim;
      groups.splice(i, 1);
    }
    groups.push(group);
  }
  return { poolKey, groups };
}

/** Evaluate a single flexible start against outstanding workflows. The caller still admits any sole eligible route. */
export function autoWorkflowPressure(
  candidates: readonly WorkflowChargeRoute[],
  available: readonly WorkflowChargeRoute[],
  accepted: readonly QuotaWorkflow[],
  prospective?: QuotaWorkflow,
  claim?: WorkflowQuotaClaim,
): ReadonlyMap<WorkflowChargeRoute, WorkflowPressure> {
  const unmeasured: WorkflowPressure = {
    acceptedContributionsLost: accepted.length ? null : 0,
    prospectiveContributionsLost: null,
    protectedTurns: null,
  };
  const safe = { acceptedContributionsLost: 0, prospectiveContributionsLost: 0 };
  const unknown = () => new Map(candidates.map((candidate) => [candidate, unmeasured]));
  const workflows = accepted.length ? accepted : prospective ? [prospective] : [];
  if (!workflows.length)
    return new Map(
      candidates.map((candidate) => [candidate, { ...safe, protectedTurns: new Map() }]),
    );
  const rounds: WorkRound[] = [];
  let totalSeats = 0;
  for (const workflow of workflows) {
    const nextWorkflow = rounds.length + workflow.rounds.length;
    for (const round of workflow.rounds) {
      totalSeats += round.participants.length;
      if (totalSeats > 128) return unknown();
      rounds.push({ workflow, round, nextWorkflow });
    }
  }
  const balances = new Map<string, number>();
  for (const route of [...available, ...candidates].filter(measured))
    for (const meter of route.meters!) {
      const key = meterKey(route.entitlementKey!, meter.key);
      balances.set(key, Math.min(balances.get(key) ?? Infinity, meter.remainingPercent));
    }
  const { poolKey, groups } = pendingWorkflowPools(candidates, available, workflows, claim);
  const budget = { remaining: MAX_SEARCH_STATES };
  const base = solve(rounds, available, balances, budget);
  if (!base) return unknown();
  const output = new Map<WorkflowChargeRoute, WorkflowPressure>();
  const optimisticBaselines = new Map<ReadonlySet<WorkflowChargeRoute>, typeof base>();
  const claimGroup = groups.find((g) => g.hasClaim);
  for (const route of candidates) {
    const pool = poolKey(route);
    const group = groups.find((g) => g.pools.has(pool));
    if (!measured(route)) {
      output.set(route, group || claimGroup ? unmeasured : { ...safe, protectedTurns: null });
      continue;
    }
    const after = new Map(balances);
    for (const meter of route.meters!) {
      const key = meterKey(route.entitlementKey!, meter.key);
      after.set(key, Math.max(0, after.get(key)! - meter.percentPerTurn));
    }
    const prepaid = claim ? { claim, route } : undefined;
    const next = solve(rounds, available, after, budget, prepaid);
    if (!next) return unknown();
    const required = Math.max(0, base.score.required - next.score.required);
    const helpful = Math.max(0, base.score.optional - next.score.optional);
    const preferenceLost =
      !required && !helpful ? Math.max(0, next.score.fallbackSeats - base.score.fallbackSeats) : 0;
    const unpriced = group?.unpriced ?? new Set<WorkflowChargeRoute>();
    const uncertainFuture =
      claimGroup && claimGroup !== group ? unpriced.union(claimGroup.unpriced) : unpriced;
    let requiredLoss: number | null = required;
    let helpfulLoss: number | null =
      (accepted.length ? helpful : required + helpful) + preferenceLost;
    let reserveUncertain = [...unpriced].some((future) => poolKey(future) === pool);
    if (uncertainFuture.size) {
      // Free fallback seats bound what could be achieved at any unknown positive price.
      const optimisticBefore =
        optimisticBaselines.get(uncertainFuture) ??
        solve(rounds, available, balances, budget, undefined, uncertainFuture);
      const optimisticAfter = solve(rounds, available, after, budget, prepaid, uncertainFuture);
      if (!optimisticBefore || !optimisticAfter) return unknown();
      optimisticBaselines.set(uncertainFuture, optimisticBefore);
      const sameScore = (a: Score, b: Score) =>
        a.required === b.required &&
        a.optional === b.optional &&
        a.fallbackSeats === b.fallbackSeats &&
        a.fallbackRank === b.fallbackRank;
      const leastRequired = Math.max(0, base.score.required - optimisticAfter.score.required);
      const mostRequired = Math.max(0, optimisticBefore.score.required - next.score.required);
      requiredLoss = leastRequired === mostRequired ? leastRequired : null;
      if (
        !sameScore(base.score, optimisticBefore.score) ||
        !sameScore(next.score, optimisticAfter.score)
      ) {
        helpfulLoss = null;
        reserveUncertain ||= group !== undefined;
      }
      const lower = prepaid ? optimisticAfter.minimumDebit : optimisticBefore.minimumDebit;
      const upper = prepaid ? next.minimumDebit : base.minimumDebit;
      reserveUncertain ||= route.meters!.some((m) => {
        const key = meterKey(route.entitlementKey!, m.key);
        return Math.abs((lower.get(key) ?? 0) - (upper.get(key) ?? 0)) > epsilon;
      });
    }
    const debit =
      claim && workflows.some((w) => w.declarationTaskId === claim.declarationTaskId)
        ? next.minimumDebit
        : base.minimumDebit;
    const protectedTurns = new Map(
      route.meters!.map((meter) => [
        meter.key,
        Math.max(0, debit.get(meterKey(route.entitlementKey!, meter.key)) ?? 0) /
          meter.percentPerTurn,
      ]),
    );
    output.set(route, {
      acceptedContributionsLost: accepted.length ? requiredLoss : 0,
      prospectiveContributionsLost: helpfulLoss,
      protectedTurns: reserveUncertain ? null : protectedTurns,
    });
  }
  return output;
}
