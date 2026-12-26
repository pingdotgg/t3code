import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { GroupQuotaKind } from "@t3tools/shared/groupMetrics";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export const GROUP_QUOTA_STORAGE_KEY = "t3code:fork:group-quotas:v1";
export const DEFAULT_QUOTA_PROFILE_ID = "default";

export const GroupQuotaKindSchema = Schema.Literals([
  "weekly_percent",
  "period_idr",
  "period_usd",
  "period_tokens",
]);

export const GroupPrioritySchema = Schema.Literals(["low", "normal", "high"]);
export type GroupPriority = typeof GroupPrioritySchema.Type;

export const GroupQuotaRule = Schema.Struct({
  kind: GroupQuotaKindSchema,
  /** Positive cap in the unit matching `kind`. */
  limit: Schema.Finite.check(Schema.isGreaterThan(0)),
  /** Warning threshold percentage (1..100). Defaults to 80. */
  warnPercent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  /** Optional pool key when kind is `weekly_percent` (e.g. "gemini", "3p", or "default"). */
  poolKey: Schema.optionalKey(TrimmedNonEmptyString),
  priority: GroupPrioritySchema,
});
export type GroupQuotaRule = typeof GroupQuotaRule.Type;

export const QuotaProfile = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(40)),
  /** Keyed by canonical groupId (or "__ungrouped__" for ungrouped threads). */
  rules: Schema.Record(Schema.String, GroupQuotaRule),
  /** Optional reserve percentage kept off-limits in runway pace calculations (0..50). */
  reservePercent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 })),
});
export type QuotaProfile = typeof QuotaProfile.Type;

export const GroupQuotaStoreState = Schema.Struct({
  activeProfileId: TrimmedNonEmptyString,
  profiles: Schema.Array(QuotaProfile).check(Schema.isMinLength(1)),
}).check(
  Schema.makeFilter(({ activeProfileId, profiles }) => {
    const ids = new Set(profiles.map((p) => p.id));
    return ids.size === profiles.length && ids.has(activeProfileId);
  }),
);
export type GroupQuotaStoreState = typeof GroupQuotaStoreState.Type;

export const DEFAULT_GROUP_QUOTA_STATE: GroupQuotaStoreState = {
  activeProfileId: DEFAULT_QUOTA_PROFILE_ID,
  profiles: [
    {
      id: DEFAULT_QUOTA_PROFILE_ID,
      name: "Default",
      rules: {},
      reservePercent: 10,
    },
  ],
};

export const UNGROUPED_RULE_KEY = "__ungrouped__";

export function groupRuleKey(groupId: string | null): string {
  return groupId ?? UNGROUPED_RULE_KEY;
}

export function resolveActiveQuotaProfile(state: GroupQuotaStoreState): QuotaProfile {
  return (
    state.profiles.find((p) => p.id === state.activeProfileId) ??
    state.profiles[0] ??
    DEFAULT_GROUP_QUOTA_STATE.profiles[0]!
  );
}

export function upsertGroupQuotaRule(
  state: GroupQuotaStoreState,
  groupId: string | null,
  rule: GroupQuotaRule | null,
): GroupQuotaStoreState {
  const key = groupRuleKey(groupId);
  return {
    ...state,
    profiles: state.profiles.map((profile) => {
      if (profile.id !== state.activeProfileId) return profile;
      const nextRules = { ...profile.rules };
      if (rule === null) {
        delete nextRules[key];
      } else {
        nextRules[key] = rule;
      }
      return { ...profile, rules: nextRules };
    }),
  };
}

export function setProfileReservePercent(
  state: GroupQuotaStoreState,
  reservePercent: number,
): GroupQuotaStoreState {
  const clamped = Math.max(0, Math.min(50, Math.round(reservePercent)));
  return {
    ...state,
    profiles: state.profiles.map((profile) =>
      profile.id === state.activeProfileId ? { ...profile, reservePercent: clamped } : profile,
    ),
  };
}

export function createQuotaProfile(
  state: GroupQuotaStoreState,
  name: string,
  cloneActiveRules: boolean,
): { readonly state: GroupQuotaStoreState; readonly createdId: string } | null {
  const trimmed = name.trim().slice(0, 40);
  if (!trimmed) return null;
  const active = resolveActiveQuotaProfile(state);
  const slug =
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "profile";
  let id = slug;
  let suffix = 2;
  const existing = new Set(state.profiles.map((p) => p.id));
  while (existing.has(id)) {
    id = `${slug}-${suffix}`;
    suffix += 1;
  }
  const next: QuotaProfile = {
    id,
    name: trimmed,
    rules: cloneActiveRules ? { ...active.rules } : {},
    reservePercent: active.reservePercent,
  };
  return {
    createdId: id,
    state: {
      activeProfileId: id,
      profiles: [...state.profiles, next],
    },
  };
}

export function deleteQuotaProfile(
  state: GroupQuotaStoreState,
  profileId: string,
): GroupQuotaStoreState {
  if (state.profiles.length <= 1 || profileId === DEFAULT_QUOTA_PROFILE_ID) return state;
  const remaining = state.profiles.filter((p) => p.id !== profileId);
  if (remaining.length === 0) return state;
  const activeProfileId =
    state.activeProfileId === profileId
      ? (remaining[0]?.id ?? DEFAULT_QUOTA_PROFILE_ID)
      : state.activeProfileId;
  return {
    activeProfileId,
    profiles: remaining,
  };
}

export function selectQuotaProfile(
  state: GroupQuotaStoreState,
  profileId: string,
): GroupQuotaStoreState {
  if (!state.profiles.some((p) => p.id === profileId)) return state;
  return { ...state, activeProfileId: profileId };
}

export function quotaKindUnitLabel(kind: GroupQuotaKind): string {
  switch (kind) {
    case "weekly_percent":
      return "% weekly pool";
    case "period_idr":
      return "IDR";
    case "period_usd":
      return "USD";
    case "period_tokens":
      return "tokens";
  }
}

export function useGroupQuotaStore() {
  const [state, setState] = useLocalStorage(
    GROUP_QUOTA_STORAGE_KEY,
    DEFAULT_GROUP_QUOTA_STATE,
    GroupQuotaStoreState,
  );
  const activeProfile = resolveActiveQuotaProfile(state);
  return {
    state,
    activeProfile,
    setState,
    selectProfile: (profileId: string) => setState((prev) => selectQuotaProfile(prev, profileId)),
    createProfile: (name: string, cloneActiveRules = true) => {
      let createdId: string | null = null;
      setState((prev) => {
        const result = createQuotaProfile(prev, name, cloneActiveRules);
        if (!result) return prev;
        createdId = result.createdId;
        return result.state;
      });
      return createdId;
    },
    deleteProfile: (profileId: string) => setState((prev) => deleteQuotaProfile(prev, profileId)),
    setReservePercent: (reservePercent: number) =>
      setState((prev) => setProfileReservePercent(prev, reservePercent)),
    setRule: (groupId: string | null, rule: GroupQuotaRule | null) =>
      setState((prev) => upsertGroupQuotaRule(prev, groupId, rule)),
  };
}
