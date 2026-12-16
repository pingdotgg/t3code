import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * TruSphere HTTP contracts TruHub codes against (`https://trusphere.trulyfreehome.com/api/v1`).
 * As built, `/auth/relay/start?nonce&state&return` POSTs a Google ID token back to a loopback
 * `return`. The sign-in types here are the remote-safe code exchange that replaces it.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
/** A random id one client tab or app session makes; a sign-in or step-up is bound to it. */
export const TruSphereClientSessionId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{16,128}$/),
);
const ClientSessionId = TruSphereClientSessionId;

export const TruSphereSignInPurpose = Schema.Literals(["bind", "stepUp"]);
export type TruSphereSignInPurpose = typeof TruSphereSignInPurpose.Type;

/**
 * How the code comes back: a loopback POST on the server's own machine, an HTTPS completion
 * page for remote web and tunnels, or the mobile app's scheme. Only a code ever travels in a
 * URL, never a token.
 */
export const TruSphereSignInTransport = Schema.Literals([
  "loopback",
  "https_code",
  "mobile_scheme",
]);
export type TruSphereSignInTransport = typeof TruSphereSignInTransport.Type;

/** `GET /auth/relay/start` query. The code it yields is bound to every one of these. */
export const TruSphereSignInStart = Schema.Struct({
  purpose: TruSphereSignInPurpose,
  transport: TruSphereSignInTransport,
  envId: EnvironmentId,
  pubkey: Pubkey,
  clientSessionId: ClientSessionId,
  state: TrimmedNonEmptyString,
});
export type TruSphereSignInStart = typeof TruSphereSignInStart.Type;

/** `POST /auth/relay/exchange`, sent by the TruHub server over its own connection. */
export const TruSphereSignInExchange = Schema.Struct({
  code: TrimmedNonEmptyString,
  state: TrimmedNonEmptyString,
  clientSessionId: ClientSessionId,
});
export type TruSphereSignInExchange = typeof TruSphereSignInExchange.Type;

/** `POST /auth/relay/cancel`: the pending state and any late callback stop working. */
export const TruSphereSignInCancel = Schema.Struct({
  state: TrimmedNonEmptyString,
  clientSessionId: ClientSessionId,
});
export type TruSphereSignInCancel = typeof TruSphereSignInCancel.Type;

/**
 * What TruSphere says about the person. Hints for the first-run focus only: permissions
 * always come from the relay and TruSphere's own checks.
 */
export const TruSphereProfileClaims = Schema.Struct({
  personId: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  department: Schema.NullOr(Schema.String),
  roles: Schema.Array(Schema.String),
  botMaker: Schema.Boolean,
});
export type TruSphereProfileClaims = typeof TruSphereProfileClaims.Type;

export const TruSphereSignInResult = Schema.Struct({
  purpose: TruSphereSignInPurpose,
  /** Google ID token for the relay (`bindGoogle` or `startComplianceSession`); never logged. */
  idToken: TrimmedNonEmptyString,
  claims: TruSphereProfileClaims,
});
export type TruSphereSignInResult = typeof TruSphereSignInResult.Type;

/**
 * A compliance step-up session. Every compliance read, hold, search and export checks all
 * three bindings, so a session opened on one device can't be used from another.
 */
export const TruSphereStepUpBinding = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  officerPersonId: TrimmedNonEmptyString,
  relayPubkey: Pubkey,
  clientSessionId: ClientSessionId,
  expiresAt: Schema.String,
});
export type TruSphereStepUpBinding = typeof TruSphereStepUpBinding.Type;

/** Ending a step-up: on this device only, or every session the officer has. */
export const TruSphereStepUpEnd = Schema.Struct({
  scope: Schema.Literals(["here", "all"]),
  clientSessionId: ClientSessionId,
});
export type TruSphereStepUpEnd = typeof TruSphereStepUpEnd.Type;

/**
 * Enrolls a bot host under its owner (`POST /bots/computers/register` for VMs, the bot host
 * registry for TruHub servers). The token is one-use and cleared after registration.
 */
export const TruSphereHostEnrollment = Schema.Struct({
  hostPubkey: Pubkey,
  kind: Schema.Literals(["trucode_server", "trusphere_always_on", "gcp_computer"]),
  label: TrimmedNonEmptyString,
  ownerPersonId: TrimmedNonEmptyString,
  enrollmentToken: TrimmedNonEmptyString,
  /** Signature by `hostPubkey` over the token, proving the host holds the key. */
  proof: Schema.String.check(Schema.isPattern(/^[0-9a-f]{128}$/)),
});
export type TruSphereHostEnrollment = typeof TruSphereHostEnrollment.Type;

export const TruSphereHostEnrollmentResult = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  enrolledAt: Schema.String,
});
export type TruSphereHostEnrollmentResult = typeof TruSphereHostEnrollmentResult.Type;

export const TruSpherePushPlatform = Schema.Literals(["apns", "fcm", "desktop"]);
export type TruSpherePushPlatform = typeof TruSpherePushPlatform.Type;

/**
 * What a notification may show: everything, the sender only, or a generic line. Confidential
 * DMs are always `generic`.
 */
export const TruSpherePushPreviewMode = Schema.Literals(["full", "sender_only", "generic"]);
export type TruSpherePushPreviewMode = typeof TruSpherePushPreviewMode.Type;

export const TruSpherePushPreferences = Schema.Struct({
  previewMode: TruSpherePushPreviewMode,
  dnd: Schema.Struct({
    enabled: Schema.Boolean,
    /** `HH:mm` in `tz`. */
    start: Schema.String.check(Schema.isPattern(/^\d{2}:\d{2}$/)),
    end: Schema.String.check(Schema.isPattern(/^\d{2}:\d{2}$/)),
    /** IANA time zone. */
    tz: TrimmedNonEmptyString,
  }),
  keywords: Schema.Array(TrimmedNonEmptyString),
});
export type TruSpherePushPreferences = typeof TruSpherePushPreferences.Type;

/** `POST /push/devices`. Unregistered (`DELETE /push/devices/:token`) on sign-out or key revoke. */
export const TruSpherePushDevice = Schema.Struct({
  platform: TruSpherePushPlatform,
  token: TrimmedNonEmptyString,
  deviceId: TrimmedNonEmptyString,
  relayUrl: TrimmedNonEmptyString,
  pubkey: Pubkey,
  preferences: TruSpherePushPreferences,
});
export type TruSpherePushDevice = typeof TruSpherePushDevice.Type;

/**
 * `POST /push/dispatch`. Opaque: no message text. The device fetches the content from its
 * server. Delivered once per `(relayUrl, eventId)` across all of a person's hosts.
 */
export const TruSpherePushDispatch = Schema.Struct({
  relayUrl: TrimmedNonEmptyString,
  eventId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  recipientPubkeys: Schema.Array(Pubkey).check(Schema.isMinLength(1)),
  conversationKey: TrimmedNonEmptyString,
  reason: Schema.Literals(["dm", "mention", "keyword", "thread_reply", "channel"]),
  confidential: Schema.Boolean,
  senderDisplayName: Schema.optionalKey(Schema.String),
});
export type TruSpherePushDispatch = typeof TruSpherePushDispatch.Type;

/** `POST /push/retract`: best effort, on every device that got it. */
export const TruSpherePushRetract = Schema.Struct({
  relayUrl: TrimmedNonEmptyString,
  eventId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type TruSpherePushRetract = typeof TruSpherePushRetract.Type;
