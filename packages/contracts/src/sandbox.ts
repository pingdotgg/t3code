import * as Schema from "effect/Schema";

export const SANDBOX_CREATED_BY_TAG_KEY = "created-by";
export const SANDBOX_CREATED_BY_TAG_VALUE = "t3";

/** `<name>` from a label of the form `sbx <name>` or `sbx-<name>`, which names a sandbox's machine. */
export function sandboxNameFromLabel(label: string): string | null {
  const match = /^sbx(?:\s+|-)(.+)$/i.exec(label.trim());
  const name = match?.[1]?.trim();
  return name && name.length > 0 ? name : null;
}

/** Days a sandbox may go unused before its connection or link is removed. */
export const SandboxRetentionDays = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 365 }),
);
/** Null keeps them all. */
export const SandboxConnectionRetentionDays = Schema.NullOr(SandboxRetentionDays);
export type SandboxConnectionRetentionDays = typeof SandboxConnectionRetentionDays.Type;
export const DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS = 3;

export const SandboxState = Schema.Literals(["awake", "asleep"]);
export type SandboxState = typeof SandboxState.Type;

/** A provider a profile's sandboxes can be made on: its name (`--provider`) and what it is. */
export const SandboxProfileProvider = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
});
export type SandboxProfileProvider = typeof SandboxProfileProvider.Type;

export const SandboxProfileInfo = Schema.Struct({
  name: Schema.String,
  provider: Schema.String,
  /** Every provider a new sandbox may be made on, the profile's own first; absent with only one. */
  providers: Schema.optional(Schema.Array(SandboxProfileProvider)),
  sandboxCount: Schema.Int,
  plugins: Schema.Array(Schema.String),
  isDefault: Schema.Boolean,
  source: Schema.NullOr(Schema.String),
  shared: Schema.Boolean,
  hasT3Plugin: Schema.Boolean,
  hasSshPlugin: Schema.Boolean,
  hasTailscalePlugin: Schema.Boolean,
  hasS3Plugin: Schema.optional(Schema.Boolean),
  defaultRepo: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SandboxProfileInfo = typeof SandboxProfileInfo.Type;

/** A published HTTP(S) URL served by a sandbox (e.g. a gateway route). */
export const SandboxPublishedUrl = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
});
export type SandboxPublishedUrl = typeof SandboxPublishedUrl.Type;

export const SandboxSleepThreadStatus = Schema.Literals([
  "completed",
  "paused",
  "failed",
  "limited",
  "approval",
  "input",
  "ready",
]);
export type SandboxSleepThreadStatus = typeof SandboxSleepThreadStatus.Type;

export const SandboxSleepThreadSnapshot = Schema.Struct({
  threadId: Schema.String,
  status: SandboxSleepThreadStatus,
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SandboxSleepThreadSnapshot = typeof SandboxSleepThreadSnapshot.Type;

export const SandboxEntry = Schema.Struct({
  name: Schema.String,
  profile: Schema.String,
  status: SandboxState,
  since: Schema.NullOr(Schema.String),
  owner: Schema.NullOr(Schema.String),
  repo: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  kind: Schema.NullOr(Schema.String),
  sshHost: Schema.NullOr(Schema.String),
  hasT3Plugin: Schema.Boolean,
  hasSshPlugin: Schema.Boolean,
  hasS3Plugin: Schema.optional(Schema.Boolean),
  provider: Schema.optional(Schema.NullOr(Schema.String)),
  s3EnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
  tags: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  urls: Schema.optional(Schema.Array(SandboxPublishedUrl)),
  sleepThreads: Schema.optional(Schema.Array(SandboxSleepThreadSnapshot)),
});
export type SandboxEntry = typeof SandboxEntry.Type;

/**
 * An sbxctl control plane (`sbx serve`), which every sandbox request goes to: its address, and the
 * sign-in it takes, from the issuer it names (`GET /v1`). Without a token, the S3 server that gets
 * the request uses its own sign-in to that control plane.
 */
export const SandboxControlPlane = Schema.Struct({
  url: Schema.String,
  token: Schema.optional(Schema.String),
  /** The access token beside an ID token (`x-sbx-access-token`). */
  accessToken: Schema.optional(Schema.String),
});
export type SandboxControlPlane = typeof SandboxControlPlane.Type;

export const SandboxStatusInput = Schema.Struct({
  projectCwd: Schema.optional(Schema.String),
  refresh: Schema.optional(Schema.Boolean),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxStatusInput = typeof SandboxStatusInput.Type;

export const SandboxStatusResult = Schema.Struct({
  available: Schema.Boolean,
  sbxPath: Schema.NullOr(Schema.String),
  defaultProfile: Schema.NullOr(Schema.String),
  profiles: Schema.Array(SandboxProfileInfo),
  /** Available compute providers reported by the sandbox runtime/control plane, when known. */
  providers: Schema.optional(Schema.Array(SandboxProfileProvider)),
  sandboxes: Schema.Array(SandboxEntry),
  error: Schema.NullOr(Schema.String),
  /** The signed-in control-plane person or local host username, when known. */
  currentOwner: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SandboxStatusResult = typeof SandboxStatusResult.Type;

export const SandboxEnsureMode = Schema.Literals(["new", "existing"]);
export type SandboxEnsureMode = typeof SandboxEnsureMode.Type;

export const SandboxNameStyle = Schema.Literals(["adjective-animal", "color-noun", "norse"]);
export type SandboxNameStyle = typeof SandboxNameStyle.Type;

export const SandboxEnsureInput = Schema.Struct({
  mode: SandboxEnsureMode,
  nameStyle: Schema.optional(SandboxNameStyle),
  nameSeed: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  profile: Schema.optional(Schema.String),
  /** For a new sandbox: the provider to make it on, when not the profile's own (`--provider`). */
  provider: Schema.optional(Schema.String),
  waitSetup: Schema.optional(Schema.Boolean),
  skipStart: Schema.optional(Schema.Boolean),
  repo: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  preferServerSshBridge: Schema.optional(Schema.Boolean),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxEnsureInput = typeof SandboxEnsureInput.Type;

export const SandboxPairingConnectionInfo = Schema.Struct({
  kind: Schema.Literal("pairing"),
  pairingUrl: Schema.String,
  httpBaseUrl: Schema.String,
  sandboxWorkdir: Schema.String,
  sshHost: Schema.NullOr(Schema.String),
});
export type SandboxPairingConnectionInfo = typeof SandboxPairingConnectionInfo.Type;

export const SandboxSshConnectionInfo = Schema.Struct({
  kind: Schema.Literal("ssh"),
  sshHost: Schema.String,
  sandboxWorkdir: Schema.String,
});
export type SandboxSshConnectionInfo = typeof SandboxSshConnectionInfo.Type;

/** A sandbox linked to the S3 Connect account: reached through the relay. */
export const SandboxRelayConnectionInfo = Schema.Struct({
  kind: Schema.Literal("relay"),
  environmentId: Schema.String,
  sandboxWorkdir: Schema.String,
});
export type SandboxRelayConnectionInfo = typeof SandboxRelayConnectionInfo.Type;

export const SandboxConnectionInfo = Schema.Union([
  SandboxPairingConnectionInfo,
  SandboxSshConnectionInfo,
  SandboxRelayConnectionInfo,
]);
export type SandboxConnectionInfo = typeof SandboxConnectionInfo.Type;

export const SandboxEnsureStage = Schema.Literals([
  "checking",
  "creating",
  "waking",
  "booting",
  "connecting",
  "ready",
  "error",
]);
export type SandboxEnsureStage = typeof SandboxEnsureStage.Type;

export const SandboxEnsureEvent = Schema.Struct({
  stage: SandboxEnsureStage,
  message: Schema.String,
  logLine: Schema.optional(Schema.String),
  sandboxName: Schema.optional(Schema.String),
  profile: Schema.optional(Schema.String),
  connection: Schema.optional(SandboxConnectionInfo),
  error: Schema.optional(Schema.String),
});
export type SandboxEnsureEvent = typeof SandboxEnsureEvent.Type;

export const SandboxSleepInput = Schema.Struct({
  name: Schema.String,
  profile: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxSleepInput = typeof SandboxSleepInput.Type;

export const SandboxRemoveInput = Schema.Struct({
  name: Schema.String,
  profile: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  force: Schema.optional(Schema.Boolean),
  tree: Schema.optional(Schema.Boolean),
  controlPlane: Schema.optional(SandboxControlPlane),
});

export const SandboxRunPluginActionInput = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  profile: Schema.optional(Schema.String),
  tree: Schema.optional(Schema.Boolean),
  projectCwd: Schema.optional(Schema.String),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxRunPluginActionInput = typeof SandboxRunPluginActionInput.Type;

/** A profile's settings, as the control plane has them for the signed-in person. */
export const SandboxProfileSettingsInput = Schema.Struct({
  profile: Schema.String,
  // Required by the server; optional here so that a client adds it as it sends.
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxProfileSettingsInput = typeof SandboxProfileSettingsInput.Type;

export const SandboxProfileSetting = Schema.Struct({
  /** "section.key", as `sbx profile set` takes it. */
  setting: Schema.String,
  value: Schema.Unknown,
  /** "default", "team defaults", "team" or "yours". */
  from: Schema.String,
  /** The person may change it: one of their own, or (for an admin) one of the team's. */
  changeable: Schema.Boolean,
  /**
   * Where a change by the person is kept: "yours" (for them alone) or "team" (an admin's, for
   * everyone); null when it is not theirs to change. Absent from control planes that don't say.
   */
  scope: Schema.optional(Schema.NullOr(Schema.Literals(["yours", "team"]))),
  about: Schema.optional(Schema.String),
});
export type SandboxProfileSetting = typeof SandboxProfileSetting.Type;

/** One change an admin made to a profile's team settings on the control plane. */
export const SandboxProfileSettingChange = Schema.Struct({
  person: Schema.String,
  setting: Schema.String,
  before: Schema.Unknown,
  after: Schema.Unknown,
  at: Schema.String,
});
export type SandboxProfileSettingChange = typeof SandboxProfileSettingChange.Type;

export const SandboxProfileSettingsResult = Schema.Struct({
  profile: Schema.String,
  settings: Schema.Array(SandboxProfileSetting),
  /** The person is an admin of the profile: they change the team's settings too. */
  admin: Schema.optional(Schema.Boolean),
  /** True when the profile itself was created on the control plane (`sbx profile add --control`). */
  stored: Schema.optional(Schema.Boolean),
  /** Where the profile definition comes from, as reported by `sbx profile settings`. */
  source: Schema.optional(Schema.String),
  /** The team's settings' changes, newest first (admins see them; empty when there are none). */
  history: Schema.optional(Schema.Array(SandboxProfileSettingChange)),
});
export type SandboxProfileSettingsResult = typeof SandboxProfileSettingsResult.Type;

/** Set one of the person's own settings, or (value null) take it out. */
export const SandboxSetProfileSettingInput = Schema.Struct({
  profile: Schema.String,
  setting: Schema.String,
  value: Schema.NullOr(Schema.String),
  /** For admins: set a person-scoped setting as the team's default (`--team`). */
  team: Schema.optional(Schema.Boolean),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxSetProfileSettingInput = typeof SandboxSetProfileSettingInput.Type;

/** Make a profile on a control plane (`sbx profile add NAME --control`). */
export const SandboxCreateProfileInput = Schema.Struct({
  name: Schema.String,
  provider: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String),
  like: Schema.optional(Schema.String),
  settings: Schema.optional(Schema.String),
  dryRun: Schema.optional(Schema.Boolean),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxCreateProfileInput = typeof SandboxCreateProfileInput.Type;

/** Remove a profile made on a control plane (`sbx profile rm NAME`). */
export const SandboxRemoveProfileInput = Schema.Struct({
  name: Schema.String,
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxRemoveProfileInput = typeof SandboxRemoveProfileInput.Type;

/** Someone who may sign in to a control plane (`sbx team ls`). */
export const SandboxTeamMember = Schema.Struct({
  email: Schema.String,
  name: Schema.NullOr(Schema.String),
  admin: Schema.Boolean,
  from: Schema.String,
  by: Schema.optional(Schema.String),
  at: Schema.optional(Schema.String),
});
export type SandboxTeamMember = typeof SandboxTeamMember.Type;

export const SandboxTeamProgram = Schema.Struct({
  name: Schema.String,
  issuer: Schema.String,
});
export type SandboxTeamProgram = typeof SandboxTeamProgram.Type;

export const SandboxTeamInput = Schema.Struct({
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxTeamInput = typeof SandboxTeamInput.Type;

export const SandboxTeamResult = Schema.Struct({
  members: Schema.Array(SandboxTeamMember),
  allowDomain: Schema.optional(Schema.NullOr(Schema.String)),
  programs: Schema.Array(SandboxTeamProgram),
  you: Schema.String,
  admin: Schema.Boolean,
});
export type SandboxTeamResult = typeof SandboxTeamResult.Type;

export const SandboxAddTeamMemberInput = Schema.Struct({
  email: Schema.String,
  admin: Schema.optional(Schema.Boolean),
  name: Schema.optional(Schema.String),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxAddTeamMemberInput = typeof SandboxAddTeamMemberInput.Type;

export const SandboxRemoveTeamMemberInput = Schema.Struct({
  email: Schema.String,
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxRemoveTeamMemberInput = typeof SandboxRemoveTeamMemberInput.Type;

/** A control plane, to sign in to at the issuer it names. */
export const SandboxControlPlaneSignInInput = Schema.Struct({ url: Schema.String });
export type SandboxControlPlaneSignInInput = typeof SandboxControlPlaneSignInInput.Type;

/** Whether this server or app is signed in to a control plane, and as whom. */
export const SandboxControlPlaneSignInState = Schema.Struct({
  url: Schema.String,
  signedIn: Schema.Boolean,
  email: Schema.NullOr(Schema.String),
  person: Schema.NullOr(Schema.String),
  admin: Schema.optional(Schema.Boolean),
});
export type SandboxControlPlaneSignInState = typeof SandboxControlPlaneSignInState.Type;

/** A sign-in begun: the code to show, and where the person approves it. */
export const SandboxControlPlaneSignInStart = Schema.Struct({
  url: Schema.String,
  userCode: Schema.String,
  verificationUri: Schema.String,
  /** Epoch milliseconds. */
  expiresAt: Schema.Number,
});
export type SandboxControlPlaneSignInStart = typeof SandboxControlPlaneSignInStart.Type;
export type SandboxRemoveInput = typeof SandboxRemoveInput.Type;

export const SandboxActionResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
});
export type SandboxActionResult = typeof SandboxActionResult.Type;

export const SandboxSyncSessionsInput = Schema.Struct({
  projectCwd: Schema.optional(Schema.String),
  pushOnly: Schema.optional(Schema.Boolean),
  pullOnly: Schema.optional(Schema.Boolean),
});
export type SandboxSyncSessionsInput = typeof SandboxSyncSessionsInput.Type;

export const SandboxSyncSessionsResult = Schema.Struct({
  ok: Schema.Boolean,
  enabled: Schema.Boolean,
  uploaded: Schema.Array(Schema.String),
  downloaded: Schema.Array(Schema.String),
  reloaded: Schema.Array(Schema.String),
  message: Schema.optional(Schema.String),
});
export type SandboxSyncSessionsResult = typeof SandboxSyncSessionsResult.Type;

export const SandboxStoredSession = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  harness: Schema.String,
  sandbox: Schema.String,
  person: Schema.String,
  repo: Schema.optional(Schema.String),
  updatedAt: Schema.String,
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  snippet: Schema.optional(Schema.String),
});
export type SandboxStoredSession = typeof SandboxStoredSession.Type;

export const SandboxSearchSessionsInput = Schema.Struct({
  query: Schema.String,
  limit: Schema.optional(Schema.Int),
  harness: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxSearchSessionsInput = typeof SandboxSearchSessionsInput.Type;

export const SandboxSearchSessionsResult = Schema.Struct({
  enabled: Schema.Boolean,
  sessions: Schema.Array(SandboxStoredSession),
});
export type SandboxSearchSessionsResult = typeof SandboxSearchSessionsResult.Type;

export const SandboxShowSessionInput = Schema.Struct({
  id: Schema.String,
  maxChars: Schema.optional(Schema.Int),
  projectCwd: Schema.optional(Schema.String),
  controlPlane: Schema.optional(SandboxControlPlane),
});
export type SandboxShowSessionInput = typeof SandboxShowSessionInput.Type;

export const SandboxShowSessionResult = Schema.Struct({
  found: Schema.Boolean,
  session: Schema.NullOr(SandboxStoredSession),
  transcript: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
});
export type SandboxShowSessionResult = typeof SandboxShowSessionResult.Type;

export class SandboxOperationError extends Schema.TaggedError<SandboxOperationError>()(
  "SandboxOperationError",
  {
    message: Schema.String,
  },
) {}
