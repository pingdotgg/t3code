/**
 * What CabriCode adds between its cloud, a machine and that machine's clients: who a grantee is,
 * how the cloud ends their access, and who wrote each message. It imports nothing from `relay.ts`,
 * which uses the access levels below.
 */
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Lowest first; each level includes the ones before it. */
export const CabriCodeGrantAccessLevel = Schema.Literals(["connect", "operate", "admin"]);
export type CabriCodeGrantAccessLevel = typeof CabriCodeGrantAccessLevel.Type;

/** The subject of a grantee's session on the machine is this followed by their cloud user id. */
export const CABRICODE_ACTOR_SUBJECT_PREFIX = "cabricode-actor:";
export const isCabriCodeGranteeSubject = (subject: string): boolean =>
  subject.startsWith(CABRICODE_ACTOR_SUBJECT_PREFIX);

// Revoking a grantee

export const CABRICODE_CLOUD_REVOKE_TYP = "cabricode-cloud-revoke+jwt";

/** Signed by the cloud's pinned mint key. */
export const RelayCloudRevokeActorProofPayload = Schema.Struct({
  iss: TrimmedNonEmptyString,
  aud: TrimmedNonEmptyString,
  sub: TrimmedNonEmptyString,
  jti: TrimmedNonEmptyString,
  iat: Schema.Int,
  exp: Schema.Int,
  environmentId: EnvironmentId,
  nonce: TrimmedNonEmptyString,
  scope: Schema.Tuple([Schema.Literal("environment:revoke-actor")]),
  /**
   * Absent: end the access of every grantee, never the owner's. Naming whoever linked the machine
   * ends the sessions the cloud gave them, as its owner or since.
   */
  actorUserId: Schema.optionalKey(TrimmedNonEmptyString),
  /** Set when a machine reconnects, which is no reason to cancel devices awaiting approval. */
  keepAwaitingApproval: Schema.optionalKey(Schema.Literal(true)),
});
export type RelayCloudRevokeActorProofPayload = typeof RelayCloudRevokeActorProofPayload.Type;

export const CabriCodeRevokeActorRequest = Schema.Struct({ proof: TrimmedNonEmptyString });
export type CabriCodeRevokeActorRequest = typeof CabriCodeRevokeActorRequest.Type;

export const CabriCodeRevokeActorResponse = Schema.Struct({
  ok: Schema.Literal(true),
  revokedSessions: NonNegativeInt,
  /** Pairing links that were not redeemed yet. */
  revokedLinks: NonNegativeInt,
});
export type CabriCodeRevokeActorResponse = typeof CabriCodeRevokeActorResponse.Type;

// Who wrote each message, and from what device

export const CABRICODE_DEVICE_LABEL_MAX_LENGTH = 40;

/** A device's name on one short line, since people choose it themselves. Null when nothing is left. */
export const cabriCodeDeviceLabel = (name: string | null | undefined): string | null =>
  (name ?? "")
    .replace(/[\p{C}\p{Z}]+/gu, " ")
    .trim()
    .slice(0, CABRICODE_DEVICE_LABEL_MAX_LENGTH)
    .toWellFormed()
    .trim() || null;

export const CabriCodeThreadAuthor = Schema.Struct({
  userId: TrimmedNonEmptyString,
  /** Null when the cloud sent no name. */
  displayName: Schema.NullOr(TrimmedNonEmptyString),
  /** The subscriber's own account. */
  self: Schema.Boolean,
});
export type CabriCodeThreadAuthor = typeof CabriCodeThreadAuthor.Type;

/** A message without an entry was sent before attribution, or by nobody with a cloud account. */
export const CabriCodeThreadAuthorsSnapshot = Schema.Struct({
  /** Each value is a key of `authorsByUserId`. */
  authorsByMessageId: Schema.Record(MessageId, TrimmedNonEmptyString),
  authorsByUserId: Schema.Record(TrimmedNonEmptyString, CabriCodeThreadAuthor),
  /** Only for messages whose device is known. Absent from a server older than the client. */
  deviceLabelsByMessageId: Schema.optionalKey(Schema.Record(MessageId, TrimmedNonEmptyString)),
});
export type CabriCodeThreadAuthorsSnapshot = typeof CabriCodeThreadAuthorsSnapshot.Type;

/** `snapshot` opens every subscription and replaces what the client had. */
export const CabriCodeThreadAuthorsEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: CabriCodeThreadAuthorsSnapshot }),
  Schema.Struct({
    type: Schema.Literal("attributed"),
    messageId: MessageId,
    author: CabriCodeThreadAuthor,
    actorDeviceLabel: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  }),
]);
export type CabriCodeThreadAuthorsEvent = typeof CabriCodeThreadAuthorsEvent.Type;

export const CabriCodeSubscribeThreadAuthorsInput = Schema.Struct({ threadId: ThreadId });
export type CabriCodeSubscribeThreadAuthorsInput = typeof CabriCodeSubscribeThreadAuthorsInput.Type;
