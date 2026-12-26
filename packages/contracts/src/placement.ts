import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** A thread runs in a placement profile while it carries the tag `placement:<id>`. */
export const PLACEMENT_TAG_PREFIX = "placement:";

/**
 * The provider instance the server lists with one model per placement profile. Picking one of
 * its models (`{ instanceId: "placement", model: "<profile id>" }`) starts or moves a thread into
 * that profile; the server swaps in the account the profile picks before anything runs, so no
 * thread ever runs on this instance.
 */
export const PLACEMENT_INSTANCE_ID = ProviderInstanceId.make("placement");
export const PLACEMENT_DRIVER_KIND = ProviderDriverKind.make("placement");

export function isPlacementPick(selection: { readonly instanceId: string } | null | undefined) {
  return selection?.instanceId === PLACEMENT_INSTANCE_ID;
}

export const PlacementProfileId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(40),
  Schema.makeFilter((value) =>
    /^[a-z0-9][a-z0-9-]*$/.test(value)
      ? true
      : "A placement profile id uses lowercase letters, digits and dashes.",
  ),
);
export type PlacementProfileId = typeof PlacementProfileId.Type;

export const PlacementEntry = Schema.Struct({
  selection: ModelSelection,
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * The share of the weekly window, in percent, that one fully used session (5-hour) window
   * costs on this account. Without it the weekly rule assumes 100, so it prefers the account
   * only in its last few sessions before the weekly reset.
   */
  sessionShareOfWeekly: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0.1, maximum: 100 })),
  ),
});
export type PlacementEntry = typeof PlacementEntry.Type;

/** Another profile in the list: its accounts are tried at this place, in its own order. */
export const PlacementProfileEntry = Schema.Struct({
  profile: PlacementProfileId,
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type PlacementProfileEntry = typeof PlacementProfileEntry.Type;

export function isPlacementProfileEntry(
  entry: PlacementEntry | PlacementProfileEntry,
): entry is PlacementProfileEntry {
  return "profile" in entry;
}

export const PlacementProfile = Schema.Struct({
  label: TrimmedNonEmptyString,
  /** Accounts and other profiles, in order of preference. */
  entries: Schema.Array(Schema.Union([PlacementEntry, PlacementProfileEntry])),
});
export type PlacementProfile = typeof PlacementProfile.Type;

/** A profile with the profiles it lists replaced by their accounts. */
export interface ResolvedPlacementProfile {
  readonly label: string;
  readonly entries: ReadonlyArray<PlacementEntry>;
}

export const PlacementActiveHours = Schema.Struct({
  /** Local hour the day's work starts, 0–23. */
  start: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 })),
  /** Local hour it ends, 1–24; an end before the start spans midnight. */
  end: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
});
export type PlacementActiveHours = typeof PlacementActiveHours.Type;

export const PlacementPolicy = Schema.Struct({
  /** A thread moves off an account once a window that limits its model reaches this percent. */
  switchAtPercent: Schema.Number.check(Schema.isBetween({ minimum: 50, maximum: 100 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(95)),
  ),
  /**
   * An account goes first, ahead of the profile's order, once its remaining weekly allowance
   * needs all but this many of the session windows left before the weekly reset.
   */
  weeklySlackSessions: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 20 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(3)),
  ),
  /**
   * At most this many session windows of weekly slack, and placement moves running threads onto
   * the account; a thread that hits a limit then moves at once instead of waiting for a near reset.
   * Absent: DEFAULT_WEEKLY_MOVE_SLACK_SESSIONS.
   */
  weeklyMoveSlackSessions: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 20 })),
  ),
  /** Hours in which session windows count as usable for the weekly rule. Absent: every hour. */
  activeHours: Schema.optional(PlacementActiveHours),
});
export type PlacementPolicy = typeof PlacementPolicy.Type;

export const DEFAULT_WEEKLY_MOVE_SLACK_SESSIONS = 1.5;

export const DEFAULT_PLACEMENT_POLICY: PlacementPolicy = {
  switchAtPercent: 95,
  weeklySlackSessions: 3,
};

export const PlacementProfiles = Schema.Record(PlacementProfileId, PlacementProfile);
export type PlacementProfiles = typeof PlacementProfiles.Type;

export const MAX_PLACEMENT_MINIMUM_PERCENT = 99;

const PlacementMinimumPercent = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_PLACEMENT_MINIMUM_PERCENT }),
);

/** What every profile keeps to on one account. A model picked outside a profile ignores it. */
export const PlacementRule = Schema.Struct({
  /** Percent of the session (5-hour) window profiles leave unused. */
  minSessionPercent: Schema.optionalKey(PlacementMinimumPercent),
  /** Percent of the weekly window profiles leave unused. */
  minWeeklyPercent: Schema.optionalKey(PlacementMinimumPercent),
  /** Percent of a prepaid API credit profiles leave unspent. */
  minCreditPercent: Schema.optionalKey(PlacementMinimumPercent),
  /** Redeem a banked reset once the weekly window of a profile's model is spent, or before it expires. */
  useBankedResets: Schema.optionalKey(Schema.Boolean),
  /** Start the next session (5-hour) window as soon as one ends, instead of at the next real work. */
  autoStartSession: Schema.optionalKey(Schema.Boolean),
});
export type PlacementRule = typeof PlacementRule.Type;

/** Rules by account, as `placementAccountKey` names it. */
export const PlacementRules = Schema.Record(TrimmedNonEmptyString, PlacementRule);
export type PlacementRules = typeof PlacementRules.Type;

/** A profile's turn did not start because its account is at the minimum its rule keeps. */
export const PLACEMENT_MINIMUM_FAILURE_CODE = "placement_minimum";

/** The first loop of profiles that include each other, as ids from its start back to it; null when none. */
export function placementProfileCycle(
  profiles: Readonly<Record<string, Pick<PlacementProfile, "entries">>>,
): ReadonlyArray<string> | null {
  const done = new Set<string>();
  const path: string[] = [];
  const visit = (id: string): ReadonlyArray<string> | null => {
    const start = path.indexOf(id);
    if (start !== -1) return [...path.slice(start), id];
    if (done.has(id) || profiles[id] === undefined) return null;
    path.push(id);
    for (const entry of profiles[id].entries) {
      if (!isPlacementProfileEntry(entry)) continue;
      const cycle = visit(entry.profile);
      if (cycle !== null) return cycle;
    }
    path.pop();
    done.add(id);
    return null;
  };
  for (const id of Object.keys(profiles)) {
    const cycle = visit(id);
    if (cycle !== null) return cycle;
  }
  return null;
}

/** Profiles as a client may save them: no profile may include itself, directly or through others. */
export const PlacementProfilesUpdate = PlacementProfiles.check(
  Schema.makeFilter((profiles) => {
    const cycle = placementProfileCycle(profiles);
    return cycle === null
      ? true
      : `Placement profiles cannot include each other in a loop: ${cycle.join(" → ")}.`;
  }),
);

/**
 * An account that cannot take work until `until`: a provider refused a run on it, or its usage
 * readings show it spent. Linked environments share these so none of them starts work there.
 */
export const PlacementCooldown = Schema.Struct({
  /** The provider instance and account, as `placementCooldownKey` forms it. */
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  until: Schema.DateTimeUtc,
  /** The provider named no reset, so `until` is a guess that nothing should wait on. */
  guessed: Schema.optionalKey(Schema.Boolean),
});
export type PlacementCooldown = typeof PlacementCooldown.Type;

/** The most cooldowns one exchange carries. */
export const MAX_PLACEMENT_COOLDOWNS_PER_EXCHANGE = 500;

/**
 * A 5-hour window this server starts with a request of its own, until its usage shows the window
 * running. Linked environments share these so that only one of them sends that request.
 */
export const PlacementWindowStart = Schema.Struct({
  /** The login and window, as `placementWindow` forms them. */
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** The login's workspace, where a server knows it: two that differ are two accounts. */
  workspace: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  until: Schema.DateTimeUtc,
  /** The server that has not decided yet; of several, the lowest id sends the request. */
  claimedBy: Schema.optionalKey(EnvironmentId),
});
export type PlacementWindowStart = typeof PlacementWindowStart.Type;

/** What linked environments exchange over `/api/peer-link/placement-cooldowns`, each way. */
export const PlacementCooldownExchange = Schema.Struct({
  cooldowns: Schema.Array(PlacementCooldown).check(
    Schema.isMaxLength(MAX_PLACEMENT_COOLDOWNS_PER_EXCHANGE),
  ),
  /** Absent from servers that do not share them. */
  windowStarts: Schema.optionalKey(
    Schema.Array(PlacementWindowStart).check(
      Schema.isMaxLength(MAX_PLACEMENT_COOLDOWNS_PER_EXCHANGE),
    ),
  ),
});
export type PlacementCooldownExchange = typeof PlacementCooldownExchange.Type;
