import type { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import { isReasoningEffortOption } from "@t3tools/contracts/model";
import {
  AutoCapabilityTier,
  type AutoRouteExclusion,
  ModelSelection,
  type AutoRoutingConstraints,
} from "@t3tools/contracts/modelSelection";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import {
  bindWorkflowParticipant,
  type ProviderWorkflowParticipation,
  type LinkedWorkflowSeat,
  type ProviderWorkflowParticipant,
  waivableWorkflowParticipants,
  workflowDependents,
  workflowParticipant,
  workflowTargetRank,
} from "@t3tools/contracts/providerWorkflow";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  modelSelectionsEqual,
  withLegacyOptionSelections,
  withLegacyThinkingLevelOption,
} from "@t3tools/shared/model";
import {
  quotaAwareAutoModelTier,
  resolveQuotaAwareAutoProfiles,
  supportsNativeAutoOptions,
} from "@t3tools/shared/serverSettings";
import { usageObservationAge, usageWindowAppliesToModel } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  autoDiagnosticModel,
  autoFundingEvidence,
  automaticAccountEligibility,
  type AutoQuotaCandidateContext,
} from "./AccountRouting.ts";
import {
  autoQuotaAccountBinding,
  autoQuotaCapacities,
  earliestAutoQuotaRecovery,
  type AutoQuotaEntitlement,
  type AutoQuotaRoute,
} from "./autoQuotaCapacity.ts";
import {
  autoQuotaChargeIntervals,
  autoQuotaSeriesKey,
  estimateAutoQuotaConsumption,
  observedAutoQuotaRefill,
} from "./autoQuotaCalibration.ts";
import {
  chooseAutoQuotaRoute,
  prepareAutoQuotaCandidates,
  rotatedAutoQuotaRoute,
  type AutoQuotaCandidate,
  type AutoQuotaPoolFacts,
} from "./autoQuotaPolicy.ts";
import {
  captureQuotaSamples,
  readQuotaRotationStarts,
  readQuotaRuns,
  readQuotaSamples,
  usageHistoryForRoutingMs,
} from "./AutoQuotaHistory.ts";

import { readAcceptedQuotaWorkflows, type WorkflowAssignmentRetry } from "./AutoWorkflowDemand.ts";
import {
  dependentsText,
  workflowDeclarationMissing,
  workflowParticipantRefusal,
  workflowRefusal,
  workflowTargetsText,
} from "./workflowRefusal.ts";
import {
  autoWorkflowPressure,
  prospectiveProviderExchange,
  type QuotaWorkflow,
  type WorkflowChargeRoute,
  type WorkflowQuotaClaim,
} from "./autoWorkflowProtection.ts";

interface DestinationOptions {
  readonly retryWorkflowAssignment?: WorkflowAssignmentRetry;
  readonly requesterThreadId?: ThreadId;
  readonly linkedSeat?: LinkedWorkflowSeat;
  readonly workflow?: ProviderWorkflowParticipation;
  readonly declarationTaskId?: NodeId;
  readonly role?: DelegatedTaskRole;
  readonly reviewOfInstanceId?: ServerProvider["instanceId"];
  readonly accepts?: (provider: ServerProvider, selection: ModelSelection) => boolean;
  readonly requiredOptions?: ModelSelection["options"];
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
}

const workSeries = (workClass: string, role?: DelegatedTaskRole | null) =>
  workClass === "delegated" && role ? workClass + "/" + role : workClass;

const acceptedDemand = Effect.fn("AutoQuota.acceptedDemand")(function* (
  projectId: ProjectId,
  options: DestinationOptions,
) {
  const workflow = options.workflow;
  const id = workflow?.declaredBy ?? options.declarationTaskId;
  const stored = yield* readAcceptedQuotaWorkflows(projectId, id);
  const plans: QuotaWorkflow[] = stored.filter((plan) => plan.projectId === projectId);
  const retry = options.retryWorkflowAssignment;
  if (!workflow) return retry ? null : { plans };
  if (!id || options.linkedSeat) return null;
  const source = stored.find((p) => p.declarationTaskId === id);
  const member = source?.members.get(workflow.participant);
  if (retry) {
    if (
      !source ||
      !member ||
      member.taskId !== retry.taskId ||
      member.driver !== retry.expectedDriver ||
      !member.childThreadId ||
      member.childThreadId !== options.requesterThreadId ||
      member.childProjectId !== projectId ||
      member.environmentId ||
      member.status === "completed" ||
      (member.role && member.role !== options.role)
    )
      return null;
  } else if (
    source &&
    ((options.requesterThreadId && source.parentThreadId !== options.requesterThreadId) ||
      (source.projectId !== projectId && !options.requesterThreadId))
  ) {
    return { refusal: workflowDeclarationMissing(id) };
  } else {
    const rounds = source?.rounds ?? (workflow.declaredBy ? undefined : workflow.rounds);
    const roster = [...(source?.members ?? [])].map(([participant, accepted]) => ({
      participant,
      taskId: accepted.taskId,
      status: accepted.status,
      driver: accepted.driver,
    }));
    // Auto reads only active workflows, so here a finished declaration looks the same as a missing one.
    const refusal = rounds
      ? workflowParticipantRefusal({ membership: workflow, rounds, roster, role: options.role })
      : workflowRefusal(
          "declaration_inactive",
          `Workflow declaration "${id}" is not active in this parent thread: none of its tasks is running or awaiting delivery, its declaring run was stopped, or it does not exist. Auto routes only participants of active workflows, so name a target for this participant, or declare a new workflow with rounds.`,
        );
    if (refusal) return { refusal };
  }
  const rounds = source?.rounds ?? (!workflow.declaredBy && !retry ? workflow.rounds : undefined);
  const round = rounds?.find((r) => r.participants.some((p) => p.id === workflow.participant));
  const seat = round?.participants.find((p) => p.id === workflow.participant);
  if (!rounds || !round || !seat || (seat.role && options.role && seat.role !== options.role))
    return null;
  const assignments = new Map(source?.assignments);
  assignments.delete(seat.id);
  const plan: QuotaWorkflow = {
    declarationTaskId: id,
    projectId: source?.projectId ?? projectId,
    rounds,
    assignments,
    ...(source ? { members: source.members } : {}),
    ...(source?.ended ? { ended: source.ended } : {}),
  };
  if (plan.projectId === projectId) {
    const index = plans.findIndex((p) => p.declarationTaskId === id);
    if (index === -1) plans.push(plan);
    else plans[index] = plan;
  }
  const waivable = waivableWorkflowParticipants(rounds, source?.ended);
  // A later participant keeps the target it was accepted with: a reassignment, and a seat that
  // joins after one accepted while its reference here was waived, must take another driver.
  const dependent = source ? workflowDependents(rounds, seat.id, source.members, waivable) : [];
  const used = new Set(
    round.participants.flatMap((p) => (assignments.has(p.id) ? [assignments.get(p.id)!] : [])),
  );
  const remaining = round.participants.filter((p) => !assignments.has(p.id)).length;
  const needsNewDriver = used.size + remaining - 1 < (round.minimumDistinctDrivers ?? 0);
  // An unknown route may need any driver other than the original, so a reassignment keeps it.
  const allowedDriver = (driver: ServerProvider["driver"]) =>
    (!needsNewDriver || !used.has(driver)) &&
    (driver === retry?.expectedDriver ||
      !dependent.some((peer) => (retry !== undefined && peer.unknown) || peer.driver === driver));
  return {
    plans,
    plan,
    seat,
    waivable,
    dependent,
    allowedDriver,
    claim: { declarationTaskId: id, participant: seat.id },
  };
});

export const quotaWorkflowSeats = Effect.fn("AutoQuota.workflowSeats")(function* (
  projectId: ProjectId,
  options: DestinationOptions,
) {
  const demand = yield* acceptedDemand(projectId, options);
  if (!demand || "refusal" in demand) return [];
  const local = demand.plans.flatMap((plan) =>
    plan.rounds.flatMap((round) =>
      round.participants.filter((member) => !plan.assignments.has(member.id)),
    ),
  );
  // A parent may explicitly delegate across projects. Only this seat is being priced in the destination.
  return demand.seat && demand.plan?.projectId !== projectId ? [...local, demand.seat] : local;
});

function mapNonEmpty<A, B>(items: readonly [A, ...A[]], map: (item: A) => B): readonly [B, ...B[]] {
  return [map(items[0]), ...items.slice(1).map(map)];
}

// A workspace funding proof belongs to the exact model queried at this destination.
function selectionsForSeat(
  context: AutoQuotaCandidateContext,
  seat?: ProviderWorkflowParticipant,
  required: NonNullable<ModelSelection["options"]> = [],
  includeTierAlternatives = false,
) {
  const selections: ModelSelection[] = [];
  if (new Set(required.map((option) => option.id)).size !== required.length) return selections;
  const append = (selection: ModelSelection) => {
    if (!selections.some((s) => modelSelectionsEqual(s, selection))) selections.push(selection);
  };
  for (const account of context.providers) {
    if (!context.executableInstanceIds.has(account.instanceId)) continue;
    const base = context.selections.find((s) => s.instanceId === account.instanceId);
    const models = new Map(account.models.map((model) => [model.slug, model]));
    const funded = (slug: string) => {
      const model = models.get(slug);
      if (!model) return false;
      if (account.auth.fundingScope !== "workspace")
        return (model.funding ?? account.auth.funding) === "included";
      if (model.funding === "unknown" || model.funding === "metered") return false;
      return context.workspaceFundingByModel
        ? context.workspaceFundingByModel.get(account.instanceId)?.get(slug) === "included"
        : slug === base?.model && context.workspaceFunding?.get(account.instanceId) === "included";
    };
    const accountOptionIds = account.models.flatMap((m) => m.capabilities?.optionDescriptors ?? []);
    for (const target of seat?.targets ?? [{}]) {
      if (
        target.environmentId !== undefined ||
        (target.driverKind && target.driverKind !== account.driver) ||
        (target.providerInstanceId && target.providerInstanceId !== account.instanceId)
      )
        continue;
      if (target.model === undefined) {
        const targetOptions = withLegacyThinkingLevelOption(accountOptionIds, target.options ?? []);
        const requiredOptions = withLegacyThinkingLevelOption(accountOptionIds, required);
        if (
          requiredOptions.some((o) =>
            targetOptions.some((t) => t.id === o.id && t.value !== o.value),
          )
        )
          continue;
        const requested = new Map([...targetOptions, ...requiredOptions].map((o) => [o.id, o]));
        const options = [...requested.values()];
        if (!base && !options.length) continue;
        for (const profile of resolveQuotaAwareAutoProfiles(
          account,
          funded,
          options,
          includeTierAlternatives,
        ))
          append(profile);
        continue;
      }
      const model = models.get(target.model);
      if (!model || !funded(model.slug)) continue;
      const descriptors = model.capabilities?.optionDescriptors ?? [];
      const targetOptions = withLegacyOptionSelections(descriptors, target.options) ?? [];
      const requiredOptions = withLegacyOptionSelections(descriptors, required) ?? [];
      if (
        requiredOptions.some((o) => targetOptions.some((t) => t.id === o.id && t.value !== o.value))
      )
        continue;
      const requested = new Map([...targetOptions, ...requiredOptions].map((o) => [o.id, o]));
      const options = [...requested.values()];
      if (!supportsNativeAutoOptions(model, options)) continue;
      const defaults =
        model.slug === base?.model
          ? resolveQuotaAwareAutoProfiles(account, (slug) => slug === model.slug)[0]?.options
          : undefined;
      const merged = new Map((defaults ?? []).map((o) => [o.id, o]));
      for (const option of options) merged.set(option.id, option);
      append({
        instanceId: account.instanceId,
        model: model.slug,
        ...(merged.size ? { options: [...merged.values()] } : {}),
      });
    }
  }
  return selections;
}

// Within an instance use the first catalog model when the policy cannot distinguish the choices.
function preferredInstanceRoutes(
  candidates: readonly AutoQuotaCandidate[],
  ordered: readonly ModelSelection[],
  equivalent: (a: AutoQuotaCandidate, b: AutoQuotaCandidate) => boolean,
) {
  const byInstance = Map.groupBy(candidates, (c) => c.route.selection.instanceId);
  const preferred = new Map<ServerProvider["instanceId"], AutoQuotaCandidate[]>();
  for (const selection of ordered) {
    const next = byInstance
      .get(selection.instanceId)
      ?.find((c) => modelSelectionsEqual(c.route.selection, selection));
    if (!next) continue;
    const kept = preferred.get(selection.instanceId) ?? [];
    if (!kept.some((prior) => equivalent(prior, next))) {
      kept.push(next);
      preferred.set(selection.instanceId, kept);
    }
  }
  return [...preferred.values()].flat();
}

const spendsLastTurn = (c: AutoQuotaCandidate) => c.budgets?.some((w) => w.remaining < 1) ?? false;
const sameProtectedChoice = (a: AutoQuotaCandidate, b: AutoQuotaCandidate) =>
  a.route.onCredits === b.route.onCredits &&
  a.facts.acceptedContributionsLost === b.facts.acceptedContributionsLost &&
  a.facts.prospectiveContributionsLost === b.facts.prospectiveContributionsLost &&
  spendsLastTurn(a) === spendsLastTurn(b);
const sameFuturePools = (a: AutoQuotaCandidate, b: AutoQuotaCandidate) =>
  a.route.onCredits === b.route.onCredits &&
  a.route.windows.length === b.route.windows.length &&
  a.route.windows.every((window, i) => {
    const other = b.route.windows[i];
    if (!other || window.id !== other.id) return false;
    const cost = (candidate: AutoQuotaCandidate, key: string | null) =>
      key === null ? undefined : candidate.facts.pools.get(key)?.calibration?.percentPerTurn;
    return cost(a, window.definitionKey) === cost(b, other.definitionKey);
  });

function chargeRoute(
  projectId: ProjectId,
  candidate: AutoQuotaCandidate,
  role?: DelegatedTaskRole,
): WorkflowChargeRoute {
  const meters =
    candidate.budgets?.map((b, i) => {
      const key = candidate.route.windows[i]!.definitionKey!;
      const percentPerTurn = candidate.facts.pools.get(key)!.calibration!.percentPerTurn;
      return { key, percentPerTurn, remainingPercent: b.remaining * percentPerTurn };
    }) ?? null;
  return {
    projectId,
    ...(role ? { role } : {}),
    driver: candidate.entitlement.driver,
    selection: candidate.route.selection,
    entitlementKey: candidate.entitlement.key,
    meters,
  };
}

function protectQuotaCandidates(
  projectId: ProjectId,
  candidates: readonly AutoQuotaCandidate[],
  future: readonly WorkflowChargeRoute[],
  plans: readonly QuotaWorkflow[],
  claim?: WorkflowQuotaClaim,
) {
  const charges = candidates.map((c) => chargeRoute(projectId, c));
  const pressure = autoWorkflowPressure(
    charges,
    future,
    plans,
    prospectiveProviderExchange(projectId, future),
    claim,
  );
  return candidates.map((candidate, i): AutoQuotaCandidate => {
    const p = pressure.get(charges[i]!)!;
    const reserved = p.protectedTurns;
    return {
      ...candidate,
      facts: {
        ...candidate.facts,
        acceptedContributionsLost: p.acceptedContributionsLost,
        prospectiveContributionsLost: p.prospectiveContributionsLost,
        pools: new Map(
          [...candidate.facts.pools].map(([key, f]) => [
            key,
            { ...f, protectedTurns: reserved === null ? null : (reserved.get(key) ?? 0) },
          ]),
        ),
      },
      budgets:
        reserved === null
          ? null
          : (candidate.budgets?.map((b, j) => ({
              ...b,
              reserved: reserved.get(candidate.route.windows[j]!.definitionKey!) ?? 0,
            })) ?? null),
    };
  });
}

const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const hourMs = 3_600_000;

function matchesToken(value: string, token: string): boolean {
  return new RegExp(`(?:^|[-_. ])${token}(?:$|[-_. \\[])`, "i").test(value);
}

function normalizeVendorFamily(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return "";
  switch (normalized) {
    case "anthropic":
    case "claude":
    case "claudeagent":
    case "claude-agent":
    case "claude_agent":
    case "claude-code":
    case "claudecode":
      return "anthropic";
    case "openai":
    case "codex":
    case "gpt":
    case "chatgpt":
      return "openai";
    case "google":
    case "gemini":
    case "antigravity":
      return "google";
    case "xai":
    case "x-ai":
    case "x.ai":
    case "grok":
      return "xai";
    case "muse":
    case "musecode":
    case "muse-code":
      return "muse";
    default:
      return normalized;
  }
}

const KNOWN_SLICE_VENDORS = new Set(["anthropic", "openai", "google", "xai"]);

function vendorFamilyOfDriver(driver: string, modelSlug?: string | null | undefined): string {
  const trimmedModel = modelSlug?.trim();
  if (trimmedModel !== undefined && trimmedModel.length > 0) {
    const slashIndex = trimmedModel.indexOf("/");
    if (slashIndex > 0) {
      const prefixVendor = normalizeVendorFamily(trimmedModel.slice(0, slashIndex));
      if (KNOWN_SLICE_VENDORS.has(prefixVendor)) {
        return prefixVendor;
      }
    }
    if (
      matchesToken(trimmedModel, "claude") ||
      matchesToken(trimmedModel, "opus") ||
      matchesToken(trimmedModel, "sonnet") ||
      matchesToken(trimmedModel, "haiku")
    ) {
      return "anthropic";
    }
    if (
      matchesToken(trimmedModel, "gpt") ||
      matchesToken(trimmedModel, "codex") ||
      matchesToken(trimmedModel, "astra") ||
      matchesToken(trimmedModel, "sol") ||
      matchesToken(trimmedModel, "terra") ||
      matchesToken(trimmedModel, "luna") ||
      /^(?:openai\.)?(?:o1|o3|o4)(?:$|[-_.])/i.test(trimmedModel)
    ) {
      return "openai";
    }
    if (
      matchesToken(trimmedModel, "gemini") ||
      matchesToken(trimmedModel, "neon") ||
      matchesToken(trimmedModel, "argon")
    ) {
      return "google";
    }
    if (matchesToken(trimmedModel, "grok")) {
      return "xai";
    }
  }
  return normalizeVendorFamily(String(driver));
}

function excludedVendorFamilies(
  constraints: AutoRoutingConstraints | undefined,
): ReadonlySet<string> {
  if (constraints?.excludeVendorFamily === undefined) return new Set();
  const values =
    typeof constraints.excludeVendorFamily === "string"
      ? [constraints.excludeVendorFamily]
      : constraints.excludeVendorFamily;
  const result = new Set<string>();
  for (const value of values) {
    const normalized = normalizeVendorFamily(value);
    if (normalized.length > 0) {
      result.add(normalized);
    }
  }
  return result;
}

/** Whether `constraints` exclude the vendor family of `model` on `driver`. */
export function excludesQuotaVendor(
  constraints: AutoRoutingConstraints | undefined,
  driver: ServerProvider["driver"],
  model: string,
): boolean {
  return excludedVendorFamilies(constraints).has(vendorFamilyOfDriver(driver, model));
}

/**
 * Only a scheduled task must wait for an allowed vendor. Interactive and delegated requests
 * can fall back to the excluded family when no other family has room.
 */
export const chooseQuotaDestination = Effect.fn("AutoQuota.chooseDestination")(function* (
  context: AutoQuotaCandidateContext,
  workClass: AutoRouteDecision["workClass"],
  options: DestinationOptions = {},
) {
  const { routingConstraints } = options;
  if (excludedVendorFamilies(routingConstraints).size > 0) {
    const dissimilar = yield* chooseRoute(context, workClass, {
      ...options,
      accepts: (provider, selection) =>
        !excludesQuotaVendor(routingConstraints, provider.driver, selection.model) &&
        (!options.accepts || options.accepts(provider, selection)),
    });
    if (workClass === "scheduled" || dissimilar.kind === "selected") return dissimilar;
  }
  return yield* chooseRoute(context, workClass, options);
});

function fundingIssue(auth: ServerProvider["auth"], source: AutoRouteExclusion["fundingSource"]) {
  if (
    source === "snapshot" &&
    auth.type === "chatgpt" &&
    auth.subscriptionSharing &&
    !auth.workspaceId
  )
    return "missing_chatgpt_workspace" as const;
  if (
    source === "workspace" &&
    (auth.type === "oauthToken" || auth.profileId?.startsWith("oauth-token:"))
  )
    return "claude_setup_token" as const;
  return undefined;
}

function routeExclusions(
  context: AutoQuotaCandidateContext,
  seat: ProviderWorkflowParticipant | undefined,
  required: ModelSelection["options"],
  eligibleAccounts: readonly AutoQuotaEntitlement[] | undefined,
): AutoRouteExclusion[] {
  const routes = Map.groupBy(
    eligibleAccounts?.flatMap((account) => account.routes) ?? [],
    (route) => route.selection.instanceId,
  );
  const drops = new Map(context.dropped?.map((entry) => [entry.instanceId, entry]));
  const exclusions: AutoRouteExclusion[] = [];
  for (const provider of context.providers) {
    const drop = drops.get(provider.instanceId);
    if (drop) {
      exclusions.push(drop);
      continue;
    }
    const admitted = routes.get(provider.instanceId);
    if (admitted?.some((route) => route.recovery.kind === "ready")) continue;
    const limited = admitted?.[0];
    const targeted = seat?.targets?.find(
      (target) =>
        !target.environmentId &&
        (!target.driverKind || target.driverKind === provider.driver) &&
        (!target.providerInstanceId || target.providerInstanceId === provider.instanceId),
    );
    const profile = resolveQuotaAwareAutoProfiles(provider, () => true, required)[0];
    const model = limited?.selection.model ?? targeted?.model ?? profile?.model ?? null;
    const { source } = autoFundingEvidence(provider, model, context);
    let reason: AutoRouteExclusion["reason"] = "not_eligible";
    if (limited) {
      reason = "usage_limited";
    } else if (
      eligibleAccounts !== undefined &&
      context.executableInstanceIds.has(provider.instanceId) &&
      (!seat?.targets || targeted) &&
      model !== null
    ) {
      const admission = automaticAccountEligibility(provider, { ...context, model });
      if (admission.kind === "funding_unverified" || admission.kind === "metered")
        reason = admission.kind;
    }
    const issue = reason === "funding_unverified" ? fundingIssue(provider.auth, source) : undefined;
    exclusions.push({
      instanceId: provider.instanceId,
      model: autoDiagnosticModel(provider, model),
      reason,
      fundingSource: source,
      ...(issue ? { fundingIssue: issue } : {}),
    });
  }
  return exclusions;
}

const chooseRoute = Effect.fn("AutoQuota.chooseRoute")(function* (
  context: AutoQuotaCandidateContext,
  workClass: AutoRouteDecision["workClass"],
  options: DestinationOptions,
) {
  const demand = yield* acceptedDemand(context.projectId, options);
  if (!demand || "refusal" in demand)
    return {
      kind: "unavailable" as const,
      recovery: { kind: "unknown" as const, selection: null },
      limited: undefined,
      exclusions: routeExclusions(context, undefined, options.requiredOptions, undefined),
      workflowRefusal: demand?.refusal,
    };
  const { plans, plan, claim } = demand;
  const role =
    options.role ??
    options.linkedSeat?.participant.role ??
    demand.seat?.role ??
    (workClass === "delegated" ? "general" : undefined);
  const defaults = context.settings.delegatedTaskModelSelections;
  const applyRolePin = (member: ProviderWorkflowParticipant): ProviderWorkflowParticipant => {
    const pin = defaults[member.role ?? "general"];
    if (!pin || pin.quotaAwareAuto || member.targets) return member;
    return {
      ...member,
      targets: [{ providerInstanceId: pin.instanceId, model: pin.model, options: pin.options }],
    };
  };
  const futurePlans = plans.map((p) => ({
    ...p,
    rounds: mapNonEmpty(p.rounds, (round) => ({
      ...round,
      participants: mapNonEmpty(round.participants, applyRolePin),
    })),
  }));
  const effectivePlan =
    claim && futurePlans.find((p) => p.declarationTaskId === claim.declarationTaskId);
  const declaredSeat =
    (claim && effectivePlan
      ? workflowParticipant(effectivePlan.rounds, claim.participant)
      : undefined) ?? (demand.seat ? applyRolePin(demand.seat) : undefined);
  // The sending environment binds a linked seat; it alone knows the workflow's other tasks.
  const seat = options.linkedSeat
    ? applyRolePin(options.linkedSeat.participant)
    : declaredSeat && plan && demand.waivable
      ? bindWorkflowParticipant(declaredSeat, plan.assignments, demand.waivable)
      : declaredSeat;
  const futureSeats = futurePlans
    .flatMap((p) => p.rounds.flatMap((r) => r.participants.filter((s) => !p.assignments.has(s.id))))
    .slice(0, 128);
  const { capabilityTier, minTier } = options.routingConstraints ?? {};
  const tierOf = (selection: ModelSelection) => {
    const model = context.providers
      .find((p) => p.instanceId === selection.instanceId)
      ?.models.find((m) => m.slug === selection.model);
    return model ? quotaAwareAutoModelTier(model) : null;
  };
  const preferredTier = (candidate: AutoQuotaCandidate) =>
    tierOf(candidate.route.selection) === capabilityTier;
  const currentSelections = selectionsForSeat(
    context,
    seat,
    options.requiredOptions,
    capabilityTier !== undefined || minTier !== undefined,
  ).filter((selection) => {
    const provider = context.providers.find((p) => p.instanceId === selection.instanceId)!;
    if (options.accepts && !options.accepts(provider, selection)) return false;
    if (minTier === undefined) return true;
    const tier = tierOf(selection);
    return (
      tier !== null &&
      AutoCapabilityTier.literals.indexOf(tier) >= AutoCapabilityTier.literals.indexOf(minTier)
    );
  });
  const future: readonly ProviderWorkflowParticipant[] = futureSeats.length
    ? futureSeats
    : [{ id: "prospective" }];
  const futureChoices = future.flatMap((member) =>
    (member.targets ?? [undefined]).map((target) => ({
      role: member.role ?? "general",
      profiles: selectionsForSeat(context, target ? { ...member, targets: [target] } : member),
    })),
  );
  const selections = [...currentSelections];
  for (const { profiles } of futureChoices)
    for (const s of profiles)
      if (!selections.some((p) => modelSelectionsEqual(p, s))) selections.push(s);
  const accounts = autoQuotaCapacities({ ...context, selections });
  const now = context.nowMs;
  const since = now - usageHistoryForRoutingMs;
  const epochStartMs = Math.floor(now / hourMs) * hourMs;
  yield* captureQuotaSamples(accounts, now);
  const rows = yield* readQuotaRuns(
    [...context.executableInstanceIds],
    DateTime.formatIso(DateTime.makeUnsafe(since)),
  );
  const history = yield* readQuotaSamples(accounts, since);
  const samples = Map.groupBy(
    history.map((row) => ({
      definitionKey: row.meter,
      atMs: row.observed_ms,
      resetAtMs: row.reset_ms,
      usedPercent: row.percent_used,
    })),
    (row) => row.definitionKey,
  );
  const runs = rows.map((row) => ({
    ...row,
    modelSelection: Option.getOrNull(decodeSelection(row.selection)),
  }));
  const current = new Map(context.providers.map((provider) => [provider.instanceId, provider]));
  const byRun = [...new Map(runs.map((run) => [run.run_id, run])).values()];
  const decisions = byRun
    .filter((run) => run.auto_decided !== null)
    .map((run) => ({
      ...run,
      at: Date.parse(run.auto_decided!),
    }));
  const observedStarts = decisions.filter((run) => run.at >= now - 24 * hourMs);
  const arrivals = observedStarts.length >= 3 ? observedStarts.length / 24 : null;
  const nativeStarts = yield* readQuotaRotationStarts(
    [...context.executableInstanceIds],
    DateTime.formatIso(DateTime.makeUnsafe(since)),
    DateTime.formatIso(DateTime.makeUnsafe(now)),
  );
  const providerRotation = new Map<string, number>();
  const entitlementRotation = new Map<string, number>();
  const instanceRotation = new Map<ModelSelection["instanceId"], number>();
  const latest = <K>(rotation: Map<K, number>, key: K, at: number) =>
    rotation.set(key, Math.max(rotation.get(key) ?? -Infinity, at));
  // A decision commits inside the admission permit, before its native turn starts, so the next
  // request in a burst already rotates past it.
  const rotationEvents = [
    ...decisions.flatMap((run) => (run.driver === null ? [] : [{ ...run, driver: run.driver }])),
    ...nativeStarts.map((start) => ({ ...start, at: Date.parse(start.started) })),
  ];
  for (const event of rotationEvents) {
    if (current.get(event.account)?.driver !== event.driver || !Number.isFinite(event.at)) continue;
    latest(providerRotation, event.driver, event.at);
    latest(instanceRotation, event.account, event.at);
    const entitlement = accounts.find(
      (account) =>
        account.driver === event.driver &&
        (event.owner === null || event.owner === account.key) &&
        account.routes.some((route) => route.selection.instanceId === event.account),
    );
    if (entitlement?.key != null) latest(entitlementRotation, entitlement.key, event.at);
  }
  const facts = (account: AutoQuotaEntitlement, route: AutoQuotaRoute, seriesClass: string) => {
    const sameAccount = accounts.find((a) => a.driver === account.driver && a.key === account.key)!;
    const aliases = new Set(sameAccount.routes.map((member) => member.selection.instanceId));
    const matching = runs.filter((run) =>
      run.owner !== null ? run.owner === account.key : aliases.has(run.account),
    );
    const entitlementStarts = decisions.filter(
      (run) => run.driver === account.driver && run.owner === account.key,
    );
    const pools = new Map<string, AutoQuotaPoolFacts>();
    const provider = current.get(route.selection.instanceId)!;
    for (const window of route.windows) {
      const definition = window.definitionKey;
      if (definition === null) continue;
      const readings = samples.get(definition) ?? [];
      const declaredWindow = provider.usageLimits?.windows.find((w) => w.id === window.id);
      const applies = (selection: ModelSelection | null, owner: ServerProvider | undefined) =>
        !selection ||
        !owner ||
        !declaredWindow ||
        usageWindowAppliesToModel(owner, declaredWindow, selection.model);
      const relevant = matching.filter((run) =>
        applies(run.modelSelection, current.get(run.account)),
      );
      const charges = relevant.flatMap((run) => {
        if (!run.native_start || !run.native_id) return [];
        return [
          {
            id: run.native_id,
            series:
              run.modelSelection && run.owner === account.key
                ? autoQuotaSeriesKey(
                    definition,
                    run.modelSelection,
                    workSeries(run.work_class, run.delegated_role),
                  )
                : null,
            flexible: run.auto_decided !== null,
            startedAtMs: Date.parse(run.native_start),
            endedAtMs: run.native_end === null ? null : Date.parse(run.native_end),
          },
        ];
      });
      const series = autoQuotaSeriesKey(definition, route.selection, seriesClass);
      const intervals = autoQuotaChargeIntervals({
        definitionKey: definition,
        series,
        samples: readings,
        turns: charges,
        coveredSinceMs: since,
        nowMs: now,
      });
      const calibration = estimateAutoQuotaConsumption(series, intervals, since, now);
      const refill = observedAutoQuotaRefill(series, intervals, since, now);
      const measuredAt = Date.parse(window.observedAt ?? "");
      const outstanding = new Set(
        relevant.flatMap((run) => {
          if (run.native_id !== null) {
            return run.native_end === null ||
              Date.parse(run.native_end) + (calibration?.chargeDelayMs ?? 0) > measuredAt
              ? [run.native_id]
              : [];
          }
          return run.completed === null ? [run.run_id] : [];
        }),
      );
      pools.set(definition, {
        calibration,
        outstandingTurns: outstanding.size,
        protectedTurns: 0,
        refill: refill === null ? null : { kind: "add", percent: refill },
      });
    }
    return {
      pools,
      knownChargePath: account.key !== null && !route.onCredits,
      needsSignIn: (context.mcpSignInsNeeded.get(route.selection.instanceId)?.length ?? 0) > 0,
      acceptedContributionsLost: 0,
      prospectiveContributionsLost: 0,
      flexibleStartsInEpoch: entitlementStarts.filter((run) => run.at >= epochStartMs).length,
      lastProviderStart: providerRotation.get(account.driver) ?? null,
      lastEntitlementStart:
        account.key === null ? null : (entitlementRotation.get(account.key) ?? null),
      lastInstanceStart: instanceRotation.get(route.selection.instanceId) ?? null,
    };
  };
  const prepare = (selections: readonly ModelSelection[], seriesClass: string) => {
    const allowed = accounts.map((a) => ({
      ...a,
      routes: a.routes.filter((r) => selections.some((s) => modelSelectionsEqual(s, r.selection))),
    }));
    return prepareAutoQuotaCandidates(allowed, seriesClass, (a, r) => facts(a, r, seriesClass));
  };
  const linked = options.linkedSeat;
  const assigned = linked ? new Map(linked.assignments) : plan?.assignments;
  const rank = (a: AutoQuotaEntitlement, r: AutoQuotaRoute) =>
    (linked && (a.key === null || linked.excludedDrivers.includes(a.driver))) ||
    (demand.allowedDriver && !demand.allowedDriver(a.driver))
      ? null
      : seat && assigned
        ? workflowTargetRank(seat, a.driver, r.selection, assigned)
        : 0;
  const admitted = prepare(currentSelections, workSeries(workClass, role)).flatMap((c) => {
    const score = rank(c.entitlement, c.route);
    return score === null ? [] : [{ c, score }];
  });
  const best = Math.min(...admitted.map((a) => a.score));
  const ranked = admitted.filter((a) => a.score === best).map((a) => a.c);
  const eligibleFuture: WorkflowChargeRoute[] = [];
  for (const [futureRole, choices] of Map.groupBy(futureChoices, (choice) => choice.role)) {
    const profiles = choices.flatMap((choice) => choice.profiles);
    const priced = prepare(profiles, workSeries("delegated", futureRole));
    const preferred = new Set(
      choices.flatMap((choice) =>
        preferredInstanceRoutes(priced, choice.profiles, sameFuturePools),
      ),
    );
    for (const c of preferred) eligibleFuture.push(chargeRoute(context.projectId, c, futureRole));
  }
  const protectedRoutes = protectQuotaCandidates(
    context.projectId,
    ranked,
    eligibleFuture,
    futurePlans,
    claim,
  );
  const candidates = preferredInstanceRoutes(
    protectedRoutes,
    currentSelections,
    (a, b) =>
      sameProtectedChoice(a, b) &&
      (capabilityTier === undefined || preferredTier(a) === preferredTier(b)),
  );
  const result = chooseAutoQuotaRoute(
    candidates,
    {
      nowMs: now,
      epochStartMs,
      expiryHorizonMs: 24 * hourMs,
      flexibleArrivalsPerHour: arrivals,
    },
    context.providers.find((p) => p.instanceId === options.reviewOfInstanceId)?.driver,
    capabilityTier === undefined ? undefined : preferredTier,
  );
  const eligibleAccounts = accounts.map((a) => ({
    ...a,
    routes: a.routes.filter(
      (r) =>
        currentSelections.some((s) => modelSelectionsEqual(s, r.selection)) && rank(a, r) !== null,
    ),
  }));
  const exclusions = routeExclusions(context, seat, options.requiredOptions, eligibleAccounts);
  if (!result) {
    const recovery = earliestAutoQuotaRecovery(eligibleAccounts);
    const limitedEntries =
      recovery.kind === "ready"
        ? []
        : eligibleAccounts.flatMap((a) =>
            a.routes
              .filter((r) => r.recovery.kind !== "ready")
              .map((r) => ({ driver: a.driver, instanceId: r.selection.instanceId })),
          );
    const limitedAccounts = [...new Set(limitedEntries.map((entry) => entry.instanceId))];
    const limitedDriver = limitedEntries[0]?.driver ?? null;
    return {
      kind: "unavailable" as const,
      recovery,
      exclusions,
      workflowRefusal:
        claim && seat && eligibleAccounts.every((account) => account.routes.length === 0)
          ? workflowRefusal(
              "no_route",
              `Auto found no eligible route for workflow participant "${seat.id}", which permits: ${workflowTargetsText(seat, assigned ?? new Map())}.${dependentsText(seat.id, demand.dependent ?? [], options.retryWorkflowAssignment?.expectedDriver)}`,
            )
          : undefined,
      ...(limitedDriver !== null && limitedAccounts.length > 0
        ? { limited: { driver: limitedDriver, accounts: limitedAccounts } }
        : {}),
    };
  }
  const { winner, alternative, effectiveResetAtMs, alternativeResetAtMs } = result;
  const observed = winner.route.windows
    .flatMap((window) =>
      window.observedAt && usageObservationAge(window.observedAt, now) !== null
        ? [window.observedAt]
        : [],
    )
    .sort();
  const binding = winner.budgets
    ?.map((budget, i) => ({ budget, window: winner.route.windows[i]! }))
    .sort(
      (a, b) =>
        Number(b.budget.resetAtMs === effectiveResetAtMs && effectiveResetAtMs !== null) -
          Number(a.budget.resetAtMs === effectiveResetAtMs && effectiveResetAtMs !== null) ||
        a.budget.remaining - a.budget.reserved - (b.budget.remaining - b.budget.reserved),
    )[0];
  const winnerProvider = current.get(winner.route.selection.instanceId);
  const model = winnerProvider?.models.find((m) => m.slug === winner.route.selection.model);
  const effortOption = model?.capabilities?.optionDescriptors?.find(isReasoningEffortOption);
  const selectedEffort = winner.route.selection.options?.find(
    (o) => o.id === effortOption?.id,
  )?.value;
  const effort = effortOption?.options.find((o) => o.id === selectedEffort)?.label;
  const poolMinutes = binding?.window.windowDurationMins;
  const scope = binding?.window.scope;
  const poolScope =
    scope === "account" || scope === "model"
      ? scope
      : typeof scope === "object" && scope.models.length === 1
        ? "model"
        : scope !== undefined && scope !== "unknown" && scope !== "spending-cap"
          ? "shared"
          : undefined;
  const decision: AutoRouteDecision = {
    version: 1,
    selection: winner.route.selection,
    driver: winner.entitlement.driver,
    entitlement: winner.entitlement.key,
    accountBinding: autoQuotaAccountBinding(winnerProvider!, context.settings),
    decidedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    workClass,
    onCredits: winner.route.onCredits,
    ...(effort && effort.length <= 64 ? { effort } : {}),
    ...(poolScope ? { poolScope } : {}),
    ...(poolMinutes !== undefined && Number.isSafeInteger(poolMinutes) && poolMinutes > 0
      ? { poolMinutes }
      : {}),
    ...(role ? { role } : {}),
    ...(binding?.window.definitionKey
      ? { pool: binding.window.definitionKey, protectedTurns: binding.budget.reserved }
      : {}),
    ...(result.comparisonUnavailable ? { comparisonUnavailable: true } : {}),
    reason: result.reason,
    alternative: alternative?.entitlement.driver ?? null,
    ...(alternativeResetAtMs === null
      ? {}
      : { alternativeResetsAt: DateTime.formatIso(DateTime.makeUnsafe(alternativeResetAtMs)) }),
    resetsAt:
      effectiveResetAtMs === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(effectiveResetAtMs)),
    observedAt: binding?.window.observedAt ?? observed[0] ?? null,
    inventory: winner.route.inventory,
  };
  return {
    kind: "selected" as const,
    decision,
    exclusions,
    fundingEvidence:
      winnerProvider &&
      autoFundingEvidence(winnerProvider, decision.selection.model, context).funding === "included"
        ? ("known" as const)
        : ("unknown" as const),
    comparisonFailure: result.comparisonFailure,
    rotation: rotatedAutoQuotaRoute(candidates).route.selection,
  };
});
