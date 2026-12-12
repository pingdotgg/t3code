import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  applyUsageLimitsUpdate,
  fullReadAt,
  resolveUsageLimitsAfterProbe,
  usageAccountKey,
  usageWindowCapacity,
} from "@t3tools/provider-core/server/usageLimits";
import * as Schema from "effect/Schema";
import {
  refusalScopeCoversModel,
  remainingUsagePercent,
  shouldUseClaudeApiCredits,
  usageWindowAppliesToModel,
  usageWindowScope,
} from "@t3tools/shared/usageLimits";
import { automaticAccountEligibility, type AccountRoutingContext } from "./AccountRouting.ts";

export type AutoQuotaRecovery =
  | { readonly kind: "ready" }
  | { readonly kind: "unknown" }
  | { readonly kind: "measured" | "estimated"; readonly atMs: number; readonly waitMs: number };

export interface AutoQuotaRoute {
  readonly selection: ModelSelection;
  readonly onCredits: boolean;
  readonly recovery: AutoQuotaRecovery;
  readonly inventory: "measured" | "partial" | "unknown";
  readonly windows: ReadonlyArray<
    ReturnType<typeof usageWindowCapacity> & {
      readonly scope: ReturnType<typeof usageWindowScope>;
      /** The provider observation, before discounting room for age. */
      readonly usedPercent?: number;
      readonly definitionKey: string | null;
      readonly windowDurationMins?: number | undefined;
    }
  >;
}

export interface AutoQuotaEntitlement {
  readonly driver: ServerProvider["driver"];
  /** Null groups unidentified routes without treating each as a separately measured allowance. */
  readonly key: string | null;
  readonly routes: ReadonlyArray<AutoQuotaRoute>;
}

const emailOf = (p: ServerProvider) => p.auth.email?.trim().toLowerCase();
const accountOf = (p: ServerProvider) => p.usageLimits?.accountKey;
const fingerprintOf = (p: ServerProvider) => p.usageLimits?.credentialFingerprint;
const workspaceOf = (p: ServerProvider) => p.auth.workspaceId;

const loginGeneration = Schema.decodeUnknownOption(
  Schema.Struct({ loginGeneration: Schema.Struct({ id: Schema.String, binding: Schema.String }) }),
);

export function autoQuotaAccountBinding(
  provider: ServerProvider,
  settings: AccountRoutingContext["settings"],
): string | null {
  const config = settings.providerInstances[provider.instanceId]?.config;
  const generation = loginGeneration(config);
  const fields = [
    provider.auth.profileId,
    workspaceOf(provider),
    emailOf(provider),
    accountOf(provider),
    fingerprintOf(provider),
    ...(generation._tag === "Some"
      ? [generation.value.loginGeneration.id, generation.value.loginGeneration.binding]
      : []),
  ];
  return fields.some(Boolean)
    ? usageAccountKey(JSON.stringify([provider.driver, provider.instanceId, ...fields]))!
    : null;
}

const entitlementFields = [
  [0, accountOf],
  [2, fingerprintOf],
  [1, emailOf],
] as const;

export function autoQuotaEntitlementKey(
  provider: ServerProvider,
  providers: readonly ServerProvider[],
): string | null {
  const peers = providers.filter(
    (peer) =>
      peer.driver === provider.driver &&
      entitlementFields.some(
        ([, field]) => field(provider) !== undefined && field(provider) === field(peer),
      ) &&
      [accountOf, workspaceOf].every(
        (field) => !field(provider) || !field(peer) || field(provider) === field(peer),
      ),
  );
  if (!workspaceOf(provider) && peers.some(workspaceOf)) return null;
  for (const [index, field] of entitlementFields) {
    if (field === emailOf && !workspaceOf(provider) && peers.length > 1) return null;
    const value = field(provider);
    if (value)
      return usageAccountKey(
        JSON.stringify([provider.driver, index, value, workspaceOf(provider) ?? null]),
      )!;
    // A shared email alone cannot identify another login's native account or credential.
    if (peers.some(field)) return null;
  }
  return null;
}

// A mirror's newer heartbeat cannot overwrite a newer observation of an individual meter.
function mergedEntitlementLimits(members: readonly ServerProvider[]) {
  const reports = members.flatMap((member) => (member.usageLimits ? [member.usageLimits] : []));
  let merged: ServerProvider["usageLimits"];
  for (const probed of reports
    .filter((report) => fullReadAt(report) !== undefined)
    .toSorted(
      (a, b) =>
        Date.parse(fullReadAt(a)!) - Date.parse(fullReadAt(b)!) ||
        Number(a.usageAllowed === false) - Number(b.usageAllowed === false),
    )) {
    merged = resolveUsageLimitsAfterProbe({ published: merged, probed });
  }
  for (const report of reports) {
    if (fullReadAt(report) !== undefined || report.unavailable?.reason === "unsupported") continue;
    for (const window of report.windows) {
      if (!window.observedAt) continue;
      merged = applyUsageLimitsUpdate({
        previous: merged,
        update: {
          windows: [window],
          ...(report.streamOnly && !report.unavailable ? { available: true as const } : {}),
        },
        checkedAt: window.observedAt,
      });
    }
    if (report.creditsObservedAt) {
      merged = applyUsageLimitsUpdate({
        previous: merged,
        update: { windows: [], credits: report.credits ?? null },
        checkedAt: report.creditsObservedAt,
      });
    }
  }
  return merged;
}

function hasCompleteInventory(provider: ServerProvider, model: string, nowMs: number): boolean {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable) return false;
  const read = fullReadAt(limits);
  if (read) {
    // A sparse tick cannot renew the original inventory after its windows have aged out.
    return limits.windows.every(
      (window) =>
        !usageWindowAppliesToModel(provider, window, model) ||
        remainingUsagePercent(limits, window, read, nowMs) !== null,
    );
  }
  const expected = provider.expectedRateWindows;
  return (
    !!expected?.length &&
    expected.every((id) =>
      limits.windows.some(
        (window) =>
          window.id === id &&
          usageWindowScope(provider.driver, window) === "account" &&
          usageWindowAppliesToModel(provider, window, null),
      ),
    )
  );
}

function recoveryOf(
  admission: Extract<ReturnType<typeof automaticAccountEligibility>, { readonly model: string }>,
  nowMs: number,
): AutoQuotaRecovery {
  if (admission.kind === "eligible") return { kind: "ready" };
  if (admission.limitedUntilMs === null) return { kind: "unknown" };
  return {
    kind: admission.limitedUntilEstimated ? "estimated" : "measured",
    atMs: admission.limitedUntilMs,
    waitMs: Math.max(0, admission.limitedUntilMs - nowMs),
  };
}

/** Concrete routes from this destination only. Multiple executable aliases still share one entitlement. */
export function autoQuotaCapacities(
  input: AccountRoutingContext & {
    readonly projectId: ProjectId;
    readonly executableInstanceIds: ReadonlySet<ProviderInstanceId>;
    readonly selections: ReadonlyArray<ModelSelection>;
  },
): AutoQuotaEntitlement[] {
  const executable = input.providers.filter((p) => input.executableInstanceIds.has(p.instanceId));
  const groups = new Map<string, { key: string | null; members: ServerProvider[] }>();
  for (const provider of executable) {
    const key = autoQuotaEntitlementKey(provider, executable);
    const groupKey = JSON.stringify([provider.driver, key]);
    const group = groups.get(groupKey) ?? { key, members: [] };
    group.members.push(provider);
    groups.set(groupKey, group);
  }
  const selectionsByInstance = Map.groupBy(input.selections, (selection) => selection.instanceId);
  const result: AutoQuotaEntitlement[] = [];
  for (const { key, members } of groups.values()) {
    const evidenceFor = (provider: ServerProvider, model: string) => {
      const compatible = members.filter((peer) => {
        if (peer.usageLimits?.plan !== provider.usageLimits?.plan) return false;
        const admission = automaticAccountEligibility(peer, { ...input, model });
        return admission.kind === "eligible" || admission.kind === "usage_limited";
      });
      return {
        limits: compatible.length > 1 ? mergedEntitlementLimits(compatible) : undefined,
        refusals: compatible.flatMap((p) => input.recordedLimits.get(p.instanceId) ?? []),
      };
    };
    const evidenceByModelAndPlan = new Map<string, ReturnType<typeof evidenceFor>>();
    const routes: AutoQuotaRoute[] = [];
    for (const provider of members) {
      for (const selection of selectionsByInstance.get(provider.instanceId) ?? []) {
        const cacheKey = JSON.stringify([selection.model, provider.usageLimits?.plan ?? null]);
        let evidence = evidenceByModelAndPlan.get(cacheKey);
        if (!evidence && key !== null && members.length > 1) {
          evidence = evidenceFor(provider, selection.model);
          evidenceByModelAndPlan.set(cacheKey, evidence);
        }
        const observed = evidence?.limits
          ? { ...provider, usageLimits: evidence.limits }
          : provider;
        const context = evidence?.refusals.length
          ? { ...input, recordedLimits: new Map([[provider.instanceId, evidence.refusals]]) }
          : input;
        const admission = automaticAccountEligibility(observed, {
          ...context,
          model: selection.model,
        });
        if (admission.kind !== "eligible" && admission.kind !== "usage_limited") continue;
        const planRefused = (context.recordedLimits.get(observed.instanceId) ?? []).some(
          (refusal) =>
            refusal.apiCredit !== true &&
            (refusal.modelScope === undefined ||
              refusalScopeCoversModel(observed, refusal.modelScope, admission.model)),
        );
        const usingIncludedApiCredits =
          observed.payPerUse !== undefined &&
          shouldUseClaudeApiCredits(observed, input.nowMs, admission.model, planRefused);
        const limits = observed.usageLimits;
        let windows: AutoQuotaRoute["windows"];
        let inventory: AutoQuotaRoute["inventory"];
        if (usingIncludedApiCredits && observed.payPerUse !== undefined) {
          const credit = observed.payPerUse;
          const remainingPercent =
            credit.estimatedRemainingUsd !== null && credit.grantUsd > 0
              ? Math.max(0, Math.min(100, (credit.estimatedRemainingUsd / credit.grantUsd) * 100))
              : null;
          const cycleEndMs = Date.parse(credit.cycleEnd);
          const cycleStartMs = Date.parse(credit.cycleStart);
          const windowDurationMins =
            Number.isFinite(cycleEndMs) &&
            Number.isFinite(cycleStartMs) &&
            cycleEndMs > cycleStartMs
              ? Math.round((cycleEndMs - cycleStartMs) / 60_000)
              : undefined;
          const definitionKey =
            key === null
              ? null
              : usageAccountKey(
                  JSON.stringify([provider.driver, key, "api_credit", credit.cycleEnd]),
                )!;
          windows = [
            {
              id: "api_credit",
              evidence: remainingPercent !== null ? "measured" : "unknown",
              remainingPercent,
              timeToResetMs: Number.isFinite(cycleEndMs)
                ? Math.max(0, cycleEndMs - input.nowMs)
                : null,
              resetsAt: credit.cycleEnd,
              observedAt: credit.checkedAt,
              ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
              scope: "account",
              definitionKey,
            },
          ];
          inventory = remainingPercent !== null ? "measured" : "unknown";
        } else {
          windows =
            !limits || limits.unavailable?.reason === "unsupported"
              ? []
              : limits.windows
                  .filter((window) => usageWindowAppliesToModel(observed, window, admission.model))
                  .map((window) => {
                    const scope = usageWindowScope(provider.driver, window);
                    const membership = typeof scope === "object" ? [...scope.models].sort() : scope;
                    const definitionKey =
                      key === null
                        ? null
                        : usageAccountKey(
                            JSON.stringify([
                              provider.driver,
                              key,
                              limits.plan ?? null,
                              window.id,
                              window.kind,
                              membership,
                              window.model ?? null,
                              window.windowDurationMins ?? null,
                            ]),
                          )!;
                    return {
                      ...usageWindowCapacity(limits, window, input.nowMs),
                      usedPercent: window.usedPercent,
                      ...(window.windowDurationMins === undefined
                        ? {}
                        : { windowDurationMins: window.windowDurationMins }),
                      scope,
                      definitionKey,
                    };
                  });
          const fresh = windows.filter((window) => window.evidence === "measured").length;
          inventory = !fresh
            ? "unknown"
            : fresh === windows.length &&
                hasCompleteInventory(observed, admission.model, input.nowMs)
              ? "measured"
              : "partial";
        }
        routes.push({
          selection: { ...selection, model: admission.model },
          onCredits: admission.onCredits,
          recovery: recoveryOf(admission, input.nowMs),
          inventory,
          windows,
        });
      }
    }
    if (routes.length) result.push({ driver: members[0]!.driver, key, routes });
  }
  return result;
}

/** Returns both the opportunity and the concrete account/model the destination can use. */
export function earliestAutoQuotaRecovery(
  accounts: readonly AutoQuotaEntitlement[],
): AutoQuotaRecovery & {
  readonly selection: ModelSelection | null;
} {
  let earliest:
    | (Extract<AutoQuotaRecovery, { atMs: number }> & { selection: ModelSelection })
    | undefined;
  for (const account of accounts) {
    for (const { recovery, selection } of account.routes) {
      if (recovery.kind === "ready") return { ...recovery, selection };
      if (recovery.kind === "unknown") continue;
      if (
        !earliest ||
        recovery.atMs < earliest.atMs ||
        (recovery.atMs === earliest.atMs && recovery.kind === "measured")
      )
        earliest = { ...recovery, selection };
    }
  }
  return earliest ?? { kind: "unknown", selection: null };
}
