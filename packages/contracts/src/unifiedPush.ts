import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const Base64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+={0,2}$/));

/** Same fields as the relay's agent awareness preferences, so both paths alert alike. */
export const UnifiedPushPreferences = Schema.Struct({
  liveActivitiesEnabled: Schema.Boolean,
  notificationsEnabled: Schema.Boolean,
  notifyOnApproval: Schema.Boolean,
  notifyOnInput: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnFailure: Schema.Boolean,
});
export type UnifiedPushPreferences = typeof UnifiedPushPreferences.Type;

/** The device id also names the server's stored key file, so it stays path-safe. */
export const UnifiedPushDeviceId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9._-]{1,128}$/),
);

export const UnifiedPushRegisterInput = Schema.Struct({
  deviceId: UnifiedPushDeviceId,
  /** Web Push endpoint the phone's UnifiedPush distributor (e.g. ntfy) handed out. */
  endpoint: TrimmedNonEmptyString.check(
    Schema.isPattern(/^https?:\/\/[^\s/@]+(?:\/\S*)?$/),
    Schema.isMaxLength(2048),
  ),
  /** RFC 8291 receiver public key: uncompressed P-256 point, base64url. */
  p256dh: Base64Url.check(Schema.isMaxLength(128)),
  /** RFC 8291 authentication secret, base64url. */
  auth: Base64Url.check(Schema.isMaxLength(64)),
  preferences: UnifiedPushPreferences,
});
export type UnifiedPushRegisterInput = typeof UnifiedPushRegisterInput.Type;

export const UnifiedPushUnregisterInput = Schema.Struct({
  deviceId: UnifiedPushDeviceId,
});
export type UnifiedPushUnregisterInput = typeof UnifiedPushUnregisterInput.Type;

export class UnifiedPushError extends Schema.TaggedError<UnifiedPushError>()("UnifiedPushError", {
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `UnifiedPush registration failed: ${this.detail}`;
  }
}
