import * as Schema from "effect/Schema";

/**
 * People cards in Messaging: who someone is in the org, from TruSphere (flag
 * `trucode.people.cards`), on top of what the relay already knows. The server fetches and caches
 * them with its TruSphere binding; clients never hold a TruSphere credential.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const OptionalText = (max: number) => Schema.NullOr(Text(max));

/** The most cards one call asks TruSphere for; the server splits longer lists. */
export const TEAM_RELAY_PEOPLE_CARDS_BATCH = 100;
/** TruSphere's limits (profileValidation.ts LIMITS): a longer value is refused there. */
const TEAM_RELAY_PROFILE_LINKS_MAX = 5;
export const TEAM_RELAY_STATUS_TEXT_MAX = 100;
const TEAM_RELAY_ABOUT_ME_MAX = 500;

/** A custom status. `expiresAt` is an ISO time; a status past it reads as none. */
export const TeamRelayPersonStatus = Schema.Struct({
  emoji: Schema.NullOr(Text(32)),
  text: Text(TEAM_RELAY_STATUS_TEXT_MAX),
  expiresAt: Schema.NullOr(Schema.String),
  dnd: Schema.Boolean,
});
export type TeamRelayPersonStatus = typeof TeamRelayPersonStatus.Type;

export const TeamRelayProfileLink = Schema.Struct({
  label: Text(40),
  /** https only; TruSphere validates, clients still check before linking. */
  url: Text(500),
});
export type TeamRelayProfileLink = typeof TeamRelayProfileLink.Type;

export const TeamRelayPersonRef = Schema.Struct({
  name: Schema.String,
  title: Schema.NullOr(Schema.String),
  /** Their key when they use Messaging, so a card can open theirs. */
  pubkey: Schema.NullOr(Pubkey),
});
export type TeamRelayPersonRef = typeof TeamRelayPersonRef.Type;

export const TeamRelayPersonCard = Schema.Struct({
  pubkey: Pubkey,
  name: Schema.String,
  preferredName: Schema.NullOr(Schema.String),
  pronouns: Schema.NullOr(Schema.String),
  pronunciation: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  department: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  manager: Schema.NullOr(TeamRelayPersonRef),
  /** IANA zone, e.g. America/Detroit. */
  timeZone: Schema.NullOr(Schema.String),
  /** A short-lived signed photo link. */
  avatarUrl: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  workPhone: Schema.NullOr(Schema.String),
  /** Only present when the person shares it. */
  mobilePhone: Schema.NullOr(Schema.String),
  /** ISO date. */
  hireDate: Schema.NullOr(Schema.String),
  location: Schema.NullOr(Schema.String),
  aboutMe: Schema.NullOr(Schema.String),
  links: Schema.Array(TeamRelayProfileLink),
  directReportsCount: Schema.Number,
  status: Schema.NullOr(TeamRelayPersonStatus),
});
export type TeamRelayPersonCard = typeof TeamRelayPersonCard.Type;

export const TeamRelayPersonProfile = Schema.Struct({
  ...TeamRelayPersonCard.fields,
  /** Nearest first, up to three levels. */
  managerChain: Schema.Array(TeamRelayPersonRef),
  directReports: Schema.Array(TeamRelayPersonRef),
  departments: Schema.Array(Schema.Struct({ name: Schema.String })),
  /** Only when TruSphere lets the reader see this person's assets and tickets. */
  work: Schema.optionalKey(
    Schema.Struct({ assignedAssets: Schema.Number, openRequestedTickets: Schema.Number }),
  ),
});
export type TeamRelayPersonProfile = typeof TeamRelayPersonProfile.Type;

/**
 * Where people data came from. `relay-only` means no TruSphere data this time: not connected,
 * the flag is off for this person, or TruSphere is unreachable with nothing cached.
 */
export const TeamRelayPeopleSource = Schema.Literals(["trusphere", "relay-only"]);
export type TeamRelayPeopleSource = typeof TeamRelayPeopleSource.Type;

export const TeamRelayPersonCardsInput = Schema.Struct({
  pubkeys: Schema.Array(Pubkey).check(Schema.isMaxLength(1000)),
});
export const TeamRelayPersonCards = Schema.Struct({
  source: TeamRelayPeopleSource,
  /** Only the people TruSphere knows; others keep their relay-only card. */
  cards: Schema.Array(TeamRelayPersonCard),
});
export type TeamRelayPersonCards = typeof TeamRelayPersonCards.Type;

export const TeamRelayPersonProfileInput = Schema.Struct({ pubkey: Pubkey });
export const TeamRelayPersonProfileResult = Schema.Struct({
  source: TeamRelayPeopleSource,
  profile: Schema.NullOr(TeamRelayPersonProfile),
});
export type TeamRelayPersonProfileResult = typeof TeamRelayPersonProfileResult.Type;

/** The fields a person edits on their own profile. */
export const TeamRelayMyProfile = Schema.Struct({
  pronouns: OptionalText(40),
  pronunciation: OptionalText(100),
  aboutMe: OptionalText(TEAM_RELAY_ABOUT_ME_MAX),
  links: Schema.Array(TeamRelayProfileLink).check(Schema.isMaxLength(TEAM_RELAY_PROFILE_LINKS_MAX)),
  timeZone: OptionalText(64),
  showMobile: Schema.Boolean,
  status: Schema.NullOr(TeamRelayPersonStatus),
});
export type TeamRelayMyProfile = typeof TeamRelayMyProfile.Type;

export const TeamRelayMyProfileResult = Schema.Struct({
  source: TeamRelayPeopleSource,
  profile: Schema.NullOr(TeamRelayMyProfile),
});
export type TeamRelayMyProfileResult = typeof TeamRelayMyProfileResult.Type;

/** Only the fields given change; `status: null` clears the status. */
export const TeamRelayMyProfilePatch = Schema.Struct({
  pronouns: Schema.optionalKey(TeamRelayMyProfile.fields.pronouns),
  pronunciation: Schema.optionalKey(TeamRelayMyProfile.fields.pronunciation),
  aboutMe: Schema.optionalKey(TeamRelayMyProfile.fields.aboutMe),
  links: Schema.optionalKey(TeamRelayMyProfile.fields.links),
  timeZone: Schema.optionalKey(TeamRelayMyProfile.fields.timeZone),
  showMobile: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(Schema.NullOr(TeamRelayPersonStatus)),
});
export type TeamRelayMyProfilePatch = typeof TeamRelayMyProfilePatch.Type;

/** A status that has passed its `expiresAt` reads as none. */
export const liveTeamRelayStatus = (
  status: TeamRelayPersonStatus | null | undefined,
  now: number,
): TeamRelayPersonStatus | null => {
  if (!status) return null;
  if (status.expiresAt === null) return status;
  const until = Date.parse(status.expiresAt);
  return Number.isFinite(until) && until > now ? status : null;
};
