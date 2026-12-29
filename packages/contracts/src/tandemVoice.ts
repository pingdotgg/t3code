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

/**
 * Who reads Tandem's replies aloud: Apple's system voice (macOS only) or Kokoro, which runs on
 * this machine through the Read Aloud engine. Separate from `TandemVoiceProvider`, which picks
 * who listens; a Gemini Live conversation speaks through Gemini whatever this says.
 */
export const TandemReplyEngine = Schema.Literals(["apple", "kokoro"]);
export type TandemReplyEngine = typeof TandemReplyEngine.Type;

/** The local synthesis model Tandem's Kokoro voice uses (`LocalSpeechSynthesis`). */
export const TANDEM_KOKORO_MODEL_ID = "kokoro-82m";
export const TANDEM_KOKORO_DEFAULT_VOICE = "af_heart";
export const TANDEM_VOICE_SPEED_MIN = 0.7;
export const TANDEM_VOICE_SPEED_MAX = 1.5;

export const TandemKokoroVoice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  accent: Schema.Literals(["American", "British"]),
  gender: Schema.Literals(["female", "male"]),
});
export type TandemKokoroVoice = typeof TandemKokoroVoice.Type;

const voice = (id: string, name: string): TandemKokoroVoice => ({
  id,
  name,
  accent: id.startsWith("b") ? "British" : "American",
  gender: id[1] === "f" ? "female" : "male",
});

/** Kokoro's English voices, best first within each group (Nova Control's order). */
export const TANDEM_KOKORO_VOICES: ReadonlyArray<TandemKokoroVoice> = [
  voice("af_heart", "Heart"),
  voice("af_bella", "Bella"),
  voice("af_nicole", "Nicole"),
  voice("af_aoede", "Aoede"),
  voice("af_kore", "Kore"),
  voice("af_sarah", "Sarah"),
  voice("af_nova", "Nova"),
  voice("af_sky", "Sky"),
  voice("af_alloy", "Alloy"),
  voice("af_jessica", "Jessica"),
  voice("af_river", "River"),
  voice("am_michael", "Michael"),
  voice("am_fenrir", "Fenrir"),
  voice("am_puck", "Puck"),
  voice("am_echo", "Echo"),
  voice("am_eric", "Eric"),
  voice("am_liam", "Liam"),
  voice("am_onyx", "Onyx"),
  voice("am_adam", "Adam"),
  voice("bf_emma", "Emma"),
  voice("bf_isabella", "Isabella"),
  voice("bf_alice", "Alice"),
  voice("bf_lily", "Lily"),
  voice("bm_george", "George"),
  voice("bm_fable", "Fable"),
  voice("bm_lewis", "Lewis"),
  voice("bm_daniel", "Daniel"),
];

export const TandemVoiceInput = Schema.Struct({
  action: Schema.Literals(["get", "set_enabled", "list_voices", "set_voice"]),
  enabled: Schema.optional(
    Schema.Boolean.annotate({
      description: "For set_enabled: true reads every reply aloud, false only shows replies.",
    }),
  ),
  voice: Schema.optional(
    Schema.String.annotate({
      description: "For set_voice: a Kokoro voice id from list_voices, such as af_heart.",
    }),
  ),
  engine: Schema.optional(
    TandemReplyEngine.annotate({
      description:
        "For set_voice: apple (the Mac's system voice) or kokoro. Defaults to kokoro when voice is given.",
    }),
  ),
  speed: Schema.optional(
    Schema.Number.annotate({ description: "For set_voice: 0.7 to 1.5, Kokoro only." }),
  ),
});
export type TandemVoiceInput = typeof TandemVoiceInput.Type;

/** A local speech model's install state; Kokoro's today, and the shape a local listener reuses. */
export const TandemSpeechModelInstall = Schema.Struct({
  state: Schema.Literals(["installed", "downloading", "downloadable", "unavailable"]),
  downloadedBytes: Schema.optional(Schema.Number),
  totalBytes: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String),
});
export type TandemSpeechModelInstall = typeof TandemSpeechModelInstall.Type;

export const TandemVoiceState = Schema.Struct({
  enabled: Schema.Boolean.annotate({ description: "Whether every reply is read aloud." }),
  engine: TandemReplyEngine,
  voice: Schema.String.annotate({ description: "The Kokoro voice id." }),
  speed: Schema.Number,
  liveVoice: Schema.Boolean.annotate({
    description: "Gemini Live listens and answers aloud itself while its conversation runs.",
  }),
  kokoro: TandemSpeechModelInstall,
  voices: Schema.optional(Schema.Array(TandemKokoroVoice)),
});
export type TandemVoiceState = typeof TandemVoiceState.Type;

export const TandemVoicePreviewInput = Schema.Struct({
  engine: Schema.optionalKey(TandemReplyEngine),
  voice: Schema.optionalKey(Schema.String),
  speed: Schema.optionalKey(Schema.Number),
});
export type TandemVoicePreviewInput = typeof TandemVoicePreviewInput.Type;

export const TandemVoicePreviewResult = Schema.Struct({
  spoken: Schema.Boolean,
  /** Request to the first audio handed to the speaker, for Kokoro. */
  firstSoundMs: Schema.optionalKey(Schema.Number),
  reason: Schema.optionalKey(Schema.String),
});
export type TandemVoicePreviewResult = typeof TandemVoicePreviewResult.Type;
