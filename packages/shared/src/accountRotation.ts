import {
  type AccountRotationConfig,
  type EnvironmentId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type ServerSettings,
} from "@t3tools/contracts";

const CLAUDE_SCOPED_WINDOW_PREFIX = "seven_day_";
const CURSOR_AUTO_MODEL_PATTERN = /^(auto|default|grok|composer)/;

function antigravityQuotaFamily(id: string) {
  if (!id.startsWith("gemini")) return "shared";
  return id.includes("argon") ? "argon" : id.includes("carbon") ? "carbon" : "gemini";
}

function antigravityWindowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  const base = model?.slice(model.lastIndexOf("/") + 1);
  if (base === undefined || !/^(gemini|claude|gpt)/.test(base)) return true;
  return antigravityQuotaFamily(window.id) === antigravityQuotaFamily(base);
}

const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

export function resolveModelSlug(provider: ServerProvider, model: string): string | null {
  const matched = provider.models.find(
    (candidate) => candidate.slug === model || candidate.aliases?.includes(model) === true,
  );
  return matched?.slug ?? null;
}

/** Whether the account can start a thread on `model` right now. */
function canStartProviderModel(provider: ServerProvider, model: string): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.status !== "error" &&
    provider.auth.status === "authenticated" &&
    resolveModelSlug(provider, model) !== null
  );
}

function parseTimestamp(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Reference clock for deciding whether a reported usage window has reset.
 * Uses explicit wall-clock `now` when supplied so skewed provider reports cannot clear caps early;
 * otherwise falls back to the environment's latest enabled provider report.
 */
export function resolveUsageAsOf(providers: ReadonlyArray<ServerProvider>, now?: number): number {
  if (now !== undefined && Number.isFinite(now)) return now;
  const source = providers.some((provider) => provider.enabled)
    ? providers.filter((provider) => provider.enabled)
    : providers;
  let latest = Number.NEGATIVE_INFINITY;
  for (const provider of source) {
    for (const raw of [provider.checkedAt, provider.usageLimits?.checkedAt]) {
      const parsed = parseTimestamp(raw);
      if (parsed !== null && parsed > latest) latest = parsed;
    }
  }
  return Number.isFinite(latest) ? latest : 0;
}

export interface AccountIdentityInput {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly credentialFingerprint?: string | undefined;
}

function baseAccountKey(account: AccountIdentityInput): string | null {
  const email = account.email?.trim().toLowerCase();
  if (email) return `${account.driver}:${email}`;
  return account.credentialFingerprint
    ? `${account.driver}:credential:${account.credentialFingerprint}`
    : null;
}

/**
 * Resolves each instance to its canonical underlying account so aliased instances
 * (same login & workspace) share recency, freshest usage, and settings duplicate cues.
 */
export function resolveAccountIdentities(
  accounts: ReadonlyArray<AccountIdentityInput>,
): ReadonlyMap<ProviderInstanceId, string> {
  const workspacesByBase = new Map<string, Set<string>>();
  for (const account of accounts) {
    const base = baseAccountKey(account);
    if (base && account.workspaceId) {
      const set = workspacesByBase.get(base) ?? new Set<string>();
      set.add(account.workspaceId);
      workspacesByBase.set(base, set);
    }
  }
  const identities = new Map<ProviderInstanceId, string>();
  for (const account of accounts) {
    const base = baseAccountKey(account);
    let identity = `instance:${account.instanceId}`;
    if (base !== null) {
      if (account.workspaceId) {
        identity = `${base}:${account.workspaceId}`;
      } else {
        const known = workspacesByBase.get(base);
        if (!known) identity = base;
        else if (known.size === 1) identity = `${base}:${[...known][0]}`;
      }
    }
    identities.set(account.instanceId, identity);
  }
  return identities;
}

export function providerIdentityInput(provider: ServerProvider): AccountIdentityInput {
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    email: provider.auth.email,
    workspaceId: provider.auth.workspaceId,
    credentialFingerprint: provider.usageLimits?.credentialFingerprint,
  };
}

const usageWindowKey = (window: ServerProviderUsageWindow) =>
  `${window.id}|${window.modelIds?.join(",") ?? ""}|${window.providerIds?.join(",") ?? ""}`;

function overlayPartialExhaustedLimits(
  usable: { readonly limits: ServerProviderUsageLimits; readonly checkedAt: number } | undefined,
  partials: ReadonlyArray<{
    readonly limits: ServerProviderUsageLimits;
    readonly checkedAt: number;
  }>,
  asOf: number,
): ServerProviderUsageLimits | undefined {
  const exhausted = new Map<
    string,
    { readonly window: ServerProviderUsageWindow; readonly checkedAt: number }
  >();
  let latestPartial:
    | { readonly limits: ServerProviderUsageLimits; readonly checkedAt: number }
    | undefined;
  for (const entry of partials) {
    if (usable && entry.checkedAt <= usable.checkedAt) continue;
    for (const window of entry.limits.windows) {
      if (windowUsedAt(window, asOf) < 100) continue;
      if (!latestPartial || entry.checkedAt > latestPartial.checkedAt) latestPartial = entry;
      const key = usageWindowKey(window);
      const previous = exhausted.get(key);
      if (!previous || entry.checkedAt > previous.checkedAt) {
        exhausted.set(key, { window, checkedAt: entry.checkedAt });
      }
    }
  }
  if (exhausted.size === 0 || !latestPartial) return usable?.limits;
  if (!usable) {
    const mergedWindows = new Map<string, ServerProviderUsageWindow>(
      latestPartial.limits.windows.map((window) => [usageWindowKey(window), window]),
    );
    for (const [key, entry] of exhausted) mergedWindows.set(key, entry.window);
    return {
      ...latestPartial.limits,
      windows: [...mergedWindows.values()],
    };
  }
  const mergedWindows = new Map<string, ServerProviderUsageWindow>(
    usable.limits.windows.map((window) => [usageWindowKey(window), window]),
  );
  for (const [key, entry] of exhausted) mergedWindows.set(key, entry.window);
  return {
    ...usable.limits,
    checkedAt: latestPartial.limits.checkedAt,
    windows: [...mergedWindows.values()],
  };
}

export function resolveSharedUsageLimits(
  providers: ReadonlyArray<ServerProvider>,
  identities: ReadonlyMap<ProviderInstanceId, string>,
  asOf: number,
): ReadonlyMap<string, ServerProviderUsageLimits> {
  const bestUsable = new Map<
    string,
    { readonly limits: ServerProviderUsageLimits; readonly checkedAt: number }
  >();
  const partialsByIdentity = new Map<
    string,
    Array<{ readonly limits: ServerProviderUsageLimits; readonly checkedAt: number }>
  >();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const limits = provider.usageLimits;
    if (!limits || limits.windows.length === 0) continue;
    const identity = identities.get(provider.instanceId) ?? `instance:${provider.instanceId}`;
    const checkedAt = parseTimestamp(limits.checkedAt) ?? parseTimestamp(provider.checkedAt) ?? 0;
    if (limits.unavailable === undefined) {
      const previous = bestUsable.get(identity);
      if (!previous || checkedAt > previous.checkedAt) {
        bestUsable.set(identity, { limits, checkedAt });
      }
      continue;
    }
    const list = partialsByIdentity.get(identity);
    if (list) list.push({ limits, checkedAt });
    else partialsByIdentity.set(identity, [{ limits, checkedAt }]);
  }
  const merged = new Map<string, ServerProviderUsageLimits>();
  for (const [identity, entry] of bestUsable) {
    merged.set(identity, entry.limits);
  }
  for (const [identity, partials] of partialsByIdentity) {
    const combined = overlayPartialExhaustedLimits(bestUsable.get(identity), partials, asOf);
    if (combined) merged.set(identity, combined);
  }
  return merged;
}

function windowAppliesToModel(
  driver: ServerProvider["driver"],
  rawWindows: ReadonlyArray<ServerProviderUsageWindow>,
  window: ServerProviderUsageWindow,
  model: string,
): boolean {
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  switch (driver) {
    case "claudeAgent":
      return (
        !window.id.startsWith(CLAUDE_SCOPED_WINDOW_PREFIX) ||
        scopeToken(model).includes(window.id.slice(CLAUDE_SCOPED_WINDOW_PREFIX.length))
      );
    case "antigravity":
      return antigravityWindowLimitsModel(window, model);
    case "codex":
      return (
        window.id !== "individual" ||
        !rawWindows.some((entry) => entry.id === "primary" || entry.id === "secondary")
      );
    case "opencode":
      return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
    case "cursor": {
      const hasSplit = rawWindows.some(
        (entry) => entry.id === "autoPercentUsed" || entry.id === "apiPercentUsed",
      );
      if (!hasSplit) return true;
      return CURSOR_AUTO_MODEL_PATTERN.test(model)
        ? window.id !== "totalPercentUsed"
        : window.id === "apiPercentUsed";
    }
    default:
      return true;
  }
}

function windowUsedAt(window: ServerProviderUsageWindow, asOf: number): number {
  const resetsAt = parseTimestamp(window.resetsAt);
  if (resetsAt !== null && resetsAt <= asOf) return 0;
  return window.usedPercent;
}

export function summarizeModelUsage(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
  asOf: number,
  model: string,
): {
  readonly hasUsage: boolean;
  readonly used: number;
  readonly exhausted: boolean;
  readonly exhaustedWindow: ServerProviderUsageWindow | undefined;
} {
  const rawWindows = limits?.windows ?? [];
  const applicable = rawWindows.filter((window) =>
    windowAppliesToModel(driver, rawWindows, window, model),
  );
  if (applicable.length === 0) {
    return { hasUsage: false, used: 0, exhausted: false, exhaustedWindow: undefined };
  }
  let used = 0;
  let exhaustedWindow: ServerProviderUsageWindow | undefined;
  const cursorAuto =
    driver === "cursor" && CURSOR_AUTO_MODEL_PATTERN.test(model)
      ? {
          auto: applicable.find((window) => window.id === "autoPercentUsed"),
          api: applicable.find((window) => window.id === "apiPercentUsed"),
        }
      : null;
  if (cursorAuto?.auto && cursorAuto.api) {
    used = Math.min(windowUsedAt(cursorAuto.auto, asOf), windowUsedAt(cursorAuto.api, asOf));
    exhaustedWindow = used >= 100 ? cursorAuto.api : undefined;
  } else {
    for (const window of applicable) {
      const windowUsed = windowUsedAt(window, asOf);
      if (windowUsed > used) used = windowUsed;
      if (!exhaustedWindow && windowUsed >= 100) exhaustedWindow = window;
    }
  }
  const exhausted = used >= 100;
  // Partial `unavailable` (e.g. probeFailed) reports still flag exhaustion, never outrank known room.
  if (limits?.unavailable !== undefined) {
    return { hasUsage: false, used: 0, exhausted, exhaustedWindow };
  }
  return { hasUsage: true, used, exhausted, exhaustedWindow };
}

/** Summarizes the worst active usage across windows for compact settings display. */
export function summarizeProviderRemainingPercent(
  provider: ServerProvider,
  providers: ReadonlyArray<ServerProvider>,
  now: number,
): { readonly remainingPercent: number | null; readonly exhausted: boolean } {
  const asOf = resolveUsageAsOf(providers, now);
  const identities = resolveAccountIdentities(providers.map(providerIdentityInput));
  const sharedLimits = resolveSharedUsageLimits(providers, identities, asOf);
  const identity = identities.get(provider.instanceId) ?? `instance:${provider.instanceId}`;
  const limits = sharedLimits.get(identity) ?? provider.usageLimits;
  if (!limits || limits.windows.length === 0) {
    return { remainingPercent: null, exhausted: false };
  }
  const rawWindows = limits.windows;
  const usableWindows =
    provider.driver === "codex" &&
    rawWindows.some((entry) => entry.id === "primary" || entry.id === "secondary")
      ? rawWindows.filter((entry) => entry.id !== "individual")
      : provider.driver === "claudeAgent" &&
          rawWindows.some((entry) => entry.id === "five_hour" || entry.id === "seven_day")
        ? rawWindows.filter((entry) => entry.id !== "monthly_spend")
        : rawWindows;
  let worstUsed = 0;
  for (const window of usableWindows) {
    const used = windowUsedAt(window, asOf);
    if (used > worstUsed) worstUsed = used;
  }
  const exhausted = worstUsed >= 100;
  if (limits.unavailable !== undefined) {
    return { remainingPercent: null, exhausted };
  }
  return {
    remainingPercent: Math.max(0, Math.min(100, Math.round(100 - worstUsed))),
    exhausted,
  };
}

export interface AccountRotationThreadRef {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly createdAt: string;
  readonly lineage: { readonly relationshipToParent: string | null };
}

export interface AccountRotationInput {
  readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  readonly environmentId: EnvironmentId;
  /** `environmentId`'s providers. */
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly project?: {
    readonly settings: ServerSettings;
    readonly projectId: ProjectId;
  };
  /** The accounts marked for rotation. An unmarked account is never rotated onto or away from. */
  readonly eligibleInstanceIds: ReadonlySet<ProviderInstanceId>;
  /** May span environments; instance ids repeat across machines, so only `environmentId`'s count. */
  readonly threads: ReadonlyArray<AccountRotationThreadRef>;
  /** Optional wall-clock reference used for window resets instead of skewed `checkedAt` timestamps. */
  readonly now?: number;
  /** Instances (and their canonical account aliases) excluded from selection, e.g. in cooldown. */
  readonly excludedInstanceIds?: ReadonlySet<ProviderInstanceId>;
}

/**
 * True when an account is explicitly unmarked inside a driver group that rotates other accounts.
 * Unmarked accounts in rotating groups must never be rotated onto or away from.
 */
export function isExplicitlyOptedOut(
  instanceId: ProviderInstanceId,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
  markedSet: ReadonlySet<ProviderInstanceId>,
): boolean {
  if (markedSet.has(instanceId)) return false;
  const driver = providers.find((entry) => entry.instanceId === instanceId)?.driver;
  if (driver === undefined) return false;
  return providers.some((entry) => entry.driver === driver && markedSet.has(entry.instanceId));
}

/**
 * Picks the marked account with the most model-applicable usage left (known usage before silent,
 * then least recently started canonical account), skipping exhausted accounts while another has room.
 */
export function chooseRotatedProviderInstance(input: AccountRotationInput): ProviderInstanceId {
  const { selection, project } = input;
  const asOf = resolveUsageAsOf(input.providers, input.now);
  // Merge freshest alias usage from machine-enabled providers before applying project enablement.
  const identities = resolveAccountIdentities(input.providers.map(providerIdentityInput));
  const sharedLimits = resolveSharedUsageLimits(input.providers, identities, asOf);

  const providers = project
    ? input.providers.map((provider) => ({
        ...provider,
        enabled: resolveProjectProviderInstanceEnabled(
          project.settings,
          project.projectId,
          provider.instanceId,
        ),
      }))
    : input.providers;
  const selected = providers.find((provider) => provider.instanceId === selection.instanceId);
  if (selected === undefined || !input.eligibleInstanceIds.has(selected.instanceId)) {
    return selection.instanceId;
  }

  // Turns follow thread starts keyed by canonical account. Later messages would move an
  // open draft from account to account, and a subagent thread rides on its parent's account.
  const lastStartedByIdentity = new Map<string, number>();
  for (const thread of input.threads) {
    if (
      thread.environmentId !== input.environmentId ||
      thread.lineage.relationshipToParent === "subagent"
    ) {
      continue;
    }
    const startedAt = parseTimestamp(thread.createdAt);
    if (startedAt === null) continue;
    const identity =
      identities.get(thread.providerInstanceId) ?? `instance:${thread.providerInstanceId}`;
    if (startedAt > (lastStartedByIdentity.get(identity) ?? 0)) {
      lastStartedByIdentity.set(identity, startedAt);
    }
  }

  const hasExclusions =
    input.excludedInstanceIds !== undefined && input.excludedInstanceIds.size > 0;
  const excludedIdentities = hasExclusions ? new Set<string>() : undefined;
  if (hasExclusions && excludedIdentities !== undefined) {
    for (const instanceId of input.excludedInstanceIds!) {
      excludedIdentities.add(identities.get(instanceId) ?? `instance:${instanceId}`);
    }
  }
  const isExcluded = (instanceId: ProviderInstanceId): boolean =>
    hasExclusions &&
    (input.excludedInstanceIds!.has(instanceId) ||
      excludedIdentities!.has(identities.get(instanceId) ?? `instance:${instanceId}`));

  // The selection goes first, so a full tie keeps it and then the provider
  // list's own order. A selection that cannot start the thread (or is excluded) gives way.
  const startable = [
    ...(!isExcluded(selected.instanceId) && canStartProviderModel(selected, selection.model)
      ? [selected]
      : []),
    ...providers.filter(
      (candidate) =>
        candidate !== selected &&
        candidate.driver === selected.driver &&
        input.eligibleInstanceIds.has(candidate.instanceId) &&
        !isExcluded(candidate.instanceId) &&
        canStartProviderModel(candidate, selection.model),
    ),
  ];
  if (startable.length === 0) return selection.instanceId;

  const candidates = startable.map((provider) => {
    const identity = identities.get(provider.instanceId) ?? `instance:${provider.instanceId}`;
    const limits = sharedLimits.get(identity) ?? provider.usageLimits;
    const canonicalModel = resolveModelSlug(provider, selection.model) ?? selection.model;
    const usage = summarizeModelUsage(provider.driver, limits, asOf, canonicalModel);
    return {
      provider,
      ...usage,
      lastStarted: lastStartedByIdentity.get(identity) ?? 0,
    };
  });

  const withRoom = candidates.filter((candidate) => !candidate.exhausted);
  const pool = withRoom.length > 0 ? withRoom : candidates;

  let chosen = pool[0]!;
  for (const candidate of pool) {
    const tierDiff = (candidate.hasUsage ? 0 : 1) - (chosen.hasUsage ? 0 : 1);
    const usageDiff = candidate.hasUsage && chosen.hasUsage ? candidate.used - chosen.used : 0;
    const idleDiff = chosen.lastStarted - candidate.lastStarted;
    // Only a strictly better account replaces the current pick.
    if (tierDiff < 0 || (tierDiff === 0 && (usageDiff < 0 || (usageDiff === 0 && idleDiff > 0)))) {
      chosen = candidate;
    }
  }
  return chosen.provider.instanceId;
}

export function buildOrderedFallbackChain(
  config: Pick<AccountRotationConfig, "enabled" | "fallbackChain"> | undefined,
  fallbackModelSelection: ModelSelection | null | undefined,
): ReadonlyArray<ModelSelection> {
  const seen = new Set<string>();
  const chain: ModelSelection[] = [];
  const push = (entry: ModelSelection | null | undefined) => {
    if (!entry) return;
    const key = `${entry.instanceId}\0${entry.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    chain.push(entry);
  };
  if (config?.enabled) {
    for (const entry of config.fallbackChain) push(entry);
  }
  push(fallbackModelSelection);
  return chain;
}

/** Whether a failed usage-limited instance is opted into automatic account failover. */
export function isAccountRotationEligibleForInstance(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind | undefined;
  readonly config: AccountRotationConfig;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;
  readonly fallbackModelSelection?: ModelSelection | null;
}): boolean {
  if (!input.config.enabled || !input.config.autoSwitchOnUsageLimit) return false;
  const markedSet = new Set(input.config.instanceIds);
  if (isExplicitlyOptedOut(input.instanceId, input.providers, markedSet)) return false;
  const driver =
    input.driver ?? input.providers.find((entry) => entry.instanceId === input.instanceId)?.driver;
  if (markedSet.has(input.instanceId)) {
    const hasSameGroupAlternative =
      driver !== undefined &&
      input.providers.some(
        (entry) =>
          entry.driver === driver &&
          entry.instanceId !== input.instanceId &&
          markedSet.has(entry.instanceId),
      );
    if (hasSameGroupAlternative) return true;
  }
  return buildOrderedFallbackChain(input.config, input.fallbackModelSelection).length > 0;
}

export interface UsageLimitFailoverSelectionInput {
  readonly currentSelection: ModelSelection;
  readonly config: AccountRotationConfig;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
  readonly fallbackModelSelection?: ModelSelection | null;
  readonly attemptedInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly cooldownInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number>;
  readonly now: number;
}

export interface UsageLimitFailoverSelectionResult {
  readonly selection: ModelSelection;
  readonly tier: "same_group" | "fallback_chain";
  readonly targetProvider: ServerProvider;
}

function pickHealthiestCandidate(input: {
  readonly candidates: ReadonlyArray<ServerProvider>;
  readonly model: string;
  readonly identities: ReadonlyMap<ProviderInstanceId, string>;
  readonly sharedLimits: ReadonlyMap<string, ServerProviderUsageLimits>;
  readonly asOf: number;
  readonly blockedInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly blockedIdentities: ReadonlySet<string>;
  readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
}): { readonly provider: ServerProvider; readonly slug: string } | null {
  let best: {
    readonly provider: ServerProvider;
    readonly slug: string;
    readonly hasUsage: boolean;
    readonly used: number;
    readonly activeRuns: number;
  } | null = null;
  for (const candidate of input.candidates) {
    if (input.blockedInstanceIds.has(candidate.instanceId)) continue;
    const identity =
      input.identities.get(candidate.instanceId) ?? `instance:${candidate.instanceId}`;
    if (input.blockedIdentities.has(identity)) continue;
    if (!canStartProviderModel(candidate, input.model)) continue;
    const slug = resolveModelSlug(candidate, input.model) ?? input.model;
    const limits = input.sharedLimits.get(identity) ?? candidate.usageLimits;
    const usage = summarizeModelUsage(candidate.driver, limits, input.asOf, slug);
    if (usage.exhausted) continue;
    const activeRuns = input.activeRunsByInstance?.get(candidate.instanceId) ?? 0;
    if (best === null) {
      best = { provider: candidate, slug, hasUsage: usage.hasUsage, used: usage.used, activeRuns };
      continue;
    }
    const tierDiff = (usage.hasUsage ? 0 : 1) - (best.hasUsage ? 0 : 1);
    const usageDiff = usage.hasUsage && best.hasUsage ? usage.used - best.used : 0;
    const loadDiff = activeRuns - best.activeRuns;
    if (tierDiff < 0 || (tierDiff === 0 && (usageDiff < 0 || (usageDiff === 0 && loadDiff < 0)))) {
      best = { provider: candidate, slug, hasUsage: usage.hasUsage, used: usage.used, activeRuns };
    }
  }
  return best === null ? null : { provider: best.provider, slug: best.slug };
}

/**
 * Selects the next healthy provider account after a `usage_limit` failure.
 * Prefers marked same-group accounts with the most remaining quota, then walks the ordered
 * cross-provider fallback chain (rotating each marked chain entry within its own group).
 */
export function chooseUsageLimitFailoverSelection(
  input: UsageLimitFailoverSelectionInput,
): UsageLimitFailoverSelectionResult | null {
  if (!input.config.enabled || !input.config.autoSwitchOnUsageLimit) return null;

  const asOf = resolveUsageAsOf(input.providers, input.now);
  const identities = resolveAccountIdentities(input.providers.map(providerIdentityInput));
  const sharedLimits = resolveSharedUsageLimits(input.providers, identities, asOf);

  const blockedInstanceIds = new Set<ProviderInstanceId>([
    input.currentSelection.instanceId,
    ...input.attemptedInstanceIds,
    ...input.cooldownInstanceIds,
  ]);
  const blockedIdentities = new Set<string>();
  for (const instanceId of blockedInstanceIds) {
    blockedIdentities.add(identities.get(instanceId) ?? `instance:${instanceId}`);
  }

  const providers = input.settings
    ? input.providers.map((provider) => ({
        ...provider,
        enabled: resolveProjectProviderInstanceEnabled(
          input.settings!,
          input.projectId ?? null,
          provider.instanceId,
        ),
      }))
    : input.providers;

  const markedSet = new Set(input.config.instanceIds);
  const currentProvider = providers.find(
    (provider) => provider.instanceId === input.currentSelection.instanceId,
  );
  // Explicit opt-out: do not auto-switch an unmarked account inside a group that rotates others.
  if (isExplicitlyOptedOut(input.currentSelection.instanceId, providers, markedSet)) {
    return null;
  }

  // Tier 1: same-group priority among marked accounts.
  if (currentProvider !== undefined && markedSet.has(currentProvider.instanceId)) {
    const sameGroupCandidates = providers.filter(
      (candidate) =>
        candidate.driver === currentProvider.driver && markedSet.has(candidate.instanceId),
    );
    const sameGroupPick = pickHealthiestCandidate({
      candidates: sameGroupCandidates,
      model: input.currentSelection.model,
      identities,
      sharedLimits,
      asOf,
      blockedInstanceIds,
      blockedIdentities,
      activeRunsByInstance: input.activeRunsByInstance,
    });
    if (sameGroupPick !== null) {
      return {
        selection: {
          instanceId: sameGroupPick.provider.instanceId,
          model: sameGroupPick.slug,
          ...(input.currentSelection.options === undefined
            ? {}
            : { options: input.currentSelection.options }),
        },
        tier: "same_group",
        targetProvider: sameGroupPick.provider,
      };
    }
  }

  // Tier 2: ordered cross-provider fallback chain.
  const chain = buildOrderedFallbackChain(input.config, input.fallbackModelSelection);
  for (const entry of chain) {
    const entryProvider = providers.find((provider) => provider.instanceId === entry.instanceId);
    if (!entryProvider) continue;
    if (isExplicitlyOptedOut(entry.instanceId, providers, markedSet)) continue;
    const candidates = markedSet.has(entry.instanceId)
      ? [
          entryProvider,
          ...providers.filter(
            (candidate) =>
              candidate !== entryProvider &&
              candidate.driver === entryProvider.driver &&
              markedSet.has(candidate.instanceId),
          ),
        ]
      : [entryProvider];
    const pick = pickHealthiestCandidate({
      candidates,
      model: entry.model,
      identities,
      sharedLimits,
      asOf,
      blockedInstanceIds,
      blockedIdentities,
      activeRunsByInstance: input.activeRunsByInstance,
    });
    if (pick !== null) {
      // Never copy the failed driver's options onto a different driver.
      return {
        selection: {
          instanceId: pick.provider.instanceId,
          model: pick.slug,
          ...(entry.options === undefined ? {} : { options: entry.options }),
        },
        tier: "fallback_chain",
        targetProvider: pick.provider,
      };
    }
  }

  return null;
}
