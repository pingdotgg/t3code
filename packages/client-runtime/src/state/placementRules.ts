import { isPlacementProfileEntry, type PlacementRule } from "@t3tools/contracts/placement";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  isPlacementSession,
  placementAccountKey,
  placementBankedCount,
  placementReading,
} from "@t3tools/shared/placement";

/** An account the placement profiles list, with what its rule can limit. */
export interface PlacementRuleAccount {
  /** Its key in `placementRules`. */
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind | null;
  /** The gateway account in front of its models, or the provider's name when it is the account. */
  readonly name: string;
  /** The provider's name, for an account that is not the provider itself. */
  readonly providerName: string | null;
  /** Whether it reports a 5-hour and a weekly limit, or its rule already names one. */
  readonly hasSession: boolean;
  readonly hasWeekly: boolean;
  /** Resets banked now; null when the account never banks any. */
  readonly bankedResets: number | null;
  readonly rule: PlacementRule;
}

const NO_RULE: PlacementRule = {};

/** Whether a profile lists an account a rule could be for. */
export function hasPlacementRuleAccounts(
  settings: Pick<ServerSettings, "placementProfiles">,
): boolean {
  return Object.values(settings.placementProfiles).some((profile) =>
    profile.entries.some((entry) => !isPlacementProfileEntry(entry)),
  );
}

/** Every account the profiles list, in profile order, each once whatever models it runs. */
export function placementRuleAccounts(input: {
  readonly settings: Pick<ServerSettings, "placementProfiles" | "placementRules">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): ReadonlyArray<PlacementRuleAccount> {
  const accounts = new Map<string, PlacementRuleAccount>();
  for (const profile of Object.values(input.settings.placementProfiles)) {
    for (const entry of profile.entries) {
      if (isPlacementProfileEntry(entry)) continue;
      const { selection } = entry;
      const key = placementAccountKey(selection);
      const rule = input.settings.placementRules[key] ?? NO_RULE;
      const reading = placementReading(selection, input.providers, input.sources, input.now);
      const known = accounts.get(key);
      const provider = input.providers.find(
        (candidate) => candidate.instanceId === selection.instanceId,
      );
      const providerName = provider?.displayName ?? selection.instanceId;
      const ownAccount = key === selection.instanceId;
      accounts.set(key, {
        key,
        instanceId: selection.instanceId,
        driver: provider?.driver ?? null,
        name: ownAccount ? providerName : key.slice(selection.instanceId.length + 1),
        providerName: ownAccount ? null : providerName,
        hasSession:
          known?.hasSession === true ||
          rule.minSessionPercent !== undefined ||
          reading?.windows.some(isPlacementSession) === true,
        hasWeekly:
          known?.hasWeekly === true ||
          rule.minWeeklyPercent !== undefined ||
          reading?.windows.some((window) => window.kind === "weekly") === true,
        bankedResets:
          placementBankedCount(selection, input.providers, input.sources, input.now) ??
          known?.bankedResets ??
          (rule.useBankedResets === true ? 0 : null),
        rule,
      });
    }
  }
  return [...accounts.values()];
}

export type PlacementRuleChange = {
  readonly [K in keyof PlacementRule]?: PlacementRule[K] | 0;
};

/** The settings patch that changes one account's rule. A minimum of 0 is none, and an empty rule goes. */
export function placementRulePatch(
  account: Pick<PlacementRuleAccount, "key" | "rule">,
  change: PlacementRuleChange,
): Pick<ServerSettingsPatch, "placementRules"> {
  const next = { ...account.rule, ...change };
  const rule: PlacementRule = {
    ...(next.minSessionPercent ? { minSessionPercent: next.minSessionPercent } : {}),
    ...(next.minWeeklyPercent ? { minWeeklyPercent: next.minWeeklyPercent } : {}),
    ...(next.useBankedResets ? { useBankedResets: true } : {}),
  };
  return { placementRules: { [account.key]: Object.keys(rule).length === 0 ? null : rule } };
}
