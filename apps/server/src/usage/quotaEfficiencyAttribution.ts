import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  HttpQuotaAccount,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import {
  UsageReadError,
  type QuotaModelWindowEfficiency,
  type QuotaTokenEfficiency,
  type QuotaTokenEfficiencyComparison,
  type ThreadSpend,
  type ThreadSpendInput,
  type UsageProviderKind,
  type UsageQuotaCycle,
  type UsageQuotaHistory,
  type UsageQuotaHistoryInput,
  type UsageQuotaHistoryScope,
  type UsageQuotaModelEfficiency,
  type UsageQuotaSnapshotPoint,
  type UsageQuotaSourceKind,
  type UsageQuotaWindowEfficiency,
} from "@t3tools/contracts/usage";
import * as Cause from "effect/Cause";
import { limitsNotice, providersWithLimits } from "@t3tools/shared/usageLimits";
import { usageProviderForDriver } from "@t3tools/shared/usageFormat";
import {
  compareQuotaTokenEfficiency,
  computeModelQuotaTokenEfficiency,
  computeQuotaTokenEfficiency,
  doesQuotaWindowMatchModel,
  QUOTA_MIN_PERCENT_USED,
  resolveQuotaWindowBounds,
  resolveSubscriptionMonthlyPriceUsd,
  subscriptionWindowKind,
  type QuotaSnapshotIntervalSample,
  type QuotaTokenRecordInput,
  type QuotaWindowScope,
  type ResolvedQuotaWindowBounds,
} from "@t3tools/shared/usageQuotaEfficiency";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { estimateThreadSpend, type SpendMeter, type SpendSession } from "./threadSpend.ts";

import type * as ServerSettingsService from "../serverSettings.ts";

import {
  hasEnabledAllowedManagedCodex,
  providerScopeTargetKey,
  usageLimitSourceScopeTargetKey,
} from "./usageCachePurge.ts";
import {
  identitiesConflict,
  normalizeIdentityFields,
  serializeIdentityFields,
  type IdentityFields,
  type UsageQuotaHistoryService,
} from "./UsageQuotaHistoryService.ts";
import type {
  UsageAttributedRecord,
  UsageAttributedSource,
  UsageTokenAttributionInput,
} from "./UsageService.ts";

export interface QuotaEfficiencyAttributionDeps {
  readonly usageQuotaHistory: Pick<UsageQuotaHistoryService["Service"], "getHistory">;
  readonly usage: {
    readonly queryTokenAttribution: (input: UsageTokenAttributionInput) => Effect.Effect<
      {
        readonly records: ReadonlyArray<UsageAttributedRecord>;
        readonly sources: ReadonlyArray<UsageAttributedSource>;
        readonly dirsByInstanceId: ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;
      },
      UsageReadError
    >;
  };
  readonly providerRegistry: {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  };
  readonly usageLimitSources: {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
  };
  readonly serverSettings: {
    readonly getSettings: ServerSettingsService.ServerSettingsService["Service"]["getSettings"];
  };
}

interface ScopeOwnerContext {
  readonly scopeTargetKey: string;
  readonly driver: ProviderDriverKind;
  readonly usageProvider: UsageProviderKind | null;
  readonly attributedInstanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly liveIdentity: IdentityFields | null;
  readonly ownerAmbiguous: boolean;
  readonly tokenRecordsMissing: boolean;
  /** Plan string the usage-limit source account reported, or null when unknown. */
  readonly plan: string | null;
}

interface LiveWindowTarget {
  readonly sourceKind: UsageQuotaSourceKind;
  readonly scopeTargetKey: string;
  readonly driver: ProviderDriverKind;
  readonly checkedAtMs: number;
  readonly window: ServerProviderUsageWindow | (typeof HttpQuotaAccount.Type)["windows"][number];
  readonly identity: IdentityFields | null;
}

const PROVIDER_SCOPE_PREFIX = "provider:";
const LIMIT_SOURCE_SCOPE_PREFIX = "usageLimitSource:";

const decodeIdentityFingerprint = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      email: Schema.NullOr(Schema.String),
      workspaceId: Schema.NullOr(Schema.String),
      credentialFingerprint: Schema.NullOr(Schema.String),
    }),
  ),
);

function parseIdentityFingerprint(raw: string | null | undefined): IdentityFields | null {
  if (!raw) return null;
  const decoded = decodeIdentityFingerprint(raw);
  if (Option.isNone(decoded)) return null;
  const parsed = normalizeIdentityFields({
    email: decoded.value.email ?? undefined,
    workspaceId: decoded.value.workspaceId ?? undefined,
    credentialFingerprint: decoded.value.credentialFingerprint ?? undefined,
  });
  return hasAnyIdentity(parsed) ? parsed : null;
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeIso(value: string | null | undefined): string | null {
  const ms = parseIsoMs(value);
  return ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function hasAnyIdentity(identity: IdentityFields | null): identity is IdentityFields {
  return (
    identity !== null &&
    (identity.email !== null ||
      identity.workspaceId !== null ||
      identity.credentialFingerprint !== null)
  );
}

function sameVerifiedIdentity(a: IdentityFields | null, b: IdentityFields | null): boolean {
  if (!hasAnyIdentity(a) || !hasAnyIdentity(b)) return false;
  if (identitiesConflict(serializeIdentityFields(a), b)) return false;
  return (
    (a.email !== null && a.email === b.email) ||
    (a.workspaceId !== null && a.workspaceId === b.workspaceId) ||
    (a.credentialFingerprint !== null && a.credentialFingerprint === b.credentialFingerprint)
  );
}

function isInstanceAllowedAndEnabled(
  instanceId: ProviderInstanceId,
  settings: ServerSettings,
): boolean {
  const configured = settings.providerInstances[instanceId];
  return (
    configured !== undefined &&
    configured.usageAccess === "allowed" &&
    resolveProviderInstanceEnabled(configured)
  );
}

function isManagedCodexInstance(instanceId: ProviderInstanceId, settings: ServerSettings): boolean {
  const instance = settings.providerInstances[instanceId];
  return (
    instance !== undefined &&
    instance.driver === "codex" &&
    instance.usageAccess === "allowed" &&
    resolveProviderInstanceEnabled(instance) &&
    typeof instance.config === "object" &&
    instance.config !== null &&
    "setupMode" in instance.config &&
    instance.config.setupMode === "managed"
  );
}

function parseLimitSourceScopeKey(
  scopeTargetKey: string,
  limitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
  settings: ServerSettings,
): { readonly sourceId: string; readonly accountId: string } | null {
  if (!scopeTargetKey.startsWith(LIMIT_SOURCE_SCOPE_PREFIX)) return null;
  const rest = scopeTargetKey.slice(LIMIT_SOURCE_SCOPE_PREFIX.length);
  for (const source of limitSources) {
    const prefix = `${source.id}:`;
    if (rest.startsWith(prefix)) {
      return { sourceId: source.id, accountId: rest.slice(prefix.length) };
    }
  }
  for (const sourceId of Object.keys(settings.usageLimitSources)) {
    const prefix = `${sourceId}:`;
    if (rest.startsWith(prefix)) {
      return { sourceId, accountId: rest.slice(prefix.length) };
    }
  }
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  return { sourceId: rest.slice(0, sep), accountId: rest.slice(sep + 1) };
}

function providerIdentity(provider: ServerProvider | undefined): IdentityFields | null {
  if (provider === undefined) return null;
  const identity = normalizeIdentityFields({
    email: provider.auth.email,
    workspaceId: provider.auth.workspaceId,
    credentialFingerprint: provider.usageLimits?.credentialFingerprint,
  });
  return hasAnyIdentity(identity) ? identity : null;
}

function sourceAccountIdentity(account: UsageLimitSourceAccount): IdentityFields | null {
  const identity = normalizeIdentityFields({
    email: account.email,
    workspaceId: account.workspaceId,
    credentialFingerprint: account.usageLimits.credentialFingerprint,
  });
  return hasAnyIdentity(identity) ? identity : null;
}

function resolveTargetOwner(input: {
  readonly scopeTargetKey: string;
  readonly driver: ProviderDriverKind;
  readonly providersById: ReadonlyMap<ProviderInstanceId, ServerProvider>;
  readonly limitSources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly settings: ServerSettings;
  readonly liveIdentityOverride?: IdentityFields | null | undefined;
}): ScopeOwnerContext {
  const { scopeTargetKey, driver, providersById, limitSources, settings, liveIdentityOverride } =
    input;
  // OMP's account key proves neither native workspace membership nor model ownership.
  const usageProvider = scopeTargetKey.startsWith("omp:") ? null : usageProviderForDriver(driver);

  if (scopeTargetKey.startsWith(PROVIDER_SCOPE_PREFIX)) {
    const instanceId = ProviderInstanceId.make(scopeTargetKey.slice(PROVIDER_SCOPE_PREFIX.length));
    const liveProvider = providersById.get(instanceId);
    const liveIdentity = liveIdentityOverride ?? providerIdentity(liveProvider);
    if (usageProvider === null || !isInstanceAllowedAndEnabled(instanceId, settings)) {
      return {
        scopeTargetKey,
        driver,
        usageProvider,
        attributedInstanceIds: [],
        liveIdentity,
        ownerAmbiguous: false,
        tokenRecordsMissing: true,
        plan: null,
      };
    }
    return {
      scopeTargetKey,
      driver,
      usageProvider,
      attributedInstanceIds: [instanceId],
      liveIdentity,
      ownerAmbiguous: false,
      tokenRecordsMissing: false,
      plan: liveProvider?.auth.label ?? null,
    };
  }

  const parsedLimit = parseLimitSourceScopeKey(scopeTargetKey, limitSources, settings);
  const source = limitSources.find((candidate) => candidate.id === parsedLimit?.sourceId);
  const accountPlan =
    source?.accounts.find((acct) => acct.id === parsedLimit?.accountId)?.plan ??
    source?.quotaAccounts?.find((acct) => acct.id === parsedLimit?.accountId)?.plan ??
    null;
  if (parsedLimit === null || usageProvider === null) {
    return {
      scopeTargetKey,
      driver,
      usageProvider,
      attributedInstanceIds: [],
      liveIdentity: liveIdentityOverride ?? null,
      ownerAmbiguous: false,
      tokenRecordsMissing: true,
      plan: accountPlan,
    };
  }

  if (source?.kind === "codexCli") {
    if (!hasEnabledAllowedManagedCodex(settings)) {
      return {
        scopeTargetKey,
        driver,
        usageProvider,
        attributedInstanceIds: [],
        liveIdentity: liveIdentityOverride ?? null,
        ownerAmbiguous: false,
        tokenRecordsMissing: true,
        plan: accountPlan,
      };
    }
    const managedIds = Object.keys(settings.providerInstances)
      .map((id) => ProviderInstanceId.make(id))
      .filter((id) => isManagedCodexInstance(id, settings));
    const matchedLive = managedIds
      .map((id) => providersById.get(id))
      .filter((p): p is ServerProvider => p !== undefined);
    const matchedIdentity = liveIdentityOverride ?? providerIdentity(matchedLive[0]);
    const hasConflictingManaged = matchedLive.some((candidate) => {
      const idFields = providerIdentity(candidate);
      return (
        matchedIdentity !== null &&
        idFields !== null &&
        identitiesConflict(serializeIdentityFields(matchedIdentity), idFields)
      );
    });
    return {
      scopeTargetKey,
      driver,
      usageProvider,
      attributedInstanceIds: managedIds,
      liveIdentity: matchedIdentity,
      ownerAmbiguous: hasConflictingManaged,
      tokenRecordsMissing: managedIds.length === 0,
      plan: accountPlan,
    };
  }

  if (source === undefined || source.kind === "http") {
    return {
      scopeTargetKey,
      driver,
      usageProvider,
      attributedInstanceIds: [],
      liveIdentity: liveIdentityOverride ?? null,
      ownerAmbiguous: false,
      tokenRecordsMissing: true,
      plan: accountPlan,
    };
  }

  // CLIProxy / hub accounts: only attributable when uniquely wired to allowed instance(s)
  // without pooling multiple same-driver hub accounts onto the same local transcripts.
  const sourceAccount = source.accounts.find((acct) => acct.id === parsedLimit.accountId);
  const accountIdentity =
    liveIdentityOverride ?? (sourceAccount ? sourceAccountIdentity(sourceAccount) : null);
  const sameDriverAccounts = source.accounts.filter((acct) => acct.driver === driver);
  const matchingAllowedIds: ProviderInstanceId[] = [];
  for (const id of Object.keys(settings.providerInstances).map((raw) =>
    ProviderInstanceId.make(raw),
  )) {
    if (!isInstanceAllowedAndEnabled(id, settings)) continue;
    const configured = settings.providerInstances[id];
    if (configured?.driver !== driver) continue;
    const liveProvider = providersById.get(id);
    const viaHubEndpoint =
      source.origin !== undefined && liveProvider?.auth.endpoint === source.origin;
    const sameIdentity = sameVerifiedIdentity(accountIdentity, providerIdentity(liveProvider));
    if (viaHubEndpoint || sameIdentity) {
      matchingAllowedIds.push(id);
    }
  }
  const hasMultiplePooledAccounts = sameDriverAccounts.length > 1;
  return {
    scopeTargetKey,
    driver,
    usageProvider,
    attributedInstanceIds: matchingAllowedIds,
    liveIdentity: accountIdentity,
    ownerAmbiguous: hasMultiplePooledAccounts && matchingAllowedIds.length > 0,
    tokenRecordsMissing: matchingAllowedIds.length === 0,
    plan: accountPlan,
  };
}

function collectLiveWindowTargets(
  providers: ReadonlyArray<ServerProvider>,
  limitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
  settings: ServerSettings,
  filter: {
    readonly scopeTargetKey?: string | undefined;
    readonly driver?: ProviderDriverKind | undefined;
  },
): ReadonlyArray<LiveWindowTarget> {
  const byKey = new Map<string, LiveWindowTarget>();
  const upsert = (candidate: LiveWindowTarget) => {
    if (filter.scopeTargetKey !== undefined && candidate.scopeTargetKey !== filter.scopeTargetKey) {
      return;
    }
    if (filter.driver !== undefined && candidate.driver !== filter.driver) {
      return;
    }
    const dedupeKey = `${candidate.scopeTargetKey}\0${candidate.window.id}`;
    const existing = byKey.get(dedupeKey);
    if (existing !== undefined && existing.checkedAtMs >= candidate.checkedAtMs) {
      return;
    }
    byKey.set(dedupeKey, candidate);
  };

  for (const provider of providersWithLimits(providers)) {
    const limits = provider.usageLimits;
    if (limits === undefined || limitsNotice(limits) !== null) continue;
    const checkedAtMs = parseIsoMs(limits.checkedAt) ?? 0;
    const scopeTargetKey = providerScopeTargetKey(provider.instanceId);
    const identity = providerIdentity(provider);
    for (const window of limits.windows) {
      upsert({
        sourceKind: "provider",
        scopeTargetKey,
        driver: provider.driver,
        checkedAtMs,
        window,
        identity,
      });
    }
  }

  for (const source of limitSources) {
    const sourceCheckedAtMs = parseIsoMs(source.checkedAt) ?? 0;
    if (source.kind === "codexCli" && !hasEnabledAllowedManagedCodex(settings)) {
      continue;
    }
    if (source.kind !== "codexCli" && !Object.hasOwn(settings.usageLimitSources, source.id)) {
      continue;
    }
    for (const account of source.accounts) {
      if (limitsNotice(account.usageLimits) !== null) continue;
      const checkedAtMs = parseIsoMs(account.usageLimits.checkedAt) ?? sourceCheckedAtMs;
      const scopeTargetKey = `${usageLimitSourceScopeTargetKey(source.id)}:${account.id}`;
      const identity = sourceAccountIdentity(account);
      for (const window of account.usageLimits.windows) {
        upsert({
          sourceKind: "usageLimitSource",
          scopeTargetKey,
          driver: account.driver,
          checkedAtMs,
          window,
          identity,
        });
      }
    }
    for (const quotaAccount of source.quotaAccounts ?? []) {
      const driver =
        source.kind === "codexCli"
          ? ProviderDriverKind.make("codex")
          : quotaAccount.providerInstanceId !== undefined &&
              settings.providerInstances[quotaAccount.providerInstanceId] !== undefined
            ? settings.providerInstances[quotaAccount.providerInstanceId]!.driver
            : ProviderDriverKind.make("codex");
      const sourceKind: UsageQuotaSourceKind =
        quotaAccount.providerInstanceId !== undefined ? "provider" : "usageLimitSource";
      const scopeTargetKey =
        quotaAccount.providerInstanceId !== undefined
          ? providerScopeTargetKey(quotaAccount.providerInstanceId)
          : `${usageLimitSourceScopeTargetKey(source.id)}:${quotaAccount.id}`;
      for (const window of quotaAccount.windows) {
        upsert({
          sourceKind,
          scopeTargetKey,
          driver,
          checkedAtMs: sourceCheckedAtMs,
          window,
          identity: null,
        });
      }
    }
  }

  return [...byKey.values()];
}

function hasSharedDirConflict(input: {
  readonly attributedIds: ReadonlyArray<ProviderInstanceId>;
  readonly dirsByInstanceId: ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;
  readonly identityByInstanceId: ReadonlyMap<ProviderInstanceId, IdentityFields | null>;
}): boolean {
  if (input.attributedIds.length === 0) return false;
  const ownedSet = new Set<ProviderInstanceId>(input.attributedIds);
  const ownedDirs = new Set<string>();
  for (const id of input.attributedIds) {
    for (const dir of input.dirsByInstanceId.get(id) ?? []) {
      ownedDirs.add(dir);
    }
  }
  if (ownedDirs.size === 0) return false;

  for (const [otherId, otherDirs] of input.dirsByInstanceId) {
    if (ownedSet.has(otherId)) continue;
    if (!otherDirs.some((dir) => ownedDirs.has(dir))) continue;
    const otherIdentity = input.identityByInstanceId.get(otherId) ?? null;
    for (const ownedId of input.attributedIds) {
      const ownedIdentity = input.identityByInstanceId.get(ownedId) ?? null;
      if (!sameVerifiedIdentity(ownedIdentity, otherIdentity)) {
        return true;
      }
    }
  }
  return false;
}

function hasOverlappingOtherEpoch(input: {
  readonly scopeTargetKey: string;
  readonly targetEpochId: string | null;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly nowMs: number;
  readonly allCycles: ReadonlyArray<UsageQuotaCycle>;
  readonly dirsByInstanceId: ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>;
  readonly ownerByScopeKey: ReadonlyMap<string, ScopeOwnerContext>;
}): boolean {
  const owner = input.ownerByScopeKey.get(input.scopeTargetKey);
  const ownedDirs = new Set<string>();
  for (const id of owner?.attributedInstanceIds ?? []) {
    for (const dir of input.dirsByInstanceId.get(id) ?? []) {
      ownedDirs.add(dir);
    }
  }

  for (const cycle of input.allCycles) {
    if (
      cycle.scopeTargetKey === input.scopeTargetKey &&
      (input.targetEpochId === null || cycle.accountScopeKey === input.targetEpochId)
    )
      continue;
    const startMs = parseIsoMs(cycle.startedAt);
    const endMs = parseIsoMs(cycle.closedAt ?? cycle.lastObservedAt) ?? input.nowMs;
    if (startMs === null || endMs <= input.windowStartMs || startMs >= input.windowEndMs) {
      continue;
    }
    if (cycle.scopeTargetKey === input.scopeTargetKey) return true;
    if (ownedDirs.size === 0) continue;
    const otherOwner = input.ownerByScopeKey.get(cycle.scopeTargetKey);
    const sharesDir = (otherOwner?.attributedInstanceIds ?? []).some((id) =>
      (input.dirsByInstanceId.get(id) ?? []).some((dir) => ownedDirs.has(dir)),
    );
    if (!sharesDir) continue;
    if (input.targetEpochId === null || cycle.accountScopeKey !== input.targetEpochId) {
      return true;
    }
  }
  return false;
}

function driverForUsageProvider(provider: UsageProviderKind): ProviderDriverKind {
  switch (provider) {
    case "claude":
      return ProviderDriverKind.make("claudeAgent");
    case "codex":
      return ProviderDriverKind.make("codex");
    case "cursor":
      return ProviderDriverKind.make("cursor");
    case "opencode":
      return ProviderDriverKind.make("opencode");
    case "antigravity":
      return ProviderDriverKind.make("antigravity");
    case "muse":
      return ProviderDriverKind.make("muse");
    case "pi":
      return ProviderDriverKind.make("pi");
    case "grok":
      return ProviderDriverKind.make("grok");
    case "githubCopilot":
      return ProviderDriverKind.make("githubCopilot");
  }
}

function seriesKey(parts: {
  readonly scopeTargetKey: string;
  readonly accountScopeKey: string;
  readonly driver: ProviderDriverKind;
  readonly windowId: string;
}): string {
  return `${parts.scopeTargetKey}\0${parts.accountScopeKey}\0${parts.driver}\0${parts.windowId}`;
}

function compareCycleOrder(a: UsageQuotaCycle, b: UsageQuotaCycle): number {
  const startDiff = (parseIsoMs(a.startedAt) ?? 0) - (parseIsoMs(b.startedAt) ?? 0);
  if (startDiff !== 0) return startDiff;
  const closedDiff =
    (parseIsoMs(a.closedAt ?? a.lastObservedAt) ?? 0) -
    (parseIsoMs(b.closedAt ?? b.lastObservedAt) ?? 0);
  if (closedDiff !== 0) return closedDiff;
  return a.id - b.id;
}

function sourcesMissingForRange(
  attributedIds: ReadonlyArray<ProviderInstanceId>,
  sources: ReadonlyArray<UsageAttributedSource>,
  rangeStartMs: number,
  rangeEndMs: number,
  intervals?: readonly { readonly start: number; readonly end: number }[],
): boolean {
  if (attributedIds.length === 0) return true;
  const ownedSet = new Set<ProviderInstanceId>(attributedIds);
  const matching = sources.filter((source) => source.instanceIds.some((id) => ownedSet.has(id)));
  if (matching.length === 0) return true;
  for (const source of matching) {
    if (source.status === "failed") return true;
    if (source.refreshing && source.scannedFiles === 0) return true;
    if (source.status === "partial") {
      if (source.scannedFiles === 0 || source.malformedRecords.length === 0) return true;
      if (
        source.malformedRecords.some(
          (ts) =>
            ts >= rangeStartMs &&
            ts < rangeEndMs &&
            (!intervals || intervals.some(({ start, end }) => ts >= start && ts < end)),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function modelEfficiencyReasonPriority(entry: QuotaModelWindowEfficiency): number {
  if (entry.tokenEfficiency.kind === "estimate") return 0;
  switch (entry.tokenEfficiency.reason) {
    case "mixed_usage":
      return 1;
    case "tokens_missing":
      return 2;
    case "account_mismatch":
      return 3;
    case "not_enough_history":
      return 4;
    case "no_quota_pool":
      return 5;
  }
}

function compareModelWindowEfficiency(
  a: QuotaModelWindowEfficiency,
  b: QuotaModelWindowEfficiency,
): number {
  const aDur =
    a.windowDurationMins !== null && a.windowDurationMins > 0 ? a.windowDurationMins : Infinity;
  const bDur =
    b.windowDurationMins !== null && b.windowDurationMins > 0 ? b.windowDurationMins : Infinity;
  if (aDur !== bDur) return aDur - bDur;

  const aRank = modelEfficiencyReasonPriority(a);
  const bRank = modelEfficiencyReasonPriority(b);
  if (aRank !== bRank) return aRank - bRank;

  const kindOrder: Record<ServerProviderUsageWindow["kind"], number> = {
    session: 0,
    weekly: 1,
    monthly: 2,
    other: 3,
  };
  const kindDiff = kindOrder[a.windowKind] - kindOrder[b.windowKind];
  if (kindDiff !== 0) return kindDiff;

  return (
    a.scopeTargetKey.localeCompare(b.scopeTargetKey) ||
    a.windowId.localeCompare(b.windowId) ||
    (a.accountScopeKey ?? "").localeCompare(b.accountScopeKey ?? "")
  );
}

function lowerBound(records: readonly QuotaTokenRecordInput[], time: number) {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (records[mid]!.timestampMs < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export const readThreadSpend = Effect.fn("quotaEfficiencyAttribution.readThreadSpend")(function* (
  input: ThreadSpendInput,
  deps: QuotaEfficiencyAttributionDeps & { readonly sql: SqlClient.SqlClient },
): Effect.fn.Return<ThreadSpend, UsageReadError> {
  const nowMs = yield* Clock.currentTimeMillis;
  // A child thread can outlive the delegation. Only include its work during this assignment.
  const sessions = yield* deps.sql<SpendSession>`
    SELECT p.provider_instance_id AS instanceId,
           json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS nativeId,
           t.created_at AS startedAt, NULL AS completedAt
      FROM orchestration_v2_projection_threads t
      JOIN orchestration_v2_projection_provider_threads p ON p.thread_id = t.thread_id
     WHERE t.thread_id = ${input.threadId}
    UNION ALL
    SELECT coalesce(p.provider_instance_id, s.provider_instance_id),
           CASE WHEN s.started_at IS NOT NULL THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId') END,
           coalesce(s.started_at, s.updated_at), s.completed_at
      FROM orchestration_v2_projection_subagents s
      LEFT JOIN orchestration_v2_projection_provider_threads p ON p.thread_id = s.child_thread_id
     WHERE s.thread_id = ${input.threadId}
  `.pipe(
    Effect.mapError(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Thread usage could not be read.",
          cause,
        }),
    ),
  );
  const empty = () => estimateThreadSpend(nowMs, input.timeZone, sessions, [], []);
  if (!sessions.some((s) => s.nativeId)) return empty();
  const [providers, limitSources, settings] = yield* Effect.all([
    deps.providerRegistry.getProviders,
    deps.usageLimitSources.current,
    deps.serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Server settings could not be read.",
            cause,
          }),
      ),
    ),
  ]);
  const providersById = new Map(providers.map((p) => [p.instanceId, p]));
  const candidates = collectLiveWindowTargets(providers, limitSources, settings, {}).flatMap(
    (target) => {
      const { window } = target;
      if (
        ("modelIds" in window && window.modelIds?.length) ||
        ("providerIds" in window && window.providerIds?.length)
      )
        return [];
      const kind = subscriptionWindowKind(window.kind, window.windowDurationMins);
      if (!kind) return [];
      const owner = resolveTargetOwner({
        scopeTargetKey: target.scopeTargetKey,
        driver: target.driver,
        providersById,
        limitSources,
        settings,
        liveIdentityOverride: target.identity,
      });
      if (
        !owner.usageProvider ||
        owner.ownerAmbiguous ||
        owner.tokenRecordsMissing ||
        !sessions.some((s) => s.nativeId && owner.attributedInstanceIds.includes(s.instanceId))
      )
        return [];
      return [{ target, kind, owner, provider: owner.usageProvider }];
    },
  );
  if (!candidates.length) return empty();
  const started = sessions.reduce((min, s) => Math.min(min, Date.parse(s.startedAt)), nowMs);
  const history = yield* deps.usageQuotaHistory.getHistory({
    sinceTime: DateTime.formatIso(DateTime.makeUnsafe(started - 31 * 86_400_000)),
    includeSnapshots: true,
  });
  const meters: SpendMeter[] = [];
  let scanStart = started;
  // A monthly and weekly cap on the same subscription are not two bills.
  candidates.sort(
    (a, b) =>
      Number(b.kind === "monthly") - Number(a.kind === "monthly") ||
      b.target.checkedAtMs - a.target.checkedAtMs,
  );
  for (const { target, kind, owner, provider } of candidates) {
    const instanceIds = owner.attributedInstanceIds;
    if (meters.some((m) => m.instanceIds.some((id) => instanceIds.includes(id)))) continue;
    const scope = history.scopes.find(
      (s) => s.scopeTargetKey === target.scopeTargetKey && s.driver === target.driver,
    );
    if (
      !scope ||
      (owner.liveIdentity && identitiesConflict(scope.identityFingerprint, owner.liveIdentity))
    )
      continue;
    const series = history.snapshots.filter(
      (s) =>
        s.scopeTargetKey === scope.scopeTargetKey &&
        s.accountScopeKey === scope.epochId &&
        s.driver === scope.driver &&
        s.windowId === target.window.id &&
        subscriptionWindowKind(s.windowKind, s.windowDurationMins ?? 0) === kind,
    );
    if (series.length < 2) continue;
    let first = Math.max(
      0,
      series.findLastIndex((s) => Date.parse(s.observedAt) < started),
    );
    while (
      first > 0 &&
      series[first - 1]!.cycleId === series[first]!.cycleId &&
      series[first - 1]!.usedPercent === series[first]!.usedPercent
    )
      first--;
    scanStart = Math.min(scanStart, Date.parse(series[first]!.observedAt));
    meters.push({
      provider,
      instanceIds,
      window: kind,
      snapshots: series.slice(first),
      partial: false,
      monthlyUsd:
        resolveSubscriptionMonthlyPriceUsd({ provider, plan: owner.plan })?.monthlyUsd ?? null,
    });
  }
  if (!meters.length) return empty();
  const attribution = yield* deps.usage.queryTokenAttribution({
    minWindowStartMs: scanStart,
    maxWindowEndMs: nowMs + 1,
    providers: [...new Set(meters.map((m) => m.provider))],
    maxStaleMs: 30_000,
    awaitRefresh: true,
    instanceOwnedOnly: true,
  });
  const identityByInstanceId = new Map(providers.map((p) => [p.instanceId, providerIdentity(p)]));
  const eligible = meters.flatMap((meter) => {
    if (
      hasSharedDirConflict({
        attributedIds: meter.instanceIds,
        dirsByInstanceId: attribution.dirsByInstanceId,
        identityByInstanceId,
      })
    )
      return [];
    const partial = sourcesMissingForRange(
      meter.instanceIds,
      attribution.sources,
      scanStart,
      nowMs + 1,
    );
    return [{ ...meter, partial }];
  });
  return estimateThreadSpend(nowMs, input.timeZone, sessions, eligible, attribution.records);
});

export const readUsageQuotaHistoryWithEfficiency = Effect.fn(
  "quotaEfficiencyAttribution.readUsageQuotaHistoryWithEfficiency",
)(function* (
  input: UsageQuotaHistoryInput | undefined,
  deps: QuotaEfficiencyAttributionDeps,
): Effect.fn.Return<UsageQuotaHistory, UsageReadError> {
  const wantsEfficiency = input?.includeTokenEfficiency === true;
  const wantsModels =
    input?.includeModelEfficiencies === true && !input.scopeTargetKey?.startsWith("omp:");
  const hideModelSnapshots = wantsModels && input?.includeSnapshots === false;
  const { comparisonIntervals, openCycleResetAnchors, ...history } =
    yield* deps.usageQuotaHistory.getHistory(
      hideModelSnapshots ? { ...input, includeSnapshots: true } : input,
    );
  if (!wantsEfficiency && !wantsModels) {
    return history;
  }

  const nowMs = yield* Clock.currentTimeMillis;
  const needUnfilteredHistory = input?.sinceTime !== undefined || input?.untilTime !== undefined;
  const [providers, limitSources, settings, unfilteredHistory] = yield* Effect.all(
    [
      deps.providerRegistry.getProviders,
      deps.usageLimitSources.current,
      deps.serverSettings.getSettings.pipe(
        Effect.catchCause(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Server settings could not be read.",
              cause: Cause.squash(cause),
            }),
        ),
      ),
      needUnfilteredHistory
        ? deps.usageQuotaHistory.getHistory({
            ...(input?.scopeTargetKey === undefined
              ? {}
              : { scopeTargetKey: input.scopeTargetKey }),
            ...(input?.driver === undefined ? {} : { driver: input.driver }),
            includeSnapshots: false,
          })
        : Effect.succeed<UsageQuotaHistory | null>(null),
    ],
    { concurrency: "unbounded" },
  );

  const allCycles = unfilteredHistory?.cycles ?? history.cycles;
  const allScopes = unfilteredHistory?.scopes ?? history.scopes;
  const rawSnapshots: ReadonlyArray<UsageQuotaSnapshotPoint> = wantsModels ? history.snapshots : [];

  const scopeMap = new Map<string, UsageQuotaHistoryScope>(
    allScopes.map((scope) => [scope.scopeTargetKey, scope] as const),
  );
  const providersById = new Map<ProviderInstanceId, ServerProvider>(
    providers.map((provider) => [provider.instanceId, provider] as const),
  );

  const liveTargets = collectLiveWindowTargets(providers, limitSources, settings, {
    scopeTargetKey: input?.scopeTargetKey,
    driver: input?.driver,
  });

  const ownerByScopeKey = new Map<string, ScopeOwnerContext>();
  const ensureOwner = (
    scopeTargetKey: string,
    driver: ProviderDriverKind,
    liveIdentityOverride?: IdentityFields | null | undefined,
  ): ScopeOwnerContext => {
    const existing = ownerByScopeKey.get(scopeTargetKey);
    if (existing !== undefined) return existing;
    const owner = resolveTargetOwner({
      scopeTargetKey,
      driver,
      providersById,
      limitSources,
      settings,
      liveIdentityOverride,
    });
    ownerByScopeKey.set(scopeTargetKey, owner);
    return owner;
  };

  for (const target of liveTargets) {
    ensureOwner(target.scopeTargetKey, target.driver, target.identity);
  }
  for (const cycle of allCycles) {
    ensureOwner(cycle.scopeTargetKey, cycle.driver);
  }
  for (const snap of rawSnapshots) {
    ensureOwner(snap.scopeTargetKey, snap.driver);
  }

  // Group strictly closed cycles per (scopeTargetKey, accountScopeKey, driver, windowId)
  // in ascending chronological order for immediate-predecessor efficiency comparisons.
  const closedCyclesBySeries = new Map<string, UsageQuotaCycle[]>();
  for (const cycle of allCycles) {
    if (cycle.closedAt === null) continue;
    const key = seriesKey(cycle);
    const list = closedCyclesBySeries.get(key);
    if (list === undefined) {
      closedCyclesBySeries.set(key, [cycle]);
    } else {
      list.push(cycle);
    }
  }
  for (const list of closedCyclesBySeries.values()) {
    list.sort(compareCycleOrder);
  }

  const findPreviousClosedCycle = (params: {
    readonly scopeTargetKey: string;
    readonly accountScopeKey: string | null;
    readonly driver: ProviderDriverKind;
    readonly windowId: string;
    readonly currentCycleId?: number | undefined;
  }): UsageQuotaCycle | null => {
    if (params.accountScopeKey === null) return null;
    const series = closedCyclesBySeries.get(
      seriesKey({
        scopeTargetKey: params.scopeTargetKey,
        accountScopeKey: params.accountScopeKey,
        driver: params.driver,
        windowId: params.windowId,
      }),
    );
    if (series === undefined || series.length === 0) return null;
    if (params.currentCycleId === undefined) {
      return series[series.length - 1] ?? null;
    }
    const idx = series.findIndex((candidate) => candidate.id === params.currentCycleId);
    if (idx === -1) {
      // Open cycle (not present in closed-only series): its predecessor is the last closed cycle.
      return series[series.length - 1] ?? null;
    }
    return idx > 0 ? (series[idx - 1] ?? null) : null;
  };

  const liveBounds = liveTargets.map((target) => ({
    target,
    bounds: resolveQuotaWindowBounds({
      mode: "current",
      resetsAt: target.window.resetsAt ?? null,
      windowDurationMins: target.window.windowDurationMins ?? null,
      nowMs,
    }),
  }));

  // Evaluate open cycles with live window ("current") bounds so open complete cycles reuse the
  // live window card estimate ("So far") instead of triggering false "incomplete_history" errors.
  const AT_RESET_TOLERANCE_MS = 15 * 60_000;
  // A closed partial cycle that began cleanly at the window start and closed at its real reset
  // time (only missing a poll during an idle/sleep tail) is recoverable when zero T3 tokens were
  // emitted between lastObservedAt and resetsAt.
  const isIdleTailRecoverableCycle = (cycle: UsageQuotaCycle): boolean => {
    if (
      cycle.closedAt === null ||
      cycle.completeness === "complete" ||
      cycle.resetsAt === null ||
      cycle.windowDurationMins === null ||
      cycle.windowDurationMins <= 0
    ) {
      return false;
    }
    const resetMs = parseIsoMs(cycle.resetsAt);
    const closedMs = parseIsoMs(cycle.closedAt);
    const startedMs = parseIsoMs(cycle.startedAt);
    const lastObservedMs = parseIsoMs(cycle.lastObservedAt);
    if (
      resetMs === null ||
      closedMs === null ||
      startedMs === null ||
      lastObservedMs === null ||
      closedMs !== resetMs ||
      lastObservedMs >= resetMs
    ) {
      return false;
    }
    const windowStartMs = resetMs - cycle.windowDurationMins * 60_000;
    return startedMs <= windowStartMs + AT_RESET_TOLERANCE_MS;
  };

  const cycleEvalEntry = (cycle: UsageQuotaCycle) => ({
    cycle,
    idleTailRecoverable: isIdleTailRecoverableCycle(cycle),
    boundsInput:
      cycle.closedAt === null
        ? ({
            mode: "current",
            resetsAt: cycle.resetsAt,
            windowDurationMins: cycle.windowDurationMins,
            nowMs,
          } as const)
        : isIdleTailRecoverableCycle(cycle)
          ? ({
              mode: "cycle",
              resetsAt: cycle.resetsAt,
              windowDurationMins: cycle.windowDurationMins,
              closedAt: cycle.closedAt,
              completeness: "complete",
            } as const)
          : ({
              mode: "cycle",
              resetsAt: cycle.resetsAt,
              windowDurationMins: cycle.windowDurationMins,
              closedAt: cycle.closedAt,
              completeness: cycle.completeness,
            } as const),
  });

  const evaluatedCycleById = new Map<
    number,
    {
      readonly cycle: UsageQuotaCycle;
      readonly idleTailRecoverable: boolean;
      readonly boundsInput: Parameters<typeof computeQuotaTokenEfficiency>[0]["bounds"];
      readonly bounds: ResolvedQuotaWindowBounds;
    }
  >();

  const registerEvaluatedCycle = (cycle: UsageQuotaCycle) => {
    if (evaluatedCycleById.has(cycle.id)) return;
    const entry = cycleEvalEntry(cycle);
    evaluatedCycleById.set(cycle.id, {
      ...entry,
      bounds: resolveQuotaWindowBounds(entry.boundsInput),
    });
  };

  if (wantsEfficiency) {
    for (const cycle of history.cycles) {
      registerEvaluatedCycle(cycle);
      const prev = findPreviousClosedCycle({
        scopeTargetKey: cycle.scopeTargetKey,
        accountScopeKey: cycle.accountScopeKey,
        driver: cycle.driver,
        windowId: cycle.windowId,
        currentCycleId: cycle.id,
      });
      if (prev !== null) {
        registerEvaluatedCycle(prev);
      }
    }
    for (const target of liveTargets) {
      const accountScopeKey = scopeMap.get(target.scopeTargetKey)?.epochId ?? null;
      const prev = findPreviousClosedCycle({
        scopeTargetKey: target.scopeTargetKey,
        accountScopeKey,
        driver: target.driver,
        windowId: target.window.id,
      });
      if (prev !== null) {
        registerEvaluatedCycle(prev);
      }
    }
  }

  let minWindowStartMs = Infinity;
  let maxWindowEndMs = -Infinity;
  const providersToScan = new Set<UsageProviderKind>();
  let needsAttributionScan = false;

  if (wantsEfficiency) {
    for (const [period, spans] of comparisonIntervals ?? []) {
      if (!period.usedPercent || !spans.length) continue;
      const owner = ownerByScopeKey.get(period.scopeTargetKey);
      if (!owner?.usageProvider || owner.driver !== period.driver || owner.tokenRecordsMissing) {
        continue;
      }
      providersToScan.add(owner.usageProvider);
      needsAttributionScan = true;
      minWindowStartMs = Math.min(minWindowStartMs, spans[0]!.start);
      maxWindowEndMs = Math.max(maxWindowEndMs, spans.at(-1)!.end);
    }
    for (const { target, bounds } of liveBounds) {
      if (!bounds.ok) continue;
      const owner = ownerByScopeKey.get(target.scopeTargetKey)!;
      if (owner.usageProvider === null || owner.tokenRecordsMissing) continue;
      providersToScan.add(owner.usageProvider);
      needsAttributionScan = true;
      if (target.window.usedPercent >= QUOTA_MIN_PERCENT_USED) {
        if (bounds.windowStartMs < minWindowStartMs) minWindowStartMs = bounds.windowStartMs;
        if (bounds.windowEndMs > maxWindowEndMs) maxWindowEndMs = bounds.windowEndMs;
      }
    }
    for (const { cycle, bounds } of evaluatedCycleById.values()) {
      if (!bounds.ok) continue;
      const owner = ownerByScopeKey.get(cycle.scopeTargetKey)!;
      if (owner.usageProvider === null || owner.tokenRecordsMissing) continue;
      providersToScan.add(owner.usageProvider);
      needsAttributionScan = true;
      if (cycle.lastUsedPercent >= QUOTA_MIN_PERCENT_USED) {
        if (bounds.windowStartMs < minWindowStartMs) minWindowStartMs = bounds.windowStartMs;
        if (bounds.windowEndMs > maxWindowEndMs) maxWindowEndMs = bounds.windowEndMs;
      }
    }
  }

  const explicitModelSinceMs = parseIsoMs(input?.sinceTime);
  const explicitModelUntilMs = parseIsoMs(input?.untilTime);
  let attributionProvidersArg: ReadonlyArray<UsageProviderKind> | undefined =
    providersToScan.size > 0 ? [...providersToScan] : undefined;

  if (wantsModels) {
    needsAttributionScan = true;
    const modelRangeStartMs = (() => {
      if (explicitModelSinceMs !== null) return explicitModelSinceMs;
      let earliest = parseIsoMs(unfilteredHistory?.trackingSince ?? history.trackingSince);
      for (const snap of rawSnapshots) {
        const ms = parseIsoMs(snap.observedAt);
        if (ms !== null && (earliest === null || ms < earliest)) earliest = ms;
      }
      for (const cycle of allCycles) {
        const ms = parseIsoMs(cycle.startedAt);
        if (ms !== null && (earliest === null || ms < earliest)) earliest = ms;
      }
      return earliest ?? Math.max(0, nowMs - 92 * 24 * 60 * 60 * 1000);
    })();
    const modelRangeEndMs = explicitModelUntilMs ?? nowMs;
    if (modelRangeStartMs < minWindowStartMs) minWindowStartMs = modelRangeStartMs;
    if (modelRangeEndMs > maxWindowEndMs) maxWindowEndMs = modelRangeEndMs;

    if (input?.driver !== undefined) {
      const driverProvider = usageProviderForDriver(input.driver);
      if (driverProvider !== null) {
        providersToScan.add(driverProvider);
        attributionProvidersArg = [...providersToScan];
      } else {
        attributionProvidersArg = undefined;
      }
    } else {
      attributionProvidersArg = undefined;
    }
  }

  const shouldRunAttribution = needsAttributionScan && (wantsModels || providersToScan.size > 0);
  const attribution = shouldRunAttribution
    ? yield* deps.usage.queryTokenAttribution({
        minWindowStartMs: Number.isFinite(minWindowStartMs)
          ? minWindowStartMs
          : Math.max(0, nowMs - 1),
        maxWindowEndMs: Number.isFinite(maxWindowEndMs) ? maxWindowEndMs : nowMs,
        maxStaleMs: 30_000,
        ...(attributionProvidersArg === undefined ? {} : { providers: attributionProvidersArg }),
      })
    : {
        records: [] as ReadonlyArray<UsageAttributedRecord>,
        sources: [] as ReadonlyArray<UsageAttributedSource>,
        dirsByInstanceId: new Map<ProviderInstanceId, ReadonlyArray<string>>(),
      };

  const identityByInstanceId = new Map<ProviderInstanceId, IdentityFields | null>();
  for (const [id, provider] of providersById) {
    identityByInstanceId.set(id, providerIdentity(provider));
  }
  for (const instanceId of attribution.dirsByInstanceId.keys()) {
    if (!identityByInstanceId.has(instanceId)) {
      const historyIdentity =
        scopeMap.get(providerScopeTargetKey(instanceId))?.identityFingerprint ?? null;
      identityByInstanceId.set(instanceId, parseIdentityFingerprint(historyIdentity));
    }
  }

  // One record can be shared by several managed instances. Index references, not
  // copies, and include it just once when a pooled owner covers several of them.
  const byInstance = new Map<ProviderInstanceId, UsageAttributedRecord[]>();
  for (const record of attribution.records) {
    if (!Number.isFinite(record.timestampMs)) continue;
    for (const id of record.instanceIds) {
      const list = byInstance.get(id);
      if (list) list.push(record);
      else byInstance.set(id, [record]);
    }
  }
  const recordsCache = new Map<string, ReadonlyArray<QuotaTokenRecordInput>>();
  const recordsForOwner = (owner: ScopeOwnerContext): ReadonlyArray<QuotaTokenRecordInput> => {
    const ids = owner.attributedInstanceIds;
    if (!ids.length) return [];
    const cacheKey = ids.join("\0");
    const cached = recordsCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const records =
      ids.length === 1
        ? (byInstance.get(ids[0]!) ?? [])
        : ids.flatMap((id) =>
            (byInstance.get(id) ?? []).filter(
              (record) => record.instanceIds.find((candidate) => ids.includes(candidate)) === id,
            ),
          );
    records.sort((a, b) => a.timestampMs - b.timestampMs);
    recordsCache.set(cacheKey, records);
    return records;
  };

  const evaluateWindow = (params: {
    readonly scopeTargetKey: string;
    readonly owner: ScopeOwnerContext;
    readonly boundsInput: Parameters<typeof computeQuotaTokenEfficiency>[0]["bounds"];
    readonly resolvedBounds: ResolvedQuotaWindowBounds;
    readonly windowId: string;
    readonly modelIds?: ReadonlyArray<string> | undefined;
    readonly providerIds?: ReadonlyArray<string> | undefined;
    readonly usedPercent: number;
    readonly epochId: string | null;
    readonly checkLiveIdentity: boolean;
    readonly intervals?: readonly { readonly start: number; readonly end: number }[];
  }): QuotaTokenEfficiency => {
    let effectiveBoundsInput = params.boundsInput;
    let effectiveBounds = params.resolvedBounds;
    if (
      params.boundsInput.mode === "current" &&
      effectiveBounds.ok &&
      openCycleResetAnchors !== undefined
    ) {
      const anchor = openCycleResetAnchors.get(`${params.scopeTargetKey}\0${params.windowId}`);
      if (
        anchor !== undefined &&
        anchor.startMs > effectiveBounds.windowStartMs &&
        anchor.startMs < effectiveBounds.windowEndMs
      ) {
        const theoreticalEpochConflict = hasOverlappingOtherEpoch({
          scopeTargetKey: params.scopeTargetKey,
          targetEpochId: params.epochId,
          windowStartMs: effectiveBounds.windowStartMs,
          windowEndMs: effectiveBounds.windowEndMs,
          nowMs,
          allCycles,
          dirsByInstanceId: attribution.dirsByInstanceId,
          ownerByScopeKey,
        });
        if (anchor.refilled || theoreticalEpochConflict) {
          const observedInput = {
            mode: "observed",
            start: anchor.startMs,
            end: effectiveBounds.windowEndMs,
          } as const;
          const observedBounds = resolveQuotaWindowBounds(observedInput);
          if (observedBounds.ok) {
            effectiveBoundsInput = observedInput;
            effectiveBounds = observedBounds;
          }
        }
      }
    }
    if (!effectiveBounds.ok) {
      if (
        params.boundsInput.mode === "current" &&
        !params.boundsInput.resetsAt &&
        Number.isFinite(params.usedPercent) &&
        params.usedPercent < QUOTA_MIN_PERCENT_USED
      ) {
        return { kind: "unavailable", reason: "below_min_percent" };
      }
      return { kind: "unavailable", reason: effectiveBounds.reason };
    }
    if (params.owner.usageProvider === null) {
      return { kind: "unavailable", reason: "tokens_missing" };
    }

    const historyScope = scopeMap.get(params.scopeTargetKey);
    const liveIdentityConflict =
      params.checkLiveIdentity &&
      params.owner.liveIdentity !== null &&
      historyScope?.identityFingerprint != null &&
      identitiesConflict(historyScope.identityFingerprint, params.owner.liveIdentity);

    const sharedDirConflict = hasSharedDirConflict({
      attributedIds: params.owner.attributedInstanceIds,
      dirsByInstanceId: attribution.dirsByInstanceId,
      identityByInstanceId,
    });

    const epochConflict = hasOverlappingOtherEpoch({
      scopeTargetKey: params.scopeTargetKey,
      targetEpochId: params.epochId,
      windowStartMs: effectiveBounds.windowStartMs,
      windowEndMs: effectiveBounds.windowEndMs,
      nowMs,
      allCycles,
      dirsByInstanceId: attribution.dirsByInstanceId,
      ownerByScopeKey,
    });

    const accountMismatch =
      params.owner.ownerAmbiguous || liveIdentityConflict || sharedDirConflict || epochConflict;

    const tokenRecordsMissing =
      params.owner.tokenRecordsMissing ||
      sourcesMissingForRange(
        params.owner.attributedInstanceIds,
        attribution.sources,
        effectiveBounds.windowStartMs,
        effectiveBounds.windowEndMs,
        params.intervals,
      );

    const records = accountMismatch || tokenRecordsMissing ? [] : recordsForOwner(params.owner);
    const range = (start: number, end: number) =>
      records.slice(lowerBound(records, start), lowerBound(records, end));
    const ranges = params.intervals;
    const matching =
      ranges && ranges.length > 1
        ? Array<QuotaTokenRecordInput>().concat(
            ...ranges.map(({ start, end }) => range(start, end)),
          )
        : range(effectiveBounds.windowStartMs, effectiveBounds.windowEndMs);
    return computeQuotaTokenEfficiency({
      scope: {
        driver: params.owner.driver,
        provider: params.owner.usageProvider,
        windowId: params.windowId,
        ...(params.modelIds === undefined ? {} : { modelIds: params.modelIds }),
        ...(params.providerIds === undefined ? {} : { providerIds: params.providerIds }),
      },
      bounds: effectiveBoundsInput,
      usedPercent: params.usedPercent,
      accountMismatch,
      tokenRecordsMissing,
      records: matching,
    });
  };

  let windowEfficiencies: UsageQuotaWindowEfficiency[] | undefined;
  const liveWindowEfficiencyByKey = new Map<string, UsageQuotaWindowEfficiency>();
  const cycleEfficiencyById = new Map<number, QuotaTokenEfficiency>();

  const comparisonUsage =
    wantsEfficiency && comparisonIntervals
      ? history.comparisonUsage?.map((period) => {
          const intervals = comparisonIntervals.get(period);
          if (!intervals?.length || period.usedPercent === null) return period;
          const owner = ownerByScopeKey.get(period.scopeTargetKey);
          if (
            !owner ||
            owner.driver !== period.driver ||
            scopeMap.get(period.scopeTargetKey)?.epochId !== period.accountScopeKey
          ) {
            return period;
          }
          const window = liveTargets.find(
            (target) =>
              target.scopeTargetKey === period.scopeTargetKey &&
              target.driver === period.driver &&
              target.window.id === period.windowId,
          )?.window;
          // Historical snapshots lack model and provider filters. Without the live
          // meter, a restricted pool could silently include every model.
          if (!window) return period;
          const boundsInput = {
            mode: "observed",
            start: intervals[0]!.start,
            end: intervals.at(-1)!.end,
          } as const;
          const tokenEfficiency = evaluateWindow({
            scopeTargetKey: period.scopeTargetKey,
            owner,
            boundsInput,
            resolvedBounds: resolveQuotaWindowBounds(boundsInput),
            windowId: period.windowId,
            modelIds: "modelIds" in window ? window.modelIds : undefined,
            providerIds: "providerIds" in window ? window.providerIds : undefined,
            usedPercent: period.usedPercent,
            epochId: period.accountScopeKey,
            checkLiveIdentity: true,
            intervals,
          });
          return { ...period, tokenEfficiency };
        })
      : history.comparisonUsage;

  const idleTailVerifiedComplete = new Set<number>();
  const evaluateRegisteredCycleEfficiency = (cycle: UsageQuotaCycle): QuotaTokenEfficiency => {
    const cached = cycleEfficiencyById.get(cycle.id);
    if (cached !== undefined) return cached;
    const evaluated = evaluatedCycleById.get(cycle.id)!;
    const owner = ownerByScopeKey.get(cycle.scopeTargetKey)!;
    const historyScope = scopeMap.get(cycle.scopeTargetKey);
    const isCurrentEpoch =
      historyScope !== undefined && historyScope.epochId === cycle.accountScopeKey;
    const liveMatch =
      cycle.closedAt === null
        ? liveWindowEfficiencyByKey.get(`${cycle.scopeTargetKey}\0${cycle.windowId}`)
        : undefined;
    if (evaluated.idleTailRecoverable && evaluated.bounds.ok && owner.usageProvider !== null) {
      const lastObservedMs = parseIsoMs(cycle.lastObservedAt);
      const resetMs = parseIsoMs(cycle.resetsAt);
      const ownerRecords = recordsForOwner(owner);
      const tailRecords =
        lastObservedMs !== null && resetMs !== null
          ? ownerRecords.slice(
              lowerBound(ownerRecords, lastObservedMs),
              lowerBound(ownerRecords, resetMs),
            )
          : [];
      const hadTailTokens = tailRecords.some(
        (record) =>
          record.tokens > 0 &&
          doesQuotaWindowMatchModel(
            {
              driver: owner.driver,
              provider: owner.usageProvider!,
              windowId: cycle.windowId,
            },
            record.provider,
            record.model,
            record.rateModel,
          ),
      );
      if (hadTailTokens) {
        const unrecovered: QuotaTokenEfficiency = {
          kind: "unavailable",
          reason: "incomplete_history",
        };
        cycleEfficiencyById.set(cycle.id, unrecovered);
        return unrecovered;
      }
      idleTailVerifiedComplete.add(cycle.id);
    }
    const tokenEfficiency =
      liveMatch !== undefined &&
      (liveMatch.accountScopeKey === null || liveMatch.accountScopeKey === cycle.accountScopeKey)
        ? liveMatch.tokenEfficiency
        : evaluateWindow({
            scopeTargetKey: cycle.scopeTargetKey,
            owner,
            boundsInput: evaluated.boundsInput,
            resolvedBounds: evaluated.bounds,
            windowId: cycle.windowId,
            usedPercent: cycle.lastUsedPercent,
            epochId: cycle.accountScopeKey,
            checkLiveIdentity: isCurrentEpoch,
          });
    cycleEfficiencyById.set(cycle.id, tokenEfficiency);
    return tokenEfficiency;
  };

  if (wantsEfficiency) {
    windowEfficiencies = liveBounds.map(({ target, bounds }) => {
      const owner = ownerByScopeKey.get(target.scopeTargetKey)!;
      const historyScope = scopeMap.get(target.scopeTargetKey);
      const accountScopeKey = historyScope?.epochId ?? null;
      const modelIds = "modelIds" in target.window ? target.window.modelIds : undefined;
      const providerIds = "providerIds" in target.window ? target.window.providerIds : undefined;
      const tokenEfficiency = evaluateWindow({
        scopeTargetKey: target.scopeTargetKey,
        owner,
        boundsInput: {
          mode: "current",
          resetsAt: target.window.resetsAt ?? null,
          windowDurationMins: target.window.windowDurationMins ?? null,
          nowMs,
        },
        resolvedBounds: bounds,
        windowId: target.window.id,
        modelIds,
        providerIds,
        usedPercent: target.window.usedPercent,
        epochId: accountScopeKey,
        checkLiveIdentity: true,
      });
      const prevCycle = findPreviousClosedCycle({
        scopeTargetKey: target.scopeTargetKey,
        accountScopeKey,
        driver: target.driver,
        windowId: target.window.id,
      });
      const prevEfficiency =
        prevCycle === null ? null : evaluateRegisteredCycleEfficiency(prevCycle);
      const comparison: QuotaTokenEfficiencyComparison = compareQuotaTokenEfficiency(
        tokenEfficiency,
        prevEfficiency,
        {
          partial: true,
          currentContext: {
            scopeTargetKey: target.scopeTargetKey,
            ...(accountScopeKey === null ? {} : { accountScopeKey }),
            driver: target.driver,
            windowId: target.window.id,
          },
          ...(prevCycle === null
            ? {}
            : {
                previousContext: {
                  scopeTargetKey: prevCycle.scopeTargetKey,
                  accountScopeKey: prevCycle.accountScopeKey,
                  driver: prevCycle.driver,
                  windowId: prevCycle.windowId,
                },
                previousClosed: prevCycle.closedAt !== null,
                previousCompleteness: idleTailVerifiedComplete.has(prevCycle.id)
                  ? "complete"
                  : prevCycle.completeness,
              }),
        },
      );
      const entry: UsageQuotaWindowEfficiency = {
        sourceKind: target.sourceKind,
        scopeTargetKey: target.scopeTargetKey,
        accountScopeKey,
        driver: target.driver,
        windowId: target.window.id,
        windowKind: target.window.kind,
        windowLabel: target.window.label,
        resetsAt: normalizeIso(target.window.resetsAt),
        windowDurationMins: target.window.windowDurationMins ?? null,
        ...(owner.plan === null ? {} : { plan: owner.plan }),
        usedPercent: target.window.usedPercent,
        tokenEfficiency,
        comparison,
      };
      liveWindowEfficiencyByKey.set(`${entry.scopeTargetKey}\0${entry.windowId}`, entry);
      return entry;
    });
  }

  const cycles: UsageQuotaCycle[] = wantsEfficiency
    ? history.cycles.map((cycle) => {
        const tokenEfficiency = evaluateRegisteredCycleEfficiency(cycle);
        const prevCycle = findPreviousClosedCycle({
          scopeTargetKey: cycle.scopeTargetKey,
          accountScopeKey: cycle.accountScopeKey,
          driver: cycle.driver,
          windowId: cycle.windowId,
          currentCycleId: cycle.id,
        });
        const prevEfficiency =
          prevCycle === null ? null : evaluateRegisteredCycleEfficiency(prevCycle);
        const comparison = compareQuotaTokenEfficiency(tokenEfficiency, prevEfficiency, {
          partial: cycle.closedAt === null,
          currentContext: {
            scopeTargetKey: cycle.scopeTargetKey,
            accountScopeKey: cycle.accountScopeKey,
            driver: cycle.driver,
            windowId: cycle.windowId,
          },
          ...(prevCycle === null
            ? {}
            : {
                previousContext: {
                  scopeTargetKey: prevCycle.scopeTargetKey,
                  accountScopeKey: prevCycle.accountScopeKey,
                  driver: prevCycle.driver,
                  windowId: prevCycle.windowId,
                },
                previousClosed: prevCycle.closedAt !== null,
                previousCompleteness: idleTailVerifiedComplete.has(prevCycle.id)
                  ? "complete"
                  : prevCycle.completeness,
              }),
        });
        return {
          ...cycle,
          completeness: idleTailVerifiedComplete.has(cycle.id) ? "complete" : cycle.completeness,
          tokenEfficiency,
          comparison,
        };
      })
    : [...history.cycles];

  let modelEfficiencies: UsageQuotaModelEfficiency[] | undefined;
  if (wantsModels) {
    const modelSinceFilterMs = explicitModelSinceMs ?? -Infinity;
    const modelUntilFilterMs = explicitModelUntilMs ?? Infinity;
    const driverFilterProvider =
      input?.driver === undefined ? null : usageProviderForDriver(input.driver);
    const scopedOwner =
      input?.scopeTargetKey !== undefined
        ? (ownerByScopeKey.get(input.scopeTargetKey) ??
          (input.driver !== undefined ? ensureOwner(input.scopeTargetKey, input.driver) : null))
        : null;
    const scopedInstanceSet =
      scopedOwner !== null && scopedOwner.attributedInstanceIds.length > 0
        ? new Set<ProviderInstanceId>(scopedOwner.attributedInstanceIds)
        : null;

    // Group rawSnapshots by (scopeTargetKey, accountScopeKey, driver, windowId).
    interface CandidatePool {
      readonly scopeTargetKey: string;
      readonly accountScopeKey: string | null;
      readonly driver: ProviderDriverKind;
      readonly usageProvider: UsageProviderKind | null;
      readonly windowId: string;
      windowKind: ServerProviderUsageWindow["kind"];
      windowLabel: string;
      windowDurationMins: number | null;
      modelIds?: ReadonlyArray<string> | undefined;
      providerIds?: ReadonlyArray<string> | undefined;
      poolEfficiency?: QuotaTokenEfficiency | undefined;
      readonly snapshots: QuotaSnapshotIntervalSample[];
      minSnapshotMs: number;
      maxSnapshotMs: number;
    }

    const poolsByKey = new Map<string, CandidatePool>();
    const upsertPool = (pool: {
      readonly scopeTargetKey: string;
      readonly accountScopeKey: string | null;
      readonly driver: ProviderDriverKind;
      readonly windowId: string;
      readonly windowKind: ServerProviderUsageWindow["kind"];
      readonly windowLabel: string;
      readonly windowDurationMins: number | null;
      readonly modelIds?: ReadonlyArray<string> | undefined;
      readonly providerIds?: ReadonlyArray<string> | undefined;
      readonly poolEfficiency?: QuotaTokenEfficiency | undefined;
    }): CandidatePool => {
      const key = `${pool.scopeTargetKey}\0${pool.accountScopeKey ?? ""}\0${pool.driver}\0${pool.windowId}`;
      const existing = poolsByKey.get(key);
      if (existing !== undefined) {
        if (pool.modelIds !== undefined) existing.modelIds = pool.modelIds;
        if (pool.providerIds !== undefined) existing.providerIds = pool.providerIds;
        if (pool.poolEfficiency !== undefined) existing.poolEfficiency = pool.poolEfficiency;
        if (existing.windowDurationMins === null && pool.windowDurationMins !== null) {
          existing.windowDurationMins = pool.windowDurationMins;
        }
        return existing;
      }
      const created: CandidatePool = {
        scopeTargetKey: pool.scopeTargetKey,
        accountScopeKey: pool.accountScopeKey,
        driver: pool.driver,
        usageProvider: usageProviderForDriver(pool.driver),
        windowId: pool.windowId,
        windowKind: pool.windowKind,
        windowLabel: pool.windowLabel,
        windowDurationMins: pool.windowDurationMins,
        ...(pool.modelIds === undefined ? {} : { modelIds: pool.modelIds }),
        ...(pool.providerIds === undefined ? {} : { providerIds: pool.providerIds }),
        ...(pool.poolEfficiency === undefined ? {} : { poolEfficiency: pool.poolEfficiency }),
        snapshots: [],
        minSnapshotMs: Infinity,
        maxSnapshotMs: -Infinity,
      };
      poolsByKey.set(key, created);
      return created;
    };

    for (const target of liveTargets) {
      const accountScopeKey = scopeMap.get(target.scopeTargetKey)?.epochId ?? null;
      const liveWin = liveWindowEfficiencyByKey.get(
        `${target.scopeTargetKey}\0${target.window.id}`,
      );
      upsertPool({
        scopeTargetKey: target.scopeTargetKey,
        accountScopeKey,
        driver: target.driver,
        windowId: target.window.id,
        windowKind: target.window.kind,
        windowLabel: target.window.label,
        windowDurationMins: target.window.windowDurationMins ?? null,
        modelIds: "modelIds" in target.window ? target.window.modelIds : undefined,
        providerIds: "providerIds" in target.window ? target.window.providerIds : undefined,
        poolEfficiency:
          liveWin !== undefined &&
          (liveWin.accountScopeKey === null || liveWin.accountScopeKey === accountScopeKey)
            ? liveWin.tokenEfficiency
            : undefined,
      });
    }

    for (const snap of rawSnapshots) {
      if (snap.scopeTargetKey.startsWith("omp:")) continue;
      const observedAtMs = parseIsoMs(snap.observedAt);
      if (observedAtMs === null) continue;
      if (observedAtMs < modelSinceFilterMs || observedAtMs > modelUntilFilterMs) continue;
      const pool = upsertPool({
        scopeTargetKey: snap.scopeTargetKey,
        accountScopeKey: snap.accountScopeKey,
        driver: snap.driver,
        windowId: snap.windowId,
        windowKind: snap.windowKind,
        windowLabel: snap.windowLabel,
        windowDurationMins: snap.windowDurationMins,
      });
      const resetsAtMs = parseIsoMs(snap.resetsAt);
      pool.snapshots.push({
        cycleId: snap.cycleId,
        accountScopeKey: snap.accountScopeKey,
        observedAtMs,
        usedPercent: snap.usedPercent,
        ...(resetsAtMs === null ? {} : { resetsAtMs }),
      });
      if (observedAtMs < pool.minSnapshotMs) pool.minSnapshotMs = observedAtMs;
      if (observedAtMs > pool.maxSnapshotMs) pool.maxSnapshotMs = observedAtMs;
    }

    interface ModelAccumulator {
      readonly provider: UsageProviderKind;
      readonly model: string;
      readonly rateModels: Set<string>;
      readonly instanceIds: Set<ProviderInstanceId>;
    }
    const modelsByKey = new Map<string, ModelAccumulator>();
    for (const record of attribution.records) {
      if (
        !Number.isFinite(record.timestampMs) ||
        record.timestampMs < modelSinceFilterMs ||
        record.timestampMs >= modelUntilFilterMs
      ) {
        continue;
      }
      if (driverFilterProvider !== null && record.provider !== driverFilterProvider) continue;
      if (
        scopedInstanceSet !== null &&
        !record.instanceIds.some((id) => scopedInstanceSet.has(id))
      ) {
        continue;
      }
      const trimmedModel = record.model.trim();
      if (trimmedModel.length === 0) continue;
      const key = `${record.provider}\0${trimmedModel}`;
      let acc = modelsByKey.get(key);
      if (acc === undefined) {
        acc = {
          provider: record.provider,
          model: trimmedModel,
          rateModels: new Set<string>(),
          instanceIds: new Set<ProviderInstanceId>(),
        };
        modelsByKey.set(key, acc);
      }
      if (record.rateModel !== undefined && record.rateModel.trim().length > 0) {
        acc.rateModels.add(record.rateModel.trim());
      }
      for (const id of record.instanceIds) {
        acc.instanceIds.add(id);
      }
    }

    const modelResults: UsageQuotaModelEfficiency[] = [];
    for (const acc of modelsByKey.values()) {
      const rateCandidates: ReadonlyArray<string | undefined> =
        acc.rateModels.size > 0 ? [...acc.rateModels] : [undefined];

      const matchingPools: CandidatePool[] = [];
      for (const pool of poolsByKey.values()) {
        if (pool.usageProvider !== acc.provider) continue;
        const poolScope: QuotaWindowScope = {
          driver: pool.driver,
          provider: acc.provider,
          windowId: pool.windowId,
          ...(pool.modelIds === undefined ? {} : { modelIds: pool.modelIds }),
          ...(pool.providerIds === undefined ? {} : { providerIds: pool.providerIds }),
        };
        const matchesModel = rateCandidates.some((rm) =>
          doesQuotaWindowMatchModel(poolScope, acc.provider, acc.model, rm),
        );
        if (!matchesModel) continue;

        const owner = ownerByScopeKey.get(pool.scopeTargetKey)!;
        const sharesAttributedInstance =
          owner.attributedInstanceIds.length > 0 &&
          owner.attributedInstanceIds.some((id) => acc.instanceIds.has(id));
        if (!sharesAttributedInstance && !owner.tokenRecordsMissing) continue;
        matchingPools.push(pool);
      }

      if (matchingPools.length === 0) {
        const firstInstanceId = [...acc.instanceIds][0];
        const fallbackDriver =
          (firstInstanceId !== undefined
            ? (providersById.get(firstInstanceId)?.driver ??
              settings.providerInstances[firstInstanceId]?.driver)
            : undefined) ?? driverForUsageProvider(acc.provider);
        const fallbackScopeKey =
          firstInstanceId !== undefined
            ? providerScopeTargetKey(firstInstanceId)
            : providerScopeTargetKey(ProviderInstanceId.make(acc.provider));
        modelResults.push({
          provider: acc.provider,
          model: acc.model,
          primary: {
            scopeTargetKey: fallbackScopeKey,
            accountScopeKey: null,
            driver: fallbackDriver,
            windowId: "no_quota_pool",
            windowKind: "other",
            windowLabel: "No quota pool",
            windowDurationMins: null,
            tokenEfficiency: { kind: "unavailable", reason: "no_quota_pool" },
          },
          otherWindows: [],
        });
        continue;
      }

      const evaluatedPools: QuotaModelWindowEfficiency[] = matchingPools.map((pool) => {
        const owner = ownerByScopeKey.get(pool.scopeTargetKey)!;
        const historyScope = scopeMap.get(pool.scopeTargetKey);
        const isCurrentEpoch =
          historyScope !== undefined &&
          pool.accountScopeKey !== null &&
          historyScope.epochId === pool.accountScopeKey;

        const liveIdentityConflict =
          isCurrentEpoch &&
          owner.liveIdentity !== null &&
          historyScope?.identityFingerprint != null &&
          identitiesConflict(historyScope.identityFingerprint, owner.liveIdentity);

        const sharedDirConflict = hasSharedDirConflict({
          attributedIds: owner.attributedInstanceIds,
          dirsByInstanceId: attribution.dirsByInstanceId,
          identityByInstanceId,
        });

        const rangeStartMs =
          explicitModelSinceMs ??
          (Number.isFinite(pool.minSnapshotMs) ? pool.minSnapshotMs : minWindowStartMs);
        const rangeEndMs =
          explicitModelUntilMs ??
          (Number.isFinite(pool.maxSnapshotMs) ? pool.maxSnapshotMs + 1 : nowMs);

        const epochConflict =
          pool.accountScopeKey !== null && Number.isFinite(pool.minSnapshotMs)
            ? hasOverlappingOtherEpoch({
                scopeTargetKey: pool.scopeTargetKey,
                targetEpochId: pool.accountScopeKey,
                windowStartMs: pool.minSnapshotMs,
                windowEndMs: Math.max(pool.minSnapshotMs + 1, pool.maxSnapshotMs),
                nowMs,
                allCycles,
                dirsByInstanceId: attribution.dirsByInstanceId,
                ownerByScopeKey,
              })
            : false;

        const accountMismatch =
          owner.ownerAmbiguous || liveIdentityConflict || sharedDirConflict || epochConflict;

        const tokenRecordsMissing =
          owner.tokenRecordsMissing ||
          sourcesMissingForRange(
            owner.attributedInstanceIds,
            attribution.sources,
            Number.isFinite(rangeStartMs) ? rangeStartMs : 0,
            Number.isFinite(rangeEndMs) ? rangeEndMs : nowMs,
          );

        const tokenEfficiency = computeModelQuotaTokenEfficiency({
          scope: {
            driver: pool.driver,
            provider: acc.provider,
            windowId: pool.windowId,
            ...(pool.modelIds === undefined ? {} : { modelIds: pool.modelIds }),
            ...(pool.providerIds === undefined ? {} : { providerIds: pool.providerIds }),
          },
          model: acc.model,
          snapshots: pool.snapshots,
          records: recordsForOwner(owner),
          ...(explicitModelSinceMs === null ? {} : { sinceMs: explicitModelSinceMs }),
          ...(explicitModelUntilMs === null ? {} : { untilMs: explicitModelUntilMs }),
          hasQuotaPool: true,
          accountMismatch,
          tokenRecordsMissing,
        });

        return {
          scopeTargetKey: pool.scopeTargetKey,
          accountScopeKey: pool.accountScopeKey,
          driver: pool.driver,
          windowId: pool.windowId,
          windowKind: pool.windowKind,
          windowLabel: pool.windowLabel,
          windowDurationMins: pool.windowDurationMins,
          ...(owner.plan === null ? {} : { plan: owner.plan }),
          tokenEfficiency,
          ...(pool.poolEfficiency === undefined ? {} : { poolEfficiency: pool.poolEfficiency }),
        };
      });

      evaluatedPools.sort(compareModelWindowEfficiency);
      const [primary, ...otherWindows] = evaluatedPools;
      if (primary !== undefined) {
        modelResults.push({
          provider: acc.provider,
          model: acc.model,
          primary,
          otherWindows,
        });
      }
    }

    modelResults.sort(
      (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    );
    modelEfficiencies = modelResults;
  }

  return {
    ...history,
    snapshots: hideModelSnapshots ? [] : history.snapshots,
    cycles,
    ...(comparisonUsage === undefined ? {} : { comparisonUsage }),
    ...(windowEfficiencies === undefined ? {} : { windowEfficiencies }),
    ...(modelEfficiencies === undefined ? {} : { modelEfficiencies }),
  };
});
