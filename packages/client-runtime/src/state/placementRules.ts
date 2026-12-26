import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isPlacementProfileEntry,
  PLACEMENT_INSTANCE_ID,
  type PlacementRule,
} from "@t3tools/contracts/placement";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  isPlacementSession,
  placementAccountKey,
  placementBankedCount,
  placementReading,
} from "@t3tools/shared/placement";
import { hubModelSlug, isCreditWindow } from "@t3tools/shared/usageLimits";
import { type M, msg } from "gt-i18n";

/** Why a rule for an account would do nothing. */
export type PlacementRuleBlock = "no-limits" | "unread" | "no-profile";

/** An account of the environment, with its rule and what a rule can limit on it. */
export interface PlacementRuleAccount {
  /** Its key in `placementRules`. */
  readonly key: string;
  readonly driver: ProviderDriverKind | null;
  /** The gateway account in front of its models, or the provider's name when it is the account. */
  readonly name: string;
  /** The provider's name, for an account that is not the provider itself. */
  readonly providerName: string | null;
  /** Whether it reports a 5-hour and a weekly limit, or its rule already names one. */
  readonly hasSession: boolean;
  readonly hasWeekly: boolean;
  /** Whether it spends a prepaid API credit, or its rule already keeps part of one. */
  readonly hasCredit: boolean;
  /** Resets banked now; null when the account never banks any. */
  readonly bankedResets: number | null;
  /** Null until the account is added; an added account starts with an empty rule. */
  readonly rule: PlacementRule | null;
  readonly block: PlacementRuleBlock | null;
}

/** Whether a profile lists an account a rule could be for, or a rule is left to remove. */
export function hasPlacementRuleAccounts(
  settings: Pick<ServerSettings, "placementProfiles" | "placementRules">,
): boolean {
  return (
    Object.keys(settings.placementRules).length > 0 ||
    Object.values(settings.placementProfiles).some((profile) =>
      profile.entries.some((entry) => !isPlacementProfileEntry(entry)),
    )
  );
}

/** Every account of the environment once: those with a rule in the order they were added first. */
export function placementRuleAccounts(input: {
  readonly settings: Pick<ServerSettings, "placementProfiles" | "placementRules">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): ReadonlyArray<PlacementRuleAccount> {
  const { settings, providers, sources, now } = input;
  const selections = new Map<string, ModelSelection[]>(
    Object.keys(settings.placementRules).map((key) => [key, []]),
  );
  const add = (selection: ModelSelection) => {
    const key = placementAccountKey(selection);
    const known = selections.get(key);
    if (known === undefined) selections.set(key, [selection]);
    else known.push(selection);
  };
  for (const profile of Object.values(settings.placementProfiles)) {
    for (const entry of profile.entries) {
      if (!isPlacementProfileEntry(entry)) add(entry.selection);
    }
  }
  const profiled = new Set(
    [...selections].filter(([, listed]) => listed.length > 0).map(([key]) => key),
  );
  for (const provider of providers) {
    if (!provider.enabled || provider.instanceId === PLACEMENT_INSTANCE_ID) continue;
    for (const model of provider.models) {
      const selection = { instanceId: provider.instanceId, model: model.slug };
      // One model tells which limits an account has.
      if (!selections.get(placementAccountKey(selection))?.length) add(selection);
    }
  }

  return [...selections].map(([key, listed]): PlacementRuleAccount => {
    const slash = key.indexOf("/");
    const instanceId = ProviderInstanceId.make(slash > 0 ? key.slice(0, slash) : key);
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const providerName = provider?.displayName ?? instanceId;
    const rule = settings.placementRules[key] ?? null;
    const windows = listed.flatMap(
      (selection) => placementReading(selection, providers, sources, now)?.windows ?? [],
    );
    const banked = listed
      .map((selection) => placementBankedCount(selection, providers, sources, now))
      .find((count) => count !== undefined);
    const session = windows.some(isPlacementSession);
    const weekly = windows.some((window) => window.kind === "weekly");
    const credit = windows.some(isCreditWindow);
    return {
      key,
      driver: provider?.driver ?? null,
      name: slash > 0 ? key.slice(slash + 1) : providerName,
      providerName: slash > 0 ? providerName : null,
      hasSession:
        session || rule?.minSessionPercent !== undefined || rule?.autoStartSession === true,
      hasWeekly: weekly || rule?.minWeeklyPercent !== undefined,
      hasCredit: credit || rule?.minCreditPercent !== undefined,
      bankedResets: banked ?? (rule?.useBankedResets === true ? 0 : null),
      rule,
      block:
        !session && !weekly && !credit && banked === undefined
          ? listed.some((selection) => usageUnread(selection, provider, sources))
            ? "unread"
            : "no-limits"
          : profiled.has(key)
            ? null
            : "no-profile",
    };
  });
}

/** Whether the selection's account has limits that could not be read. */
function usageUnread(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
  sources: UsageLimitSourceSnapshots,
): boolean {
  const slug = hubModelSlug(sources, selection.model);
  const limits = sources
    .flatMap((source) => source.accounts)
    .filter((account) => account.models?.includes(slug))
    .map((account) => account.usageLimits);
  return (limits.length > 0 ? limits : [provider?.usageLimits]).some(
    (usage) => usage?.unavailable?.reason === "probeFailed",
  );
}

export function placementRuleBlockCopy(block: PlacementRuleBlock, resolve: M) {
  switch (block) {
    case "no-limits":
      return resolve(msg("No 5-hour or weekly limit reported"));
    case "unread":
      return resolve(msg("Its usage can't be read right now"));
    case "no-profile":
      return resolve(msg("Not in a profile"));
  }
}

/**
 * The accounts for an "Add account" menu. One that can't be added stays, with the reason, after
 * those that can.
 */
export function placementRuleChoices(accounts: ReadonlyArray<PlacementRuleAccount>, resolve: M) {
  const open = accounts.filter((account) => account.rule === null);
  return [
    ...open
      .filter((account) => account.block === null)
      .map((account) => ({ account, reason: null })),
    ...open.flatMap((account) =>
      account.block === null
        ? []
        : [{ account, reason: placementRuleBlockCopy(account.block, resolve) }],
    ),
    ...accounts
      .filter((account) => account.rule !== null)
      .map((account) => ({ account, reason: resolve(msg("Already has a rule")) })),
  ];
}

export type PlacementRuleChange = {
  readonly [K in keyof PlacementRule]?: PlacementRule[K] | 0;
};

/**
 * The settings patch that changes one account's rule: `{}` adds the account, null removes it.
 * A minimum of 0 is none.
 */
export function placementRulePatch(
  account: Pick<PlacementRuleAccount, "key" | "rule">,
  change: PlacementRuleChange | null,
): Pick<ServerSettingsPatch, "placementRules"> {
  if (change === null) return { placementRules: { [account.key]: null } };
  const next = { ...account.rule, ...change };
  const rule: PlacementRule = {
    ...(next.minSessionPercent ? { minSessionPercent: next.minSessionPercent } : {}),
    ...(next.minWeeklyPercent ? { minWeeklyPercent: next.minWeeklyPercent } : {}),
    ...(next.minCreditPercent ? { minCreditPercent: next.minCreditPercent } : {}),
    ...(next.useBankedResets ? { useBankedResets: true } : {}),
    ...(next.autoStartSession ? { autoStartSession: true } : {}),
  };
  return { placementRules: { [account.key]: rule } };
}
