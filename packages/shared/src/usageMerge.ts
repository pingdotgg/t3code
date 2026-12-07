import {
  USAGE_MERGE_COMPATIBLE_SINCE,
  type EnvironmentId,
  type ProviderInstanceId,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSession,
  type UsageSource,
  type UsageSourceFingerprint,
  type UsageSummary,
  type UsageTokenTotals,
} from "@t3tools/contracts";

export interface EnvironmentUsage {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly summary: UsageSummary;
}

export interface ProviderTotals {
  readonly provider: UsageProviderKind;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly sessions: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

export interface ModelTotals {
  readonly model: string;
  readonly provider: UsageProviderKind;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly tokens: UsageTokenTotals;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly unpricedTokens: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

/** When every record lacks rates, costUsd is unknown and must not be displayed as a dollar figure. */
export function isModelCostUnknown(model: ModelTotals): boolean {
  return model.records > 0 && model.unpricedRecords >= model.records;
}

export interface DailyTotals {
  readonly day: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, { costUsd: number; totalTokens: number }>;
}

export interface HourlyTotals {
  readonly day: string;
  readonly hourStart: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, { costUsd: number; totalTokens: number }>;
}

export interface CostQuality {
  readonly providerReportedShare: number;
  readonly modelPricedShare: number;
  readonly unpricedShare: number;
  readonly cacheSavingsUsd: number;
}

export interface CategoryCost {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly unsplit: number;
}

export interface SpeedCost {
  readonly standard: number;
  readonly fast: number;
  readonly ultrafast: number;
  readonly premium: number;
}

export interface UsageContractMismatch {
  readonly environmentId: EnvironmentId;
  readonly direction: "serverBehind" | "clientBehind";
  readonly contractVersion: number;
}

export interface AccountSummary {
  readonly key: string;
  readonly provider: UsageProviderKind;
  readonly sourcePath: string;
  readonly environmentId?: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
  readonly label: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly records: number;
  readonly sessions: number;
}

export interface MergedUsageSession {
  readonly sessionKey: string;
  readonly sessionId: string;
  readonly provider: UsageProviderKind;
  readonly environmentId?: EnvironmentId;
  readonly accountKey?: string;
  readonly sourcePath?: string;
  readonly instanceId?: ProviderInstanceId;
  readonly accountLabel?: string;
  readonly model: string;
  readonly totals: UsageTokenTotals;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly unpricedTokens: number;
  readonly providerReportedRecords: number;
  readonly firstTimestampMs: number;
  readonly lastTimestampMs: number;
  readonly lastContextTokens?: number;
}

export interface UsageMergeScope {
  readonly accountKey?: string | null;
  readonly sessionId?: string | null;
}

export interface MergedUsage {
  readonly costUsd: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly sessions: number;
  readonly providers: readonly ProviderTotals[];
  readonly models: readonly ModelTotals[];
  readonly accounts: readonly AccountSummary[];
  readonly sessionList: readonly MergedUsageSession[];
  readonly activeSession: MergedUsageSession | null;
  readonly daily: readonly DailyTotals[];
  readonly hourly: readonly HourlyTotals[];
  readonly costQuality: CostQuality;
  readonly categoryCost: CategoryCost;
  readonly speedCost: SpeedCost;
  readonly duplicateSources: readonly string[];
  readonly contributingEnvironments: readonly EnvironmentId[];
  readonly contractMismatches: readonly UsageContractMismatch[];
}

// volumeId distinguishes machines sharing a hostname and home path.
function fingerprintKey(fingerprint: UsageSourceFingerprint): string {
  return [
    fingerprint.hostId,
    fingerprint.provider,
    fingerprint.resolvedHomePath,
    fingerprint.volumeId,
  ].join(" ");
}

// Sources are one directory when either their legacy key or their physicalSourceId matches.
// physicalSourceId joins a directory read natively by Windows and through a WSL mount (path
// and dev:ino both differ); the legacy key still joins installs whose host scopes differ.
export function sourceIdentity(
  fingerprints: Iterable<UsageSourceFingerprint>,
): (fingerprint: UsageSourceFingerprint) => string {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const next = parent.get(key);
    if (next === undefined || next === key) return key;
    const root = find(next);
    parent.set(key, root);
    return root;
  };
  for (const fingerprint of fingerprints) {
    if (fingerprint.physicalSourceId === undefined) continue;
    const legacy = find(fingerprintKey(fingerprint));
    const physical = find(`\u0000${fingerprint.provider}\u0000${fingerprint.physicalSourceId}`);
    if (legacy !== physical) parent.set(legacy, physical);
  }
  return (fingerprint) => find(fingerprintKey(fingerprint));
}

function bucketsForSource(summary: UsageSummary, source: UsageSource): readonly UsageBucket[] {
  const providerSources = summary.sources.filter(
    (entry) => entry.fingerprint.provider === source.fingerprint.provider,
  );
  return summary.buckets.filter(
    (bucket) =>
      bucket.provider === source.fingerprint.provider &&
      (bucket.sourcePath === source.fingerprint.resolvedHomePath ||
        (bucket.sourcePath === undefined && providerSources.length === 1)),
  );
}

function bucketKey(bucket: UsageBucket): string {
  return JSON.stringify([bucket.day, bucket.hourStart ?? null, bucket.provider, bucket.model]);
}

function claimSources(
  environments: readonly EnvironmentUsage[],
  sourceKey: (fingerprint: UsageSourceFingerprint) => string,
): {
  readonly ownerScanByFingerprint: ReadonlyMap<
    string,
    { readonly environment: EnvironmentUsage; readonly source: UsageSource }
  >;
  readonly supplementalBucketsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlySet<UsageBucket>>;
  readonly sessionsByFingerprint: ReadonlyMap<string, number>;
  readonly duplicates: readonly string[];
} {
  const ownerScanByFingerprint = new Map<
    string,
    { environment: EnvironmentUsage; source: UsageSource }
  >();
  const seenBucketKeysByFingerprint = new Map<string, Set<string>>();
  const supplementalBucketsByEnvironment = new Map<EnvironmentId, Set<UsageBucket>>();
  const sessionsByFingerprint = new Map<string, number>();
  const duplicates: string[] = [];

  const ordered = [...environments].sort(
    (a, b) =>
      (Date.parse(b.summary.readAt) || 0) - (Date.parse(a.summary.readAt) || 0) ||
      a.environmentId.localeCompare(b.environmentId),
  );

  for (const status of ["ok", "partial", "failed"] as const) {
    for (const environment of ordered) {
      for (const source of environment.summary.sources) {
        if (source.status !== status) continue;
        const key = sourceKey(source.fingerprint);
        if (ownerScanByFingerprint.has(key)) {
          duplicates.push(`${environment.label}: ${source.fingerprint.resolvedHomePath}`);
          continue;
        }
        ownerScanByFingerprint.set(key, { environment, source });
        sessionsByFingerprint.set(key, source.distinctSessions);
      }
    }
  }

  // Keep cells unique to newer partial scans; aggregates cannot reconcile overlapping records without double-counting.
  for (const environment of ordered) {
    for (const source of environment.summary.sources) {
      if (source.status !== "partial") continue;
      const key = sourceKey(source.fingerprint);
      const owner = ownerScanByFingerprint.get(key);
      // A scan under another model filter counts different records, so its cells are not missing ones.
      if (
        owner?.source.status !== "ok" ||
        Date.parse(environment.summary.readAt) <= Date.parse(owner.environment.summary.readAt) ||
        JSON.stringify(environment.summary.modelFilter) !==
          JSON.stringify(owner.environment.summary.modelFilter)
      ) {
        continue;
      }
      let seen = seenBucketKeysByFingerprint.get(key);
      if (seen === undefined) {
        seen = new Set(bucketsForSource(owner.environment.summary, owner.source).map(bucketKey));
        seenBucketKeysByFingerprint.set(key, seen);
      }
      const supplemental =
        supplementalBucketsByEnvironment.get(environment.environmentId) ?? new Set<UsageBucket>();
      let added = false;
      for (const bucket of bucketsForSource(environment.summary, source)) {
        const cell = bucketKey(bucket);
        if (seen.has(cell)) continue;
        seen.add(cell);
        supplemental.add(bucket);
        added = true;
      }
      if (!added) continue;
      supplementalBucketsByEnvironment.set(environment.environmentId, supplemental);
      sessionsByFingerprint.set(
        key,
        Math.max(sessionsByFingerprint.get(key) ?? 0, source.distinctSessions),
      );
    }
  }

  return {
    ownerScanByFingerprint,
    supplementalBucketsByEnvironment,
    sessionsByFingerprint,
    duplicates,
  };
}

function ownedContribution(
  environment: EnvironmentUsage,
  ownerScanByFingerprint: ReadonlyMap<string, { readonly source: UsageSource }>,
  supplementalBuckets: ReadonlySet<UsageBucket>,
  sessionsByFingerprint: ReadonlyMap<string, number>,
  sourceKey: (fingerprint: UsageSourceFingerprint) => string,
): {
  readonly buckets: readonly UsageBucket[];
  readonly sessions: readonly UsageSession[];
  readonly ownedSourceByAccountKey: ReadonlyMap<
    string,
    { readonly source: UsageSource; readonly distinctSessions: number }
  >;
  readonly accountKeyForBucket: (bucket: UsageBucket) => string | undefined;
  readonly accountKeyForSession: (session: UsageSession) => string | undefined;
  readonly sessionsByProvider: ReadonlyMap<UsageProviderKind, number>;
} {
  const ownedProviders = new Set<UsageProviderKind>();
  const ownedSources = new Set<string>();
  const ownedSourceByAccountKey = new Map<
    string,
    { readonly source: UsageSource; readonly distinctSessions: number }
  >();
  const accountKeyByProviderAndPath = new Map<string, string>();
  const singleAccountKeyByProvider = new Map<UsageProviderKind, string | null>();
  const sessionsByProvider = new Map<UsageProviderKind, number>();
  for (const source of environment.summary.sources) {
    if (source.status === "missing") continue;
    const key = sourceKey(source.fingerprint);
    // By source, not environment: one server can reach a directory through two
    // mounts, and only the winning reading may count.
    if (ownerScanByFingerprint.get(key)?.source === source) {
      const provider = source.fingerprint.provider;
      const ownedPathKey = `${provider}\u0000${source.fingerprint.resolvedHomePath}`;
      const distinctSessions = sessionsByFingerprint.get(key) ?? source.distinctSessions;
      ownedProviders.add(provider);
      ownedSources.add(ownedPathKey);
      ownedSourceByAccountKey.set(key, { source, distinctSessions });
      accountKeyByProviderAndPath.set(ownedPathKey, key);
      singleAccountKeyByProvider.set(
        provider,
        singleAccountKeyByProvider.has(provider) ? null : key,
      );
      // Count distinct sessions per directory; bucket sums overcount sessions spanning days/models.
      sessionsByProvider.set(provider, (sessionsByProvider.get(provider) ?? 0) + distinctSessions);
    } else if (ownerScanByFingerprint.has(key)) {
      // Supplemental mount pointing to the same physical source maps to the winning accountKey.
      const provider = source.fingerprint.provider;
      accountKeyByProviderAndPath.set(
        `${provider}\u0000${source.fingerprint.resolvedHomePath}`,
        key,
      );
    }
  }
  const accountKeyForBucket = (bucket: UsageBucket): string | undefined => {
    if (bucket.sourcePath !== undefined) {
      return accountKeyByProviderAndPath.get(`${bucket.provider}\u0000${bucket.sourcePath}`);
    }
    return singleAccountKeyByProvider.get(bucket.provider) ?? undefined;
  };
  const accountKeyForSession = (session: UsageSession): string | undefined => {
    if (session.sourcePath !== undefined) {
      return accountKeyByProviderAndPath.get(`${session.provider}\u0000${session.sourcePath}`);
    }
    return singleAccountKeyByProvider.get(session.provider) ?? undefined;
  };
  const sessions = (environment.summary.sessions ?? []).filter((session) =>
    session.sourcePath === undefined
      ? ownedProviders.has(session.provider)
      : ownedSources.has(`${session.provider}\u0000${session.sourcePath}`),
  );
  return {
    buckets: environment.summary.buckets.filter(
      (bucket) =>
        supplementalBuckets.has(bucket) ||
        (bucket.sourcePath === undefined
          ? ownedProviders.has(bucket.provider)
          : ownedSources.has(`${bucket.provider}\u0000${bucket.sourcePath}`)),
    ),
    sessions,
    ownedSourceByAccountKey,
    accountKeyForBucket,
    accountKeyForSession,
    sessionsByProvider,
  };
}

function bucketTokens(bucket: UsageBucket): number {
  // reasoningTokens is a subset of outputTokens and must not be added again.
  return (
    bucket.totals.uncachedInputTokens +
    bucket.totals.cachedInputTokens +
    bucket.totals.cacheCreationTokens +
    bucket.totals.outputTokens
  );
}

export function isCompatibleUsageContractVersion(version: number, expected: number): boolean {
  return version >= USAGE_MERGE_COMPATIBLE_SINCE && version <= expected;
}

const EMPTY_MERGED: MergedUsage = {
  costUsd: 0,
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  records: 0,
  sessions: 0,
  providers: [],
  models: [],
  accounts: [],
  sessionList: [],
  activeSession: null,
  daily: [],
  hourly: [],
  costQuality: {
    providerReportedShare: 0,
    modelPricedShare: 0,
    unpricedShare: 0,
    cacheSavingsUsd: 0,
  },
  categoryCost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unsplit: 0 },
  speedCost: { standard: 0, fast: 0, ultrafast: 0, premium: 0 },
  duplicateSources: [],
  contributingEnvironments: [],
  contractMismatches: [],
};

function sessionTotalTokens(totals: UsageTokenTotals): number {
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

function defaultAccountLabel(source: UsageSource): string {
  if (source.accountLabel) return source.accountLabel;
  if (source.instanceId) return source.instanceId;
  const parts = source.fingerprint.resolvedHomePath.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join("/") || source.fingerprint.resolvedHomePath;
}

export function mergeUsage(
  environments: readonly EnvironmentUsage[],
  expectedContractVersion: number,
  scope?: UsageMergeScope,
): MergedUsage {
  if (environments.length === 0) return EMPTY_MERGED;

  const current: EnvironmentUsage[] = [];
  const contractMismatches: UsageContractMismatch[] = [];
  for (const environment of environments) {
    if (
      isCompatibleUsageContractVersion(environment.summary.contractVersion, expectedContractVersion)
    ) {
      current.push(environment);
    } else {
      contractMismatches.push({
        environmentId: environment.environmentId,
        direction:
          environment.summary.contractVersion < expectedContractVersion
            ? "serverBehind"
            : "clientBehind",
        contractVersion: environment.summary.contractVersion,
      });
    }
  }

  const sourceKey = sourceIdentity(
    current.flatMap((environment) =>
      environment.summary.sources.map((source) => source.fingerprint),
    ),
  );
  const {
    ownerScanByFingerprint,
    supplementalBucketsByEnvironment,
    sessionsByFingerprint,
    duplicates,
  } = claimSources(current, sourceKey);

  let costUsd = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let records = 0;
  let sessions = 0;
  let cacheSavingsUsd = 0;
  let providerReportedRecords = 0;
  let unpricedRecords = 0;
  const categoryCost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const speedCost = { fast: 0, ultrafast: 0, premium: 0 };

  const providerAccumulator = new Map<
    UsageProviderKind,
    { costUsd: number; totalTokens: number; records: number; sessions: number }
  >();
  const modelAccumulator = new Map<
    string,
    {
      provider: UsageProviderKind;
      costUsd: number;
      totalTokens: number;
      tokens: UsageTokenTotals;
      records: number;
      unpricedRecords: number;
      unpricedTokens: number;
    }
  >();
  const dailyAccumulator = new Map<
    string,
    {
      costUsd: number;
      totalTokens: number;
      byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
    }
  >();
  const hourlyAccumulator = new Map<
    string,
    {
      day: string;
      hourStart: string;
      costUsd: number;
      totalTokens: number;
      byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
    }
  >();
  const accountAccumulator = new Map<
    string,
    {
      provider: UsageProviderKind;
      sourcePath: string;
      environmentId?: EnvironmentId;
      instanceId?: ProviderInstanceId;
      label: string;
      costUsd: number;
      totalTokens: number;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      records: number;
      sessions: number;
    }
  >();
  // Pre-seed every winning source before iterating environments so supplemental buckets
  // from earlier environments never miss their owning AccountSummary.
  for (const [accountKey, { environment, source }] of ownerScanByFingerprint) {
    accountAccumulator.set(accountKey, {
      provider: source.fingerprint.provider,
      sourcePath: source.fingerprint.resolvedHomePath,
      environmentId: environment.environmentId,
      ...(source.instanceId === undefined ? {} : { instanceId: source.instanceId }),
      label: defaultAccountLabel(source),
      costUsd: 0,
      totalTokens: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      records: 0,
      sessions: sessionsByFingerprint.get(accountKey) ?? source.distinctSessions,
    });
  }
  const sessionAccumulator = new Map<string, MergedUsageSession>();
  const contributingEnvironments: EnvironmentId[] = [];
  const scopeAccountKey = scope?.accountKey || null;
  const scopeSessionId = scope?.sessionId || null;

  for (const environment of current) {
    const {
      buckets,
      sessions: envSessions,
      ownedSourceByAccountKey,
      accountKeyForBucket,
      accountKeyForSession,
      sessionsByProvider,
    } = ownedContribution(
      environment,
      ownerScanByFingerprint,
      supplementalBucketsByEnvironment.get(environment.environmentId) ?? new Set(),
      sessionsByFingerprint,
      sourceKey,
    );
    if (buckets.length > 0) contributingEnvironments.push(environment.environmentId);

    for (const rawSession of envSessions) {
      const sTokens = sessionTotalTokens(rawSession.totals);
      const sessionAccountKey = accountKeyForSession(rawSession);
      const sKey = `${rawSession.provider}\u0000${sessionAccountKey ?? rawSession.sourcePath ?? ""}\u0000${rawSession.sessionId}`;
      const existing = sessionAccumulator.get(sKey);
      if (existing === undefined) {
        sessionAccumulator.set(sKey, {
          sessionKey: sKey,
          sessionId: rawSession.sessionId,
          provider: rawSession.provider,
          environmentId: environment.environmentId,
          ...(sessionAccountKey === undefined ? {} : { accountKey: sessionAccountKey }),
          ...(rawSession.sourcePath === undefined ? {} : { sourcePath: rawSession.sourcePath }),
          ...(rawSession.instanceId === undefined ? {} : { instanceId: rawSession.instanceId }),
          ...(rawSession.accountLabel === undefined
            ? {}
            : { accountLabel: rawSession.accountLabel }),
          model: rawSession.model,
          totals: { ...rawSession.totals },
          totalTokens: sTokens,
          costUsd: rawSession.costUsd,
          cacheSavingsUsd: rawSession.cacheSavingsUsd,
          records: rawSession.records,
          unpricedRecords: rawSession.unpricedRecords ?? 0,
          unpricedTokens: rawSession.unpricedTokens ?? 0,
          providerReportedRecords: rawSession.providerReportedRecords ?? 0,
          firstTimestampMs: rawSession.firstTimestampMs,
          lastTimestampMs: rawSession.lastTimestampMs,
          ...(rawSession.lastContextTokens === undefined
            ? {}
            : { lastContextTokens: rawSession.lastContextTokens }),
        });
      } else {
        const mergedTotals: { -readonly [K in keyof UsageTokenTotals]: number } = {
          uncachedInputTokens:
            existing.totals.uncachedInputTokens + rawSession.totals.uncachedInputTokens,
          cachedInputTokens:
            existing.totals.cachedInputTokens + rawSession.totals.cachedInputTokens,
          cacheCreationTokens:
            existing.totals.cacheCreationTokens + rawSession.totals.cacheCreationTokens,
          outputTokens: existing.totals.outputTokens + rawSession.totals.outputTokens,
          reasoningTokens: existing.totals.reasoningTokens + rawSession.totals.reasoningTokens,
        };
        const isNewer = rawSession.lastTimestampMs >= existing.lastTimestampMs;
        sessionAccumulator.set(sKey, {
          ...existing,
          model: isNewer ? rawSession.model : existing.model,
          totals: mergedTotals,
          totalTokens: existing.totalTokens + sTokens,
          costUsd: existing.costUsd + rawSession.costUsd,
          cacheSavingsUsd: existing.cacheSavingsUsd + rawSession.cacheSavingsUsd,
          records: existing.records + rawSession.records,
          unpricedRecords: existing.unpricedRecords + (rawSession.unpricedRecords ?? 0),
          unpricedTokens: existing.unpricedTokens + (rawSession.unpricedTokens ?? 0),
          providerReportedRecords:
            existing.providerReportedRecords + (rawSession.providerReportedRecords ?? 0),
          firstTimestampMs: Math.min(existing.firstTimestampMs, rawSession.firstTimestampMs),
          lastTimestampMs: Math.max(existing.lastTimestampMs, rawSession.lastTimestampMs),
          ...(isNewer && rawSession.lastContextTokens !== undefined
            ? { lastContextTokens: rawSession.lastContextTokens }
            : existing.lastContextTokens !== undefined
              ? { lastContextTokens: existing.lastContextTokens }
              : {}),
        });
      }
    }

    if (scopeAccountKey === null && scopeSessionId === null) {
      for (const [providerKind, providerSessions] of sessionsByProvider) {
        sessions += providerSessions;
        if (providerSessions === 0) continue;
        const provider = providerAccumulator.get(providerKind) ?? {
          costUsd: 0,
          totalTokens: 0,
          records: 0,
          sessions: 0,
        };
        provider.sessions += providerSessions;
        providerAccumulator.set(providerKind, provider);
      }
    } else if (scopeAccountKey !== null && scopeSessionId === null) {
      const matched = ownedSourceByAccountKey.get(scopeAccountKey);
      if (matched !== undefined) {
        sessions += matched.distinctSessions;
        if (matched.distinctSessions > 0) {
          const providerKind = matched.source.fingerprint.provider;
          const provider = providerAccumulator.get(providerKind) ?? {
            costUsd: 0,
            totalTokens: 0,
            records: 0,
            sessions: 0,
          };
          provider.sessions += matched.distinctSessions;
          providerAccumulator.set(providerKind, provider);
        }
      }
    }

    for (const bucket of buckets) {
      const tokens = bucketTokens(bucket);
      const bucketAccountKey = accountKeyForBucket(bucket);

      if (bucketAccountKey !== undefined) {
        const acc = accountAccumulator.get(bucketAccountKey);
        if (acc !== undefined) {
          acc.costUsd += bucket.costUsd;
          acc.totalTokens += tokens;
          acc.uncachedInputTokens += bucket.totals.uncachedInputTokens;
          acc.cachedInputTokens += bucket.totals.cachedInputTokens;
          acc.outputTokens += bucket.totals.outputTokens;
          acc.records += bucket.records;
        }
      }

      if (scopeSessionId !== null) continue;
      if (scopeAccountKey !== null && bucketAccountKey !== scopeAccountKey) continue;

      costUsd += bucket.costUsd;
      cacheSavingsUsd += bucket.cacheSavingsUsd;
      uncachedInputTokens += bucket.totals.uncachedInputTokens;
      cachedInputTokens += bucket.totals.cachedInputTokens;
      cacheCreationTokens += bucket.totals.cacheCreationTokens;
      outputTokens += bucket.totals.outputTokens;
      reasoningTokens += bucket.totals.reasoningTokens;
      records += bucket.records;
      unpricedRecords += bucket.unpricedRecords;
      if (bucket.costSource === "providerReported") providerReportedRecords += bucket.records;
      if (bucket.categoryCostUsd !== undefined) {
        categoryCost.input += bucket.categoryCostUsd.input;
        categoryCost.cacheRead += bucket.categoryCostUsd.cacheRead;
        categoryCost.cacheWrite += bucket.categoryCostUsd.cacheWrite;
        categoryCost.output += bucket.categoryCostUsd.output;
      }
      speedCost.fast += bucket.fastCostUsd ?? 0;
      speedCost.ultrafast += bucket.ultrafastCostUsd ?? 0;
      speedCost.premium += bucket.speedPremiumUsd ?? 0;

      const provider = providerAccumulator.get(bucket.provider) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      provider.costUsd += bucket.costUsd;
      provider.totalTokens += tokens;
      provider.records += bucket.records;
      providerAccumulator.set(bucket.provider, provider);

      const modelKey = `${bucket.provider} ${bucket.model}`;
      const model = modelAccumulator.get(modelKey) ?? {
        provider: bucket.provider,
        costUsd: 0,
        totalTokens: 0,
        tokens: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        records: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
      };
      model.costUsd += bucket.costUsd;
      model.totalTokens += tokens;
      model.tokens = {
        uncachedInputTokens: model.tokens.uncachedInputTokens + bucket.totals.uncachedInputTokens,
        cachedInputTokens: model.tokens.cachedInputTokens + bucket.totals.cachedInputTokens,
        cacheCreationTokens: model.tokens.cacheCreationTokens + bucket.totals.cacheCreationTokens,
        outputTokens: model.tokens.outputTokens + bucket.totals.outputTokens,
        reasoningTokens: model.tokens.reasoningTokens + bucket.totals.reasoningTokens,
      };
      model.records += bucket.records;
      model.unpricedRecords += bucket.unpricedRecords;
      if (bucket.unpricedTokens !== undefined) {
        model.unpricedTokens += bucket.unpricedTokens;
      } else if (bucket.records > 0) {
        model.unpricedTokens += (tokens * bucket.unpricedRecords) / bucket.records;
      }
      modelAccumulator.set(modelKey, model);

      const day = dailyAccumulator.get(bucket.day) ?? {
        costUsd: 0,
        totalTokens: 0,
        byProvider: new Map<UsageProviderKind, { costUsd: number; totalTokens: number }>(),
      };
      day.costUsd += bucket.costUsd;
      day.totalTokens += tokens;
      const dayProvider = day.byProvider.get(bucket.provider) ?? { costUsd: 0, totalTokens: 0 };
      dayProvider.costUsd += bucket.costUsd;
      dayProvider.totalTokens += tokens;
      day.byProvider.set(bucket.provider, dayProvider);
      dailyAccumulator.set(bucket.day, day);

      if (bucket.hourStart !== undefined) {
        const hour = hourlyAccumulator.get(bucket.hourStart) ?? {
          day: bucket.day,
          hourStart: bucket.hourStart,
          costUsd: 0,
          totalTokens: 0,
          byProvider: new Map<UsageProviderKind, { costUsd: number; totalTokens: number }>(),
        };
        hour.costUsd += bucket.costUsd;
        hour.totalTokens += tokens;
        const hourProvider = hour.byProvider.get(bucket.provider) ?? {
          costUsd: 0,
          totalTokens: 0,
        };
        hourProvider.costUsd += bucket.costUsd;
        hourProvider.totalTokens += tokens;
        hour.byProvider.set(bucket.provider, hourProvider);
        hourlyAccumulator.set(bucket.hourStart, hour);
      }
    }
  }

  const accounts: AccountSummary[] = [...accountAccumulator.entries()]
    .map(([key, acc]) => ({
      key,
      provider: acc.provider,
      sourcePath: acc.sourcePath,
      ...(acc.instanceId === undefined ? {} : { instanceId: acc.instanceId }),
      label: acc.label,
      costUsd: acc.costUsd,
      totalTokens: acc.totalTokens,
      uncachedInputTokens: acc.uncachedInputTokens,
      cachedInputTokens: acc.cachedInputTokens,
      outputTokens: acc.outputTokens,
      records: acc.records,
      sessions: acc.sessions,
    }))
    .filter((acc) => acc.records > 0 || acc.sessions > 0 || acc.instanceId !== undefined)
    .sort((a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label));

  const allSessions: MergedUsageSession[] = [...sessionAccumulator.values()].sort(
    (a, b) => b.lastTimestampMs - a.lastTimestampMs || b.totalTokens - a.totalTokens,
  );
  const sessionList =
    scopeAccountKey === null
      ? allSessions
      : allSessions.filter((session) => session.accountKey === scopeAccountKey);

  let activeSession: MergedUsageSession | null = null;
  if (scopeSessionId !== null) {
    // Prefer exact sessionKey match (unique across profiles/accounts), falling back to sessionId.
    const exactMatch = sessionList.filter((session) => session.sessionKey === scopeSessionId);
    const matching =
      exactMatch.length > 0
        ? exactMatch
        : sessionList.filter((session) => session.sessionId === scopeSessionId);
    if (matching.length > 0) {
      const first = matching[0]!;
      const mergedTotals: { -readonly [K in keyof UsageTokenTotals]: number } = {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      };
      let mergedCost = 0;
      let mergedCacheSavings = 0;
      let mergedRecords = 0;
      let mergedUnpricedRecords = 0;
      let mergedUnpricedTokens = 0;
      let mergedProviderReportedRecords = 0;
      let mergedFirstTs = first.firstTimestampMs;
      let mergedLastTs = first.lastTimestampMs;
      let mergedModel = first.model;
      let mergedLastContext = first.lastContextTokens;

      for (const session of matching) {
        mergedTotals.uncachedInputTokens += session.totals.uncachedInputTokens;
        mergedTotals.cachedInputTokens += session.totals.cachedInputTokens;
        mergedTotals.cacheCreationTokens += session.totals.cacheCreationTokens;
        mergedTotals.outputTokens += session.totals.outputTokens;
        mergedTotals.reasoningTokens += session.totals.reasoningTokens;
        mergedCost += session.costUsd;
        mergedCacheSavings += session.cacheSavingsUsd;
        mergedRecords += session.records;
        mergedUnpricedRecords += session.unpricedRecords;
        mergedUnpricedTokens += session.unpricedTokens;
        mergedProviderReportedRecords += session.providerReportedRecords;
        mergedFirstTs = Math.min(mergedFirstTs, session.firstTimestampMs);
        if (session.lastTimestampMs >= mergedLastTs) {
          mergedLastTs = session.lastTimestampMs;
          mergedModel = session.model;
          if (session.lastContextTokens !== undefined) {
            mergedLastContext = session.lastContextTokens;
          }
        }

        costUsd += session.costUsd;
        cacheSavingsUsd += session.cacheSavingsUsd;
        uncachedInputTokens += session.totals.uncachedInputTokens;
        cachedInputTokens += session.totals.cachedInputTokens;
        cacheCreationTokens += session.totals.cacheCreationTokens;
        outputTokens += session.totals.outputTokens;
        reasoningTokens += session.totals.reasoningTokens;
        records += session.records;
        unpricedRecords += session.unpricedRecords;
        providerReportedRecords += session.providerReportedRecords;
        sessions += 1;

        const provider = providerAccumulator.get(session.provider) ?? {
          costUsd: 0,
          totalTokens: 0,
          records: 0,
          sessions: 0,
        };
        provider.costUsd += session.costUsd;
        provider.totalTokens += session.totalTokens;
        provider.records += session.records;
        provider.sessions += 1;
        providerAccumulator.set(session.provider, provider);

        const modelKey = `${session.provider} ${session.model}`;
        const model = modelAccumulator.get(modelKey) ?? {
          provider: session.provider,
          costUsd: 0,
          totalTokens: 0,
          tokens: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          records: 0,
          unpricedRecords: 0,
          unpricedTokens: 0,
        };
        model.costUsd += session.costUsd;
        model.totalTokens += session.totalTokens;
        model.tokens = {
          uncachedInputTokens:
            model.tokens.uncachedInputTokens + session.totals.uncachedInputTokens,
          cachedInputTokens: model.tokens.cachedInputTokens + session.totals.cachedInputTokens,
          cacheCreationTokens:
            model.tokens.cacheCreationTokens + session.totals.cacheCreationTokens,
          outputTokens: model.tokens.outputTokens + session.totals.outputTokens,
          reasoningTokens: model.tokens.reasoningTokens + session.totals.reasoningTokens,
        };
        model.records += session.records;
        model.unpricedRecords += session.unpricedRecords;
        model.unpricedTokens += session.unpricedTokens;
        modelAccumulator.set(modelKey, model);
      }

      activeSession = {
        ...first,
        model: mergedModel,
        totals: mergedTotals,
        totalTokens: sessionTotalTokens(mergedTotals),
        costUsd: mergedCost,
        cacheSavingsUsd: mergedCacheSavings,
        records: mergedRecords,
        unpricedRecords: mergedUnpricedRecords,
        unpricedTokens: mergedUnpricedTokens,
        providerReportedRecords: mergedProviderReportedRecords,
        firstTimestampMs: mergedFirstTs,
        lastTimestampMs: mergedLastTs,
        ...(mergedLastContext === undefined ? {} : { lastContextTokens: mergedLastContext }),
      };
    }
  }

  const totalTokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;

  const providers: ProviderTotals[] = [...providerAccumulator.entries()]
    .map(([provider, totals]) => ({
      provider,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      records: totals.records,
      sessions: totals.sessions,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  const models: ModelTotals[] = [...modelAccumulator.entries()]
    .map(([key, totals]) => ({
      model: key.slice(key.indexOf(" ") + 1),
      provider: totals.provider,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      tokens: totals.tokens,
      records: totals.records,
      unpricedRecords: totals.unpricedRecords,
      unpricedTokens: totals.unpricedTokens,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const daily: DailyTotals[] = [...dailyAccumulator.entries()]
    .map(([day, totals]) => ({
      day,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      byProvider: totals.byProvider,
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const hourly: HourlyTotals[] = [...hourlyAccumulator.values()].sort((a, b) =>
    a.hourStart.localeCompare(b.hourStart),
  );

  return {
    costUsd,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    records,
    sessions,
    providers,
    models,
    accounts,
    sessionList,
    activeSession,
    daily,
    hourly,
    costQuality: {
      providerReportedShare: records === 0 ? 0 : providerReportedRecords / records,
      unpricedShare: records === 0 ? 0 : unpricedRecords / records,
      modelPricedShare:
        records === 0 ? 0 : (records - providerReportedRecords - unpricedRecords) / records,
      cacheSavingsUsd,
    },
    categoryCost: {
      ...categoryCost,
      unsplit: Math.max(
        0,
        costUsd -
          categoryCost.input -
          categoryCost.cacheRead -
          categoryCost.cacheWrite -
          categoryCost.output,
      ),
    },
    speedCost: {
      ...speedCost,
      standard: Math.max(0, costUsd - speedCost.fast - speedCost.ultrafast),
    },
    duplicateSources: duplicates,
    contributingEnvironments,
    contractMismatches,
  };
}
