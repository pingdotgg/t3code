import { CloudSpeechProvider } from "@t3tools/contracts/speech";
import { EditorId } from "@t3tools/contracts/editor";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ServerConfigIssue } from "@t3tools/contracts/server";
import { ServerSettings } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";

/** What the core settings sections read from the connected server's config. */
export const CoreServerState = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  serverVersion: Schema.String,
  platformOs: Schema.String,
  settings: ServerSettings,
  keybindings: ResolvedKeybindingsConfig,
  keybindingsConfigPath: Schema.String,
  /** What the server rejected in keybindings.json. */
  keybindingIssues: Schema.Array(ServerConfigIssue),
  availableEditors: Schema.Array(EditorId),
  agentFeedback: Schema.Boolean,
  fastWorktreeCheckout: Schema.Boolean,
  deleteOldToolCalls: Schema.Boolean,
  voiceTranscription: Schema.Boolean,
  cloudVoiceTranscription: Schema.Boolean,
  /** The server enables secret providers (its `secretProviders` feature flag). */
  secretProviders: Schema.Boolean,
  /** No managed policy limits the provider drivers, so text generators are offered. */
  textGenerators: Schema.Boolean,
  managedOrganization: Schema.NullOr(Schema.String),
  managedSupportUrl: Schema.NullOr(Schema.String),
  /** The managed policy turns off product usage data, as apps/web's managedTelemetryOffMessage. */
  managedTelemetryOff: Schema.Boolean,
});
export type CoreServerState = typeof CoreServerState.Type;

/** `unset` is no choice yet, which apps/web's Voice settings tell apart from a saved Off. */
export const CoreVoiceDestination = Schema.Literals([
  "unset",
  "off",
  "environment",
  "cloud",
  "device",
]);
export type CoreVoiceDestination = typeof CoreVoiceDestination.Type;

/** The sidebar links a device may hide; Settings always shows. */
export const HiddenNavigationEntries = Schema.Array(Schema.Literals(OPTIONAL_NAVIGATION_ENTRIES));
export type HiddenNavigationEntries = typeof HiddenNavigationEntries.Type;

/** Device-local preferences that apps/web keeps outside client settings. */
export const CoreDevicePreferences = Schema.Struct({
  hiddenNavigationEntries: HiddenNavigationEntries,
  typographyAdvanced: Schema.Boolean,
  voiceDestination: CoreVoiceDestination,
  voiceEnvironmentId: Schema.NullOr(EnvironmentId),
  /** The provider of a cloud destination, and its OpenRouter model. */
  voiceCloudProvider: Schema.NullOr(CloudSpeechProvider),
  voiceCloudModel: Schema.NullOr(Schema.String),
  voiceCleanupEnabled: Schema.Boolean,
  /**
   * apps/web's raw audio choice: attach a recording instead of transcribing it when the model
   * hears audio. Unset and false both dictate; only unset still needs the first-use hint.
   */
  voiceRawAudio: Schema.NullOr(Schema.Boolean),
  /** Fit attached images to the provider's edge limit, as apps/web's useResizeImageAttachments. */
  resizeImageAttachments: Schema.Boolean,
});
export type CoreDevicePreferences = typeof CoreDevicePreferences.Type;

export const CoreDevicePreferencesPatch = Schema.Struct({
  hiddenNavigationEntries: Schema.optionalKey(HiddenNavigationEntries),
  typographyAdvanced: Schema.optionalKey(Schema.Boolean),
  voiceDestination: Schema.optionalKey(CoreVoiceDestination),
  voiceEnvironmentId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
  voiceCloudProvider: Schema.optionalKey(Schema.NullOr(CloudSpeechProvider)),
  voiceCloudModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  voiceCleanupEnabled: Schema.optionalKey(Schema.Boolean),
  voiceRawAudio: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  resizeImageAttachments: Schema.optionalKey(Schema.Boolean),
});
export type CoreDevicePreferencesPatch = typeof CoreDevicePreferencesPatch.Type;

export const DEFAULT_CORE_DEVICE_PREFERENCES: CoreDevicePreferences = {
  hiddenNavigationEntries: [],
  typographyAdvanced: false,
  voiceDestination: "unset",
  voiceEnvironmentId: null,
  voiceCloudProvider: null,
  voiceCloudModel: null,
  voiceCleanupEnabled: false,
  voiceRawAudio: null,
  resizeImageAttachments: true,
};

export const CoreLicenseEntry = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  version: Schema.NullOr(Schema.String),
  license: Schema.String,
  bundles: Schema.String,
  noticeText: Schema.String,
  sourceUrl: Schema.NullOr(Schema.String),
  searchText: Schema.String,
});
export type CoreLicenseEntry = typeof CoreLicenseEntry.Type;

export const CoreMicrophone = Schema.Struct({ deviceId: Schema.String, label: Schema.String });
export type CoreMicrophone = typeof CoreMicrophone.Type;

export const NotificationPermission = Schema.Literals([
  "granted",
  "denied",
  "default",
  "unsupported",
]);
export type NotificationPermission = typeof NotificationPermission.Type;

export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(error);
}

/** Whether the selected model is in the environment's memory; servers before Unload omit it. */
export const CoreSpeechModelLoadState = Schema.Literals(["unloaded", "loaded", "busy"]);
export type CoreSpeechModelLoadState = typeof CoreSpeechModelLoadState.Type;

export const CoreSpeechStatus = Schema.Struct({
  supported: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  modelId: Schema.String,
  model: Schema.String,
  state: Schema.String,
  supportsStreaming: Schema.Boolean,
  supportsTranslation: Schema.Boolean,
  supportsLanguageDetection: Schema.Boolean,
  languages: Schema.Array(Schema.String),
  acceleration: Schema.String,
  modelUnloadTimeout: Schema.String,
  modelLoadState: Schema.optionalKey(CoreSpeechModelLoadState),
  gpuDevices: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** The reference hardware the catalog's grades and timings are for; null when unsupported. */
  benchmarkTier: Schema.NullOr(Schema.Literals(["cpu", "accelerated"])),
  /** The environment can use a model file already on its disk ("Use existing"). */
  supportsModelLinking: Schema.Boolean,
});
export type CoreSpeechStatus = typeof CoreSpeechStatus.Type;

/** Handy's reference grades per language and processing seconds per 30 s of audio. */
export const CoreSpeechBenchmark = Schema.Struct({
  accuracy: Schema.Record(
    Schema.String,
    Schema.Struct({ grade: Schema.String, errorPercent: Schema.Number }),
  ),
  secondsPer30s: Schema.Struct({
    cpu: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    accelerated: Schema.NullOr(Schema.Number),
  }),
});
export type CoreSpeechBenchmark = typeof CoreSpeechBenchmark.Type;

export const CoreSpeechModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  size: Schema.Number,
  languages: Schema.Array(Schema.String),
  accuracy: Schema.Number,
  speed: Schema.Number,
  recommended: Schema.Boolean,
  active: Schema.Boolean,
  state: Schema.Literals(["downloadable", "downloading", "verifying", "installed"]),
  downloaded: Schema.NullOr(Schema.Number),
  supportsStreaming: Schema.Boolean,
  supportsLanguageDetection: Schema.Boolean,
  supportsTranslation: Schema.Boolean,
  benchmark: Schema.optionalKey(CoreSpeechBenchmark),
  /** The file outside T3 Code's model folder this model is used from. */
  linkedFrom: Schema.optionalKey(Schema.String),
});
export type CoreSpeechModel = typeof CoreSpeechModel.Type;

export const CoreSpeechCatalog = Schema.Struct({
  status: CoreSpeechStatus,
  models: Schema.Array(CoreSpeechModel),
});
export type CoreSpeechCatalog = typeof CoreSpeechCatalog.Type;

export const CoreSpeechAction = Schema.Union([
  Schema.TaggedStruct("Download", { modelId: Schema.String }),
  /** Downloads a model, then makes it the environment's transcription model. */
  Schema.TaggedStruct("Install", { modelId: Schema.String }),
  Schema.TaggedStruct("Select", { modelId: Schema.String }),
  Schema.TaggedStruct("Remove", { modelId: Schema.String }),
  Schema.TaggedStruct("Cancel", { modelId: Schema.String }),
  Schema.TaggedStruct("Acceleration", { acceleration: Schema.String }),
  Schema.TaggedStruct("UnloadTimeout", { timeout: Schema.String }),
  /** Frees the loaded model's memory now; it loads again on the next transcription. */
  Schema.TaggedStruct("Unload", {}),
  /** A model file, or a folder of them, already on the environment's disk. */
  Schema.TaggedStruct("Link", { path: Schema.String }),
]);
export type CoreSpeechAction = typeof CoreSpeechAction.Type;
