import * as Schema from "effect/Schema";

/** Voice backend selectable in Settings > Tandem > Voice. */
export const TandemVoiceProvider = Schema.Literals(["apple", "gemini_live"]);
export type TandemVoiceProvider = typeof TandemVoiceProvider.Type;

export const TruSphereVoiceAuthMode = Schema.Literals(["ephemeral_token", "relay"]);
export type TruSphereVoiceAuthMode = typeof TruSphereVoiceAuthMode.Type;

export const TruSphereVoiceProviderSummary = Schema.Struct({
  provider: Schema.String,
  label: Schema.String,
  defaultModel: Schema.String,
  allowedModels: Schema.Array(Schema.String),
  authMode: TruSphereVoiceAuthMode,
  maxSessionSeconds: Schema.NullOr(Schema.Int),
  privacyNotice: Schema.String,
  userMonthlyLimitCents: Schema.NullOr(Schema.Int),
  userSpentCents: Schema.Int,
});
export type TruSphereVoiceProviderSummary = typeof TruSphereVoiceProviderSummary.Type;

export const TruSphereVoiceAvailability = Schema.Struct({
  allowed: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
  providers: Schema.Array(TruSphereVoiceProviderSummary),
});
export type TruSphereVoiceAvailability = typeof TruSphereVoiceAvailability.Type;

export const TruSphereVoiceSessionGrant = Schema.Struct({
  sessionId: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  authMode: TruSphereVoiceAuthMode,
  endpoint: Schema.String,
  token: Schema.String,
  expiresAt: Schema.String,
  newSessionExpiresAt: Schema.String,
  maxDurationSeconds: Schema.NullOr(Schema.Int),
  setup: Schema.Record(Schema.String, Schema.Unknown),
  privacyNotice: Schema.String,
});
export type TruSphereVoiceSessionGrant = typeof TruSphereVoiceSessionGrant.Type;

export const TruSphereVoiceUsageInput = Schema.Struct({
  durationSeconds: Schema.Int,
  audioInputTokens: Schema.Int,
  audioCachedInputTokens: Schema.Int,
  textInputTokens: Schema.Int,
  textCachedInputTokens: Schema.Int,
  audioOutputTokens: Schema.Int,
  textOutputTokens: Schema.Int,
  closed: Schema.Boolean,
  closeReason: Schema.optionalKey(
    Schema.Literals([
      "user_stopped",
      "idle_timeout",
      "session_expired",
      "error",
      "revoked",
      "client_disconnect",
    ]),
  ),
});
export type TruSphereVoiceUsageInput = typeof TruSphereVoiceUsageInput.Type;

export const TruSphereVoiceUsageSummary = Schema.Struct({
  sessionId: Schema.String,
  status: Schema.String,
  durationSeconds: Schema.Int,
  estimatedCostCents: Schema.Int,
  estimatedCostMicros: Schema.Int,
});
export type TruSphereVoiceUsageSummary = typeof TruSphereVoiceUsageSummary.Type;

export const UNAVAILABLE_VOICE_AVAILABILITY: TruSphereVoiceAvailability = {
  allowed: false,
  reason: "not_connected",
  providers: [],
};
