import * as Schema from "effect/Schema";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { BotId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { TruSphereClientSessionId, TruSphereProfileClaims } from "./trusphere.ts";

/**
 * Team Relay (Labs): the org's self-hosted Nostr relay. This server holds the device key and
 * signs the relay's NIP-86 admin calls with it; clients never see the private key.
 */
export const TeamRelayOrgRole = Schema.Literals([
  "super_admin",
  "admin",
  "member",
  "multi_channel_guest",
  "single_channel_guest",
]);
export type TeamRelayOrgRole = typeof TeamRelayOrgRole.Type;

const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const TeamRelayIdentity = Schema.Struct({
  personId: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  orgRole: TeamRelayOrgRole,
});
export type TeamRelayIdentity = typeof TeamRelayIdentity.Type;

/** What the relay says this key's person may do beyond their role (`teamrelay.mypermissions`). */
export const TeamRelayPermissions = Schema.Struct({
  confidentialMode: Schema.Boolean,
  complianceOfficer: Schema.Boolean,
  /** How this person invites: directly, by asking an Admin, or not at all. */
  invites: Schema.Literals(["add", "request", "none"]),
});
export type TeamRelayPermissions = typeof TeamRelayPermissions.Type;

/**
 * Why this server couldn't bind for TruSphere. `refused` carries TruSphere's HTTP status and its
 * fixed error code; nothing here is ever a token.
 */
export const TruSphereBindingFailure = Schema.Struct({
  reason: Schema.Literals(["refused", "unreachable", "no-trusphere-url", "no-relay-key", "failed"]),
  status: Schema.optionalKey(Schema.Int),
  code: Schema.optionalKey(Schema.String),
  /** `relay`: the relay, asked to vouch for this key, refused or couldn't be reached. */
  step: Schema.optionalKey(Schema.Literals(["relay"])),
});
export type TruSphereBindingFailure = typeof TruSphereBindingFailure.Type;

/**
 * This server's binding for TruSphere, which signed calls to it need. `key-changed` and
 * `trusphere-changed`: a binding exists but for another relay key or TruSphere URL.
 */
export const TruSphereBindingStatus = Schema.Struct({
  state: Schema.Literals(["bound", "not-bound", "expired", "key-changed", "trusphere-changed"]),
  /** Epoch milliseconds; null without a binding. */
  expiresAt: Schema.NullOr(Schema.Number),
  /** The last bind attempt's failure since this server started; cleared by a bind that works. */
  lastFailure: Schema.NullOr(TruSphereBindingFailure),
  /** How the binding was made: a Google sign-in, or the relay vouching for this key. */
  source: Schema.optionalKey(Schema.Literals(["google", "relay"])),
});
export type TruSphereBindingStatus = typeof TruSphereBindingStatus.Type;

/**
 * Connecting to TruSphere with the relay vouching for this key. `connected: false` means relay
 * trust isn't available here, and the client goes on with the Google sign-in.
 */
export const TeamRelayTruSphereConnect = Schema.Struct({ connected: Schema.Boolean });
export type TeamRelayTruSphereConnect = typeof TeamRelayTruSphereConnect.Type;

export const TeamRelayStatus = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  /** This server's key for the relay; null until a URL is set. */
  pubkey: Schema.NullOr(Pubkey),
  /**
   * not-configured: no URL. unbound: the relay doesn't know this key yet (an admin binds it).
   * connected: the key belongs to `identity`. unreachable: the relay couldn't be asked.
   */
  state: Schema.Literals(["not-configured", "unbound", "connected", "unreachable"]),
  identity: Schema.NullOr(TeamRelayIdentity),
  detail: Schema.NullOr(Schema.String),
  /** Null unless connected, or when the relay doesn't answer `teamrelay.mypermissions`. */
  permissions: Schema.NullOr(TeamRelayPermissions),
  /**
   * The Google ID token nonces for this key: `bind` for `/auth/google`, `stepUp` for a
   * compliance session. Null until there is a key.
   */
  googleNonces: Schema.NullOr(Schema.Struct({ bind: Schema.String, stepUp: Schema.String })),
  /**
   * The compliance session this key opened, while it lasts. The optional fields bind it to
   * the officer and the client that stepped up; older servers send only `expiresAt`.
   */
  complianceSession: Schema.NullOr(
    Schema.Struct({
      expiresAt: Schema.String,
      sessionId: Schema.optionalKey(Schema.String),
      officerPersonId: Schema.optionalKey(Schema.String),
      pubkey: Schema.optionalKey(Pubkey),
      clientSessionId: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Absent from servers without a TruSphere binding. */
  truSphereBinding: Schema.optionalKey(TruSphereBindingStatus),
});
export type TeamRelayStatus = typeof TeamRelayStatus.Type;

/**
 * How a client starts a TruSphere sign-in. `loopback` (the default, and all older clients send)
 * has TruSphere post back to this server, so the browser must run on this server's machine.
 * `https_code` works from anywhere: TruSphere's page hands the person a one-use code, which the
 * client brings back over its own connection with `completeTruSphereSignIn`.
 */
export const TeamRelayTruSphereSignInStart = Schema.Struct({
  transport: Schema.optionalKey(Schema.Literals(["loopback", "https_code"])),
  /** Required for `https_code`: only this client can complete or cancel the sign-in. */
  clientSessionId: Schema.optionalKey(TruSphereClientSessionId),
  /**
   * Connects this server to TruSphere only: the sign-in renews the TruSphere binding and leaves
   * the relay sign-in as it is.
   */
  truSphereOnly: Schema.optionalKey(Schema.Boolean),
});
export type TeamRelayTruSphereSignInStart = typeof TeamRelayTruSphereSignInStart.Type;

/**
 * A started TruSphere sign-in: the page to open in the system browser, and the state that names
 * it for completing or cancelling. Older servers send only `url`.
 */
export const TeamRelayTruSphereSignIn = Schema.Struct({
  url: Schema.String,
  state: Schema.optionalKey(Schema.String),
});
export type TeamRelayTruSphereSignIn = typeof TeamRelayTruSphereSignIn.Type;

/** The one-use code TruSphere's page showed, brought back by the client that started it. */
export const TeamRelayTruSphereSignInComplete = Schema.Struct({
  state: TrimmedNonEmptyString,
  code: TrimmedNonEmptyString,
  clientSessionId: TruSphereClientSessionId,
});
export type TeamRelayTruSphereSignInComplete = typeof TeamRelayTruSphereSignInComplete.Type;

/** The key is bound. The claims only hint at a first-run focus; they grant nothing. */
export const TeamRelayTruSphereSignInCompleted = Schema.Struct({
  claims: Schema.NullOr(TruSphereProfileClaims),
});
export type TeamRelayTruSphereSignInCompleted = typeof TeamRelayTruSphereSignInCompleted.Type;

/** Stops a started sign-in; a late callback or code for it is refused. */
export const TeamRelayTruSphereSignInCancel = Schema.Struct({
  state: TrimmedNonEmptyString,
  clientSessionId: TruSphereClientSessionId,
});
export type TeamRelayTruSphereSignInCancel = typeof TeamRelayTruSphereSignInCancel.Type;

/** Where TruSphere posts a finished sign-in; only a browser on this server's machine reaches it. */
export const TEAM_RELAY_TRUSPHERE_RETURN_PATH = "/api/team-relay/trusphere-return";

export const TeamRelayPerson = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  orgRole: TeamRelayOrgRole,
  status: Schema.Literals(["active", "deactivated"]),
  guestExpiresAt: Schema.NullOr(Schema.String),
  keys: Schema.Array(
    Schema.Struct({
      pubkey: Pubkey,
      addedAt: Schema.String,
      revokedAt: Schema.NullOr(Schema.String),
    }),
  ),
});
export type TeamRelayPerson = typeof TeamRelayPerson.Type;

export const TeamRelayPeople = Schema.Array(TeamRelayPerson);

/**
 * `teamrelay.resolvekey`, as a bot's host asks it: the active person holding a key. `email`
 * names the asker at a bot's OAuth gateway; a relay that leaves it out fails gateway turns.
 */
export const TeamRelayResolvedKey = Schema.Struct({
  personId: Schema.String,
  displayName: Schema.String,
  pubkeys: Schema.Array(Pubkey),
  email: Schema.optionalKey(Schema.String),
});
export type TeamRelayResolvedKey = typeof TeamRelayResolvedKey.Type;

/** A bot on the relay, as `teamrelay.listbots` reports it (team-relay docs/bots.md). */
export const TeamRelayBot = Schema.Struct({
  pubkey: Pubkey,
  id: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["personal", "team"]),
  ownerId: Schema.String,
  /** The T3 host's pubkey the bot runs on. */
  host: Schema.String,
  registeredAt: Schema.String,
  approvedAt: Schema.NullOr(Schema.String),
  approvedBy: Schema.NullOr(Schema.String),
  disabledAt: Schema.NullOr(Schema.String),
  disabledBy: Schema.NullOr(Schema.String),
});
export type TeamRelayBot = typeof TeamRelayBot.Type;

/** Admins see every bot; anyone else their own bots and live team bots. */
export const TeamRelayBots = Schema.Array(TeamRelayBot);

/** Disabled wins; a team bot nobody approved yet is pending; the rest are live. */
export const teamRelayBotState = (bot: TeamRelayBot): "live" | "pending" | "disabled" =>
  bot.disabledAt !== null
    ? "disabled"
    : bot.kind === "team" && bot.approvedAt === null
      ? "pending"
      : "live";

export const TeamRelayThreadShareLevel = Schema.Literals([
  "view",
  "comment",
  "suggest",
  "prompt",
  "full",
]);
export type TeamRelayThreadShareLevel = typeof TeamRelayThreadShareLevel.Type;

export const TeamRelayOrgSettings = Schema.Struct({
  membersCanCreateChannels: Schema.Boolean,
  /** False makes a Member's invites requests an Admin decides. */
  membersCanInvite: Schema.Boolean,
  guestsEnabled: Schema.Boolean,
  confidentialModeEnabled: Schema.Boolean,
  threadShareCaps: Schema.Record(TeamRelayOrgRole, TeamRelayThreadShareLevel),
});
export type TeamRelayOrgSettings = typeof TeamRelayOrgSettings.Type;

export const TeamRelayOrgSettingsPatch = Schema.Struct({
  membersCanCreateChannels: Schema.optionalKey(Schema.Boolean),
  membersCanInvite: Schema.optionalKey(Schema.Boolean),
  guestsEnabled: Schema.optionalKey(Schema.Boolean),
  confidentialModeEnabled: Schema.optionalKey(Schema.Boolean),
  threadShareCaps: Schema.optionalKey(
    Schema.Struct({
      super_admin: Schema.optionalKey(TeamRelayThreadShareLevel),
      admin: Schema.optionalKey(TeamRelayThreadShareLevel),
      member: Schema.optionalKey(TeamRelayThreadShareLevel),
      multi_channel_guest: Schema.optionalKey(TeamRelayThreadShareLevel),
      single_channel_guest: Schema.optionalKey(TeamRelayThreadShareLevel),
    }),
  ),
});
export type TeamRelayOrgSettingsPatch = typeof TeamRelayOrgSettingsPatch.Type;

export const TeamRelayGroup = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.String,
  memberIds: Schema.Array(Schema.String),
});
export type TeamRelayGroup = typeof TeamRelayGroup.Type;

export const TeamRelayGrantSubjectType = Schema.Literals(["person", "group"]);
export type TeamRelayGrantSubjectType = typeof TeamRelayGrantSubjectType.Type;

/** Open grants; `grantedBy` is a person id, or `cli:<operator>`. */
export const TeamRelayGrants = Schema.Struct({
  confidential: Schema.Array(
    Schema.Struct({
      subjectType: TeamRelayGrantSubjectType,
      subjectId: Schema.String,
      grantedBy: Schema.String,
      grantedAt: Schema.String,
    }),
  ),
  compliance: Schema.Array(
    Schema.Struct({ personId: Schema.String, grantedBy: Schema.String, grantedAt: Schema.String }),
  ),
});
export type TeamRelayGrants = typeof TeamRelayGrants.Type;

export const TeamRelayInviteRequest = Schema.Struct({
  id: Schema.String,
  requestedBy: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  orgRole: TeamRelayOrgRole,
  guestExpiresAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type TeamRelayInviteRequest = typeof TeamRelayInviteRequest.Type;

export const TeamRelayRetentionScope = Schema.Literals(["org", "channel_kind", "channel"]);
export type TeamRelayRetentionScope = typeof TeamRelayRetentionScope.Type;

export const TeamRelayChannelKind = Schema.Literals(["public", "private", "dm", "t3_thread"]);
export type TeamRelayChannelKind = typeof TeamRelayChannelKind.Type;

/**
 * A retention rule as the relay lists it, for display only. The org keeps everything forever,
 * so The Hub never writes a finite `keepDays`; a finite one is a legacy rule to supersede.
 * `target` is empty for the org.
 */
export const TeamRelayRetentionPolicy = Schema.Struct({
  scope: TeamRelayRetentionScope,
  target: Schema.String,
  keepDays: Schema.NullOr(Schema.Number),
  setBy: Schema.String,
  setAt: Schema.String,
});
export type TeamRelayRetentionPolicy = typeof TeamRelayRetentionPolicy.Type;

/** The org's retention, read-only: keep forever is the only mode. */
export const TeamRelayRetentionStatus = Schema.Struct({
  mode: Schema.Literal("keep_forever"),
  /** When the audited migration superseded finite legacy rules; null if there were none. */
  legacyRulesSupersededAt: Schema.NullOr(Schema.String),
});
export type TeamRelayRetentionStatus = typeof TeamRelayRetentionStatus.Type;

export const TeamRelayShareSubjectType = Schema.Literals(["person", "group", "channel"]);
export type TeamRelayShareSubjectType = typeof TeamRelayShareSubjectType.Type;

/** An open full-access share: Admins see every one, since full access runs code on the owner's machine. */
export const TeamRelayFullAccessShare = Schema.Struct({
  thread: Schema.String,
  ownerId: Schema.String,
  subjectType: TeamRelayShareSubjectType,
  subjectId: Schema.String,
  grantedBy: Schema.String,
  grantedAt: Schema.String,
});
export type TeamRelayFullAccessShare = typeof TeamRelayFullAccessShare.Type;

/** Everything a relay Admin sees in org admin, read in one go. */
export const TeamRelayOrg = Schema.Struct({
  settings: TeamRelayOrgSettings,
  groups: Schema.Array(TeamRelayGroup),
  grants: TeamRelayGrants,
  inviteRequests: Schema.Array(TeamRelayInviteRequest),
  retention: Schema.Array(TeamRelayRetentionPolicy),
  fullAccessShares: Schema.Array(TeamRelayFullAccessShare),
  retentionPolicy: Schema.optionalKey(TeamRelayRetentionStatus),
});
export type TeamRelayOrg = typeof TeamRelayOrg.Type;

/** Dates are ISO 8601 date-times on the relay's `received_at`. */
export const TeamRelayHoldSpec = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  name: Schema.optionalKey(Schema.String),
  custodians: Schema.optionalKey(Schema.Array(Schema.String)),
  channels: Schema.optionalKey(Schema.Array(Schema.String)),
  query: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
});
export type TeamRelayHoldSpec = typeof TeamRelayHoldSpec.Type;

/** One version of a legal hold. Holds are never edited; each change is a new version. */
export const TeamRelayHold = Schema.Struct({
  id: Schema.String,
  version: Schema.Number,
  caseId: Schema.String,
  name: Schema.String,
  custodians: Schema.Array(Schema.String),
  channels: Schema.Array(Schema.String),
  query: Schema.NullOr(Schema.String),
  from: Schema.NullOr(Schema.String),
  to: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "released"]),
  createdBy: Schema.String,
  createdAt: Schema.String,
});
export type TeamRelayHold = typeof TeamRelayHold.Type;

export const TeamRelayHolds = Schema.Array(TeamRelayHold);

export const TeamRelaySearchFilters = Schema.Struct({
  custodians: Schema.optionalKey(Schema.Array(Schema.String)),
  channels: Schema.optionalKey(Schema.Array(Schema.String)),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
  kinds: Schema.optionalKey(Schema.Array(Schema.Number)),
  text: Schema.optionalKey(Schema.String),
});
export type TeamRelaySearchFilters = typeof TeamRelaySearchFilters.Type;

/** A stored event as compliance search returns it, deleted and replaced versions included. */
export const TeamRelayFoundEvent = Schema.Struct({
  event: Schema.Struct({
    id: Schema.String,
    pubkey: Schema.String,
    created_at: Schema.Number,
    kind: Schema.Number,
    tags: Schema.Array(Schema.Array(Schema.String)),
    content: Schema.String,
    sig: Schema.String,
  }),
  receivedAt: Schema.String,
  hiddenAt: Schema.NullOr(Schema.String),
  supersededBy: Schema.NullOr(Schema.String),
  channel: Schema.NullOr(
    Schema.Struct({ id: Schema.String, groupId: Schema.String, kind: Schema.String }),
  ),
});
export type TeamRelayFoundEvent = typeof TeamRelayFoundEvent.Type;

/** A case export: the manifest's SHA-256 and each file, base64. */
export const TeamRelayExport = Schema.Struct({
  manifestSha256: Schema.String,
  events: Schema.Number,
  files: Schema.Record(Schema.String, Schema.String),
});
export type TeamRelayExport = typeof TeamRelayExport.Type;

/**
 * A compliance scope with server-side predicates the relay's plain filters lack. Kept apart
 * from `TeamRelaySearchFilters`, which goes to the relay as-is and refuses unknown keys.
 */
export const TeamRelayComplianceScope = Schema.Struct({
  filters: TeamRelaySearchFilters,
  conversationTypes: Schema.optionalKey(
    Schema.Array(Schema.Literals(["public", "private", "dm", "t3_thread", "confidential_dm"])),
  ),
  actorTypes: Schema.optionalKey(Schema.Array(Schema.Literals(["person", "bot", "guest"]))),
  /** Include every edit and the hidden originals, not just each message's latest version. */
  includeVersions: Schema.optionalKey(Schema.Boolean),
  caseId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type TeamRelayComplianceScope = typeof TeamRelayComplianceScope.Type;

/** What a scope would cover, in plain words and numbers, before anything is searched or exported. */
export const TeamRelayComplianceScopeEstimate = Schema.Struct({
  summary: Schema.String,
  messages: Schema.Int,
  files: Schema.Int,
  bytes: Schema.Number,
  /** Confidential DMs count as metadata only: the relay can't read their content. */
  confidentialMetadataOnly: Schema.Int,
});
export type TeamRelayComplianceScopeEstimate = typeof TeamRelayComplianceScopeEstimate.Type;

/** An export too big for one answer, built in signed parts. */
export const TeamRelayComplianceLargeExportJob = Schema.Struct({
  id: Schema.String,
  caseId: Schema.String,
  state: Schema.Literals([
    "queued",
    "building",
    "ready",
    "disabled",
    "interrupted",
    "expired",
    "verification_failed",
  ]),
  parts: Schema.Array(
    Schema.Struct({ index: Schema.Int, sha256: Schema.String, bytes: Schema.Number }),
  ),
  /** The relay's signature over the part manifest; null until `ready`. */
  manifestSig: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  detail: Schema.optionalKey(Schema.String),
});
export type TeamRelayComplianceLargeExportJob = typeof TeamRelayComplianceLargeExportJob.Type;

/** Compliance calls that answer with data. Each needs an open compliance session. */
export const TeamRelayComplianceAction = Schema.Union([
  Schema.TaggedStruct("holdHistory", { holdId: Schema.String }),
  Schema.TaggedStruct("search", { filters: TeamRelaySearchFilters }),
  Schema.TaggedStruct("export", { caseId: TrimmedNonEmptyString, filters: TeamRelaySearchFilters }),
  /** A new hold version, only if `expectedVersion` is still the latest. */
  Schema.TaggedStruct("updateHold", {
    holdId: Schema.String,
    expectedVersion: Schema.Int,
    hold: TeamRelayHoldSpec,
  }),
  Schema.TaggedStruct("searchScope", {
    scope: TeamRelayComplianceScope,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
  }),
  Schema.TaggedStruct("estimateScope", { scope: TeamRelayComplianceScope }),
  Schema.TaggedStruct("startLargeExport", {
    caseId: TrimmedNonEmptyString,
    scope: TeamRelayComplianceScope,
  }),
  Schema.TaggedStruct("largeExportStatus", { jobId: Schema.String }),
]);
export type TeamRelayComplianceAction = typeof TeamRelayComplianceAction.Type;

export const TeamRelayComplianceResult = Schema.Union([
  Schema.TaggedStruct("holdHistory", { versions: TeamRelayHolds }),
  Schema.TaggedStruct("search", { events: Schema.Array(TeamRelayFoundEvent) }),
  Schema.TaggedStruct("export", { export: TeamRelayExport }),
  Schema.TaggedStruct("holdUpdated", { hold: TeamRelayHold }),
  /** Someone changed the hold first: compare with `latestHold`, then retry or cancel. */
  Schema.TaggedStruct("holdConflict", { latestHold: TeamRelayHold }),
  Schema.TaggedStruct("estimateScope", { estimate: TeamRelayComplianceScopeEstimate }),
  Schema.TaggedStruct("largeExport", { job: TeamRelayComplianceLargeExportJob }),
]);
export type TeamRelayComplianceResult = typeof TeamRelayComplianceResult.Type;

const InviteFields = {
  email: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  orgRole: TeamRelayOrgRole,
  guestExpiresAt: Schema.optionalKey(Schema.String),
};

export const TeamRelayAdminAction = Schema.Union([
  Schema.TaggedStruct("addPerson", InviteFields),
  Schema.TaggedStruct("setRole", { personId: Schema.String, orgRole: TeamRelayOrgRole }),
  Schema.TaggedStruct("deactivate", { personId: Schema.String }),
  Schema.TaggedStruct("reactivate", { personId: Schema.String }),
  Schema.TaggedStruct("addKey", { personId: Schema.String, pubkey: Pubkey }),
  Schema.TaggedStruct("revokeKey", { pubkey: Pubkey, reason: Schema.optionalKey(Schema.String) }),
  /** Binds this server's key with a Google ID token whose nonce is `googleNonces.bind`. */
  Schema.TaggedStruct("bindGoogle", { idToken: TrimmedNonEmptyString }),
  Schema.TaggedStruct("requestInvite", InviteFields),
  Schema.TaggedStruct("decideInvite", {
    requestId: Schema.String,
    decision: Schema.Literals(["approve", "decline"]),
  }),
  Schema.TaggedStruct("setOrgSettings", { patch: TeamRelayOrgSettingsPatch }),
  Schema.TaggedStruct("createGroup", { name: TrimmedNonEmptyString }),
  Schema.TaggedStruct("archiveGroup", { groupId: Schema.String }),
  Schema.TaggedStruct("addGroupMember", { groupId: Schema.String, personId: Schema.String }),
  Schema.TaggedStruct("removeGroupMember", { groupId: Schema.String, personId: Schema.String }),
  Schema.TaggedStruct("grantConfidential", {
    subjectType: TeamRelayGrantSubjectType,
    subjectId: Schema.String,
  }),
  Schema.TaggedStruct("revokeConfidential", {
    subjectType: TeamRelayGrantSubjectType,
    subjectId: Schema.String,
  }),
  Schema.TaggedStruct("grantCompliance", { personId: Schema.String }),
  Schema.TaggedStruct("revokeCompliance", { personId: Schema.String }),
  /** Resets a rule to keep forever. Finite days are never sent: the org keeps everything. */
  Schema.TaggedStruct("setRetention", {
    scope: TeamRelayRetentionScope,
    target: Schema.String,
    keepDays: Schema.Null,
  }),
  /** Opens a compliance session with a Google ID token whose nonce is `googleNonces.stepUp`. */
  Schema.TaggedStruct("startComplianceSession", { idToken: TrimmedNonEmptyString }),
  Schema.TaggedStruct("endComplianceSession", {}),
  Schema.TaggedStruct("createHold", { hold: TeamRelayHoldSpec }),
  /** Final for this hold id. `reason` is required once the relay stores it. */
  Schema.TaggedStruct("releaseHold", {
    holdId: Schema.String,
    reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
  }),
  /** Team bots only. The relay has no reject: disabling a pending bot rejects it. */
  Schema.TaggedStruct("approveBot", { pubkey: Pubkey }),
  Schema.TaggedStruct("disableBot", { pubkey: Pubkey }),
  Schema.TaggedStruct("enableBot", { pubkey: Pubkey }),
]);
export type TeamRelayAdminAction = typeof TeamRelayAdminAction.Type;

export class TeamRelayError extends Schema.TaggedError<TeamRelayError>()(
  "TeamRelayError",
  {
    /**
     * disabled: the Labs flag is off. refused: the relay said no (detail says why). conflict: it
     * changed since the caller last saw it. too-large: it doesn't fit; make room first.
     */
    reason: Schema.Literals([
      "disabled",
      "not-configured",
      "refused",
      "unreachable",
      "failed",
      "conflict",
      "too-large",
    ]),
    detail: TrimmedNonEmptyString,
    status: Schema.optionalKey(Schema.Number),
  },
  // Not 502: Cloudflare, in front of T3 Connect, swaps an origin 502 for its own page.
  { httpApiStatus: 503 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(TeamRelayError)(this, { status: 503 });
  }

  override get message(): string {
    return `Team Relay: ${this.detail}`;
  }
}

export const PersonalSlackAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["status", "connect", "disconnect"]),
  }),
  Schema.Struct({
    action: Schema.Literal("setRoutineAccess"),
    botId: BotId,
    enabled: Schema.Boolean,
  }),
]);
export type PersonalSlackAction = typeof PersonalSlackAction.Type;

export const PersonalSlackStatus = Schema.Struct({
  connected: Schema.Boolean,
  slackTeamId: Schema.NullOr(Schema.String),
  slackUserId: Schema.NullOr(Schema.String),
  scopes: Schema.optionalKey(Schema.Array(Schema.String)),
  routineBotIds: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type PersonalSlackStatus = typeof PersonalSlackStatus.Type;

export const PersonalSlackRoutineAccessResult = Schema.Struct({
  routineBotIds: Schema.Array(Schema.String),
});
export type PersonalSlackRoutineAccessResult = typeof PersonalSlackRoutineAccessResult.Type;

export const PersonalSlackResult = Schema.Union([
  PersonalSlackStatus,
  Schema.Struct({ authorizeUrl: Schema.String }),
  PersonalSlackRoutineAccessResult,
]);
export type PersonalSlackResult = typeof PersonalSlackResult.Type;
