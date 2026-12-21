import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Bot Computers: a Google Cloud Compute Engine VM per bot, created and run by TruSphere
 * (`/api/v1/bots/:id/computer`). The Hub only reads status, asks for actions and opens the
 * noVNC viewer through TruSphere's proxy. Times are milliseconds since the epoch.
 */
export const BotComputerState = Schema.Literals([
  "none",
  "making",
  "asleep",
  "waking",
  "awake",
  "enrollment_failed",
  /** Not answering. Never destroys the disk on its own: retry wake or restart first. */
  "unreachable",
  "disk_failed",
  "deleting",
  /** GCP did not confirm the delete; nothing new is made until a retry succeeds. */
  "cleanup_failed",
]);
export type BotComputerState = typeof BotComputerState.Type;

/** Who may watch or control: the bot's owners (the default), named people, or every user. */
export const BotComputerAudience = Schema.Struct({
  who: Schema.Literals(["owners", "people", "users"]),
  /** Person ids; only read when `who` is `people`. */
  people: Schema.Array(Schema.String),
});
export type BotComputerAudience = typeof BotComputerAudience.Type;

export const BotComputerAccess = Schema.Struct({
  watch: BotComputerAudience,
  control: BotComputerAudience,
  /** Org admins can always watch and take over; the UI says so wherever access is shown. */
  adminOverrideDisclosed: Schema.Boolean,
});
export type BotComputerAccess = typeof BotComputerAccess.Type;

export const DEFAULT_BOT_COMPUTER_ACCESS: BotComputerAccess = {
  watch: { who: "owners", people: [] },
  control: { who: "owners", people: [] },
  adminOverrideDisclosed: true,
};

/**
 * The control lease. One TruSphere authority hands it out per viewer; every input frame,
 * renewal and release names `(leaseId, generation)`, and an admin takeover bumps
 * `generation`, so a stale holder's input is refused.
 */
export const BotComputerLease = Schema.Struct({
  leaseId: TrimmedNonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  holderPersonId: Schema.String,
  holderName: Schema.String,
  /** Private setup: other viewers are blanked, bot GUI input paused, new viewers held. */
  privateSetupMode: Schema.Boolean,
  until: Schema.Number,
});
export type BotComputerLease = typeof BotComputerLease.Type;

/** Renew every 10s; a lease not renewed for 30s ends. */
export const BOT_COMPUTER_LEASE_HEARTBEAT_MS = 10_000;
export const BOT_COMPUTER_LEASE_TTL_MS = 30_000;

export const BotComputerCodingRunPhase = Schema.Literals([
  "queued",
  "cloning",
  "running",
  "testing",
  "opening_pr",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);
export type BotComputerCodingRunPhase = typeof BotComputerCodingRunPhase.Type;

/** A coding task the bot runs on its computer, ending in a pull request. */
export const BotCodingRun = Schema.Struct({
  runId: TrimmedNonEmptyString,
  botId: Schema.String,
  repo: Schema.String,
  baseBranch: Schema.String,
  requesterPersonId: Schema.String,
  /** The conversation that asked, where the run's card is posted. */
  initiatingConversationKey: Schema.NullOr(Schema.String),
  phase: BotComputerCodingRunPhase,
  queuePosition: Schema.optionalKey(Schema.Int),
  prUrl: Schema.NullOr(Schema.String),
  timeoutAt: Schema.Number,
  error: Schema.NullOr(Schema.String),
});
export type BotCodingRun = typeof BotCodingRun.Type;

export const BotComputerStatus = Schema.Struct({
  state: BotComputerState,
  gcpZone: Schema.NullOr(Schema.String),
  gcpInstanceName: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  lastUsedAt: Schema.NullOr(Schema.Number),
  /** Everyone watching now, shown before and during control. */
  activeViewers: Schema.Array(
    Schema.Struct({ personId: Schema.String, displayName: Schema.String }),
  ),
  lease: Schema.NullOr(BotComputerLease),
  activeCodingRunCount: Schema.Int,
  /** Only for people who may see or change access. */
  access: Schema.optionalKey(BotComputerAccess),
});
export type BotComputerStatus = typeof BotComputerStatus.Type;

/** What this viewer may do; the UI hides the rest and TruSphere refuses it anyway. */
export const BotComputerRights = Schema.Struct({
  watch: Schema.Boolean,
  control: Schema.Boolean,
  setAccess: Schema.Boolean,
  make: Schema.Boolean,
  /** Org admin only: disk-destroying, behind a typed-name confirmation. */
  rebuildOrDelete: Schema.Boolean,
});
export type BotComputerRights = typeof BotComputerRights.Type;

export const BotComputerAction = Schema.Union([
  Schema.TaggedStruct("make", {}),
  Schema.TaggedStruct("wake", {}),
  /** Refused while a coding run is active unless `force`. */
  Schema.TaggedStruct("sleep", { force: Schema.optionalKey(Schema.Boolean) }),
  Schema.TaggedStruct("restart", {}),
  Schema.TaggedStruct("rebuild", { confirmName: TrimmedNonEmptyString }),
  Schema.TaggedStruct("delete", { confirmName: TrimmedNonEmptyString }),
  Schema.TaggedStruct("retryCleanup", {}),
  Schema.TaggedStruct("setAccess", { access: BotComputerAccess }),
]);
export type BotComputerAction = typeof BotComputerAction.Type;

/** Take control (`POST .../computer/control`); `force` is an admin takeover. */
export const BotComputerControlRequest = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  privateSetupMode: Schema.optionalKey(Schema.Boolean),
});
export type BotComputerControlRequest = typeof BotComputerControlRequest.Type;

/** Renew (`.../control/beat`) or release (`DELETE .../control`): refused for a stale generation. */
export const BotComputerLeaseRef = Schema.Struct({
  leaseId: TrimmedNonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type BotComputerLeaseRef = typeof BotComputerLeaseRef.Type;

/**
 * The viewer socket: `WS /api/v1/bots/:id/computer/screen?mode=view|control&leaseId=&generation=`.
 * The lease params are only for `control`. A stream opens only on an explicit Watch or Take
 * control, and closes when the viewer is hidden.
 */
export const BotComputerScreenQuery = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("view") }),
  Schema.Struct({
    mode: Schema.Literal("control"),
    leaseId: TrimmedNonEmptyString,
    generation: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  }),
]);
export type BotComputerScreenQuery = typeof BotComputerScreenQuery.Type;

/**
 * TruSphere's first text frame, before any VNC bytes. `viewOnly` comes from the host's
 * separate watch socket, not from the client's request.
 */
export const BotComputerScreenHello = Schema.Struct({
  type: Schema.Literal("hello"),
  mode: Schema.Literals(["view", "control"]),
  viewOnly: Schema.Boolean,
  lease: Schema.NullOr(BotComputerLeaseRef),
  /** Other viewers are blanked while someone is in private setup. */
  blanked: Schema.Boolean,
});
export type BotComputerScreenHello = typeof BotComputerScreenHello.Type;

/**
 * Why TruSphere closed the viewer socket. Before reconnecting after one of these, a client
 * rechecks its watch rights; on `streamInterrupted` it backs off exponentially.
 */
export const BOT_COMPUTER_SCREEN_CLOSE = {
  streamInterrupted: 1011,
  sessionExpired: 4401,
  permissionRevoked: 4403,
  computerDeleted: 4404,
  leaseEnded: 4409,
  wentToSleep: 4410,
  privateSetup: 4423,
} as const;
export type BotComputerScreenCloseCode =
  (typeof BOT_COMPUTER_SCREEN_CLOSE)[keyof typeof BOT_COMPUTER_SCREEN_CLOSE];

/** `GET /api/v1/bots/:id/computer`: the computer and what this viewer may do with it. */
export const BotComputerStatusResponse = Schema.Struct({
  /** The name a rebuild or delete must be confirmed with. */
  botName: Schema.String,
  status: BotComputerStatus,
  rights: BotComputerRights,
});
export type BotComputerStatusResponse = typeof BotComputerStatusResponse.Type;

/** `POST .../control/private-setup`: turn private setup on or off for the held lease. */
export const BotComputerPrivateSetupRequest = Schema.Struct({
  ...BotComputerLeaseRef.fields,
  enabled: Schema.Boolean,
});
export type BotComputerPrivateSetupRequest = typeof BotComputerPrivateSetupRequest.Type;
