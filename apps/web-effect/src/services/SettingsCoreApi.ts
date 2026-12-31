import {
  DEFAULT_CLIENT_SETTINGS,
  ClientServerSettingsPatch,
  type ClientSettings,
  type ClientSettingsPatch,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { type DesktopBridge } from "@t3tools/contracts/ipc";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
} from "@t3tools/contracts/environmentHttp";
import { EDITORS, EditorId } from "@t3tools/contracts/editor";
import {
  EnvironmentSpeechModels,
  EnvironmentSpeechStatus,
  CloudSpeechKeys,
  CloudSpeechModels,
  CloudSpeechProvider,
  type CloudSpeechModel,
} from "@t3tools/contracts/speech";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import {
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
  type ServerConfig as ServerConfigValue,
} from "@t3tools/contracts/server";
import { SecretReference } from "@t3tools/contracts/secretReference";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { DesktopBridgeRef } from "../lib/desktop.ts";
import { DesktopBridgeError } from "./connection/desktop.ts";
import {
  decodeThirdPartyLicenseManifest,
  formatLicenseBundles,
  thirdPartyLicenseEntryKey,
} from "@t3tools/shared/thirdPartyLicenses";
import { msg } from "gt-i18n";
import { asText } from "../i18n/messages.ts";
import { SavedClientSettings } from "@t3tools/shared/clientSettingsFile";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import { writeClipboardText } from "../lib/clipboardText.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  activeAudioChoice,
  AudioChoice,
  pendingAudioGrant,
  speechModelDownloadErrorDetail,
  voiceAudioGrantSavedKey,
  voiceDestinationDisconnected,
} from "@t3tools/client-runtime/voice-input";
import {
  localStorageReadable,
  storedJson,
  storedString,
  type StoredValue,
} from "../lib/storage.ts";
import * as SpeechPrewarm from "./SpeechPrewarm.ts";
import {
  errorMessage,
  HiddenNavigationEntries,
  type CoreDevicePreferences,
  DEFAULT_CORE_DEVICE_PREFERENCES,
  type CoreDevicePreferencesPatch,
  type CoreLicenseEntry,
  type CoreMicrophone,
  type CoreServerState,
  type CoreSpeechAction,
  type CoreSpeechModelLoadState,
  type CoreSpeechCatalog,
  type CoreSpeechModel,
  type CoreSpeechStatus,
  CoreVoiceDestination,
  type NotificationPermission,
} from "../domain/settings/CoreSettingsDomain.ts";
import { SecretSource, secretSourcesOf } from "../domain/settings/AgentsModel.ts";
import { isFontFamilyAvailable, isMonospaceFamily } from "../domain/settings/CoreAppearance.ts";
import { adoptDefaults } from "../domain/settings/defaultTheme.ts";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  canonicalThemeId,
  DEFAULT_CORE_THEME_STATE,
  ENVIRONMENT_THEMES_STORAGE_KEY,
  findTheme,
  legacyThemeAppearance,
  parseStoredThemes,
  resolveCoreTheme,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  THEME_STORAGE_KEY,
  type CoreAppearanceMode,
  type CoreThemeDefinition,
  type CoreThemeState,
  type CoreThemeStatePatch,
} from "../domain/settings/CoreThemes.ts";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import {
  newestAgentSidebarRowLayout,
  sidebarRowLayoutEditedAt,
} from "@t3tools/client-runtime/thread-row-layout";
import * as Environments from "./Environments.ts";
import * as ServerConfig from "./ServerConfig.ts";
import { PageLocation } from "./connection/platform.ts";
import * as Microphone from "./Microphone.ts";
import * as ServerSettingsApi from "./ServerSettingsApi.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { keybindingOverridesReply, keybindingsOfReply } from "./serverSettingsWire.ts";

const decodeInternalError = Schema.decodeUnknownOption(EnvironmentInternalError);
const decodeRequestInvalidError = Schema.decodeUnknownOption(EnvironmentRequestInvalidError);

class SettingsServerStateError extends Schema.TaggedError<SettingsServerStateError>()(
  "SettingsServerStateError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The settings server state stream failed.";
  }
}

class SettingsCoreRequestError extends Schema.TaggedError<SettingsCoreRequestError>()(
  "SettingsCoreRequestError",
  {
    operation: Schema.Literals([
      "updateServerSettings",
      "upsertKeybinding",
      "removeKeybinding",
      "openInEditor",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Settings request '${this.operation}' failed.`;
  }
}

class LicenseManifestUnavailableError extends Schema.TaggedError<LicenseManifestUnavailableError>()(
  "LicenseManifestUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return msg("The license manifest could not load.");
  }
}

class LicenseManifestInvalidError extends Schema.TaggedError<LicenseManifestInvalidError>()(
  "LicenseManifestInvalidError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The license manifest is invalid.";
  }
}

class LicenseManifestTimeoutError extends Schema.TaggedError<LicenseManifestTimeoutError>()(
  "LicenseManifestTimeoutError",
  {},
) {
  override get message(): string {
    return msg("The license manifest took too long to load.");
  }
}

class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()("ClipboardWriteError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return msg("Clipboard API is unavailable while copying text.");
  }
}

class TextFileReadError extends Schema.TaggedError<TextFileReadError>()("TextFileReadError", {
  fileName: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return msg("Could not read that file. Paste the JSON below instead.");
  }
}

export class SpeechReadError extends Schema.TaggedError<SpeechReadError>()("SpeechReadError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Couldn't read transcription endpoint ${this.path}.`;
  }
}

class SpeechRequestError extends Schema.TaggedError<SpeechRequestError>()("SpeechRequestError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Transcription request to ${this.path} failed.`;
  }
}

/** The in-memory fake's refusal of a rule that does not compile. */
export class KeybindingInvalidError extends Schema.TaggedError<KeybindingInvalidError>()(
  "KeybindingInvalidError",
  {},
) {
  override get message(): string {
    return "Invalid keybinding.";
  }
}

export const LicenseManifestError = Schema.Union([
  LicenseManifestUnavailableError,
  LicenseManifestInvalidError,
  LicenseManifestTimeoutError,
]);
type LicenseManifestError = typeof LicenseManifestError.Type;
type KeybindingError = SettingsCoreRequestError | KeybindingInvalidError;

/**
 * The text Settings shows for a failure, as it read when the service failed with strings:
 * server failures keep their own detail, which lives only in `cause`.
 */
const isRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const isSpeechModelUnmatched = (cause: unknown) =>
  isRequestInvalidError(cause) && cause.reason === "speech_model_unmatched";

export function coreErrorText(
  error:
    | SettingsServerStateError
    | KeybindingError
    | LicenseManifestError
    | ClipboardWriteError
    | TextFileReadError
    | SpeechReadError
    | SpeechRequestError,
): string {
  switch (error._tag) {
    case "SettingsServerStateError":
      return asText(msg`Settings stream error: ${{ error: String(error.cause) }}`);
    case "SpeechReadError":
      return asText(
        msg`Couldn't reach transcription on this environment. ${{ error: errorMessage(error.cause) }}`,
      );
    case "SpeechRequestError":
      // client-runtime's linkEnvironmentSpeechModels words it the same.
      return isSpeechModelUnmatched(error.cause)
        ? asText(
            msg(
              "No file at that path matches a supported model variant that is not installed yet.",
            ),
          )
        : errorMessage(error.cause);
    case "SettingsCoreRequestError":
    case "LicenseManifestInvalidError":
      return errorMessage(error.cause);
    default:
      return error.message;
  }
}

/**
 * apps/web's Voice settings environment: every known one, connected or not. Capabilities are
 * null until its server config arrives.
 */
export const CoreVoiceEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  connected: Schema.Boolean,
  /** client-runtime's voiceDestinationDisconnected: known out of reach, not first connecting. */
  disconnected: Schema.Boolean,
  voiceTranscription: Schema.NullOr(Schema.Boolean),
  /**
   * apps/web's localDefaultEnvironmentId: the primary runs on this machine and transcribes, so a
   * first mic press with no destination chosen picks it and the audio stays on this computer.
   */
  localDefault: Schema.Boolean,
  cloudVoiceTranscription: Schema.Boolean,
  /** Providers a cloud speech key can read from; empty where the server cannot read references. */
  secretSources: Schema.Array(SecretSource),
  /** The cloud speech keys saved as a reference to one of `secretSources`. */
  cloudSpeechReferences: Schema.Array(
    Schema.Struct({ provider: CloudSpeechProvider, secret: SecretReference }),
  ),
});
export type CoreVoiceEnvironment = typeof CoreVoiceEnvironment.Type;

/**
 * apps/web's isClientHostEnvironment for the primary: the desktop app's own server, or one this
 * browser reached at a loopback address (the page's own origin).
 */
const primaryIsClientHost = (pageOrigin: string, desktop: DesktopBridge | undefined) =>
  desktop !== undefined || isLoopbackHost(new URL(pageOrigin).hostname);

/** apps/web's key dialogs' secret sources, and the saved keys that read from one of them. */
const cloudSpeechSecrets = (config: ServerConfigValue | null) => {
  const secretSources = config === null ? [] : secretSourcesOf(config);
  const credentials = config?.settings.cloudSpeechCredentials;
  const cloudSpeechReferences = CloudSpeechProvider.literals.flatMap((provider) => {
    const secret = credentials?.[provider];
    return isSecretReference(secret) &&
      secretSources.some((source) => source.id === secret.provider)
      ? [{ provider, secret }]
      : [];
  });
  return { secretSources, cloudSpeechReferences };
};

/**
 * apps/web's useVoiceTranscriptionDestination for a choice that sends audio to an environment
 * (itself, or a cloud provider through it): `ready` while it is connected, has the capability,
 * lets this session dictate, and (transcribing itself) its transcriber doesn't say unsupported.
 * `pending` while that is still being read.
 */
export const CoreVoiceReadiness = Schema.Struct({
  destination: CoreVoiceDestination,
  environmentId: Schema.NullOr(EnvironmentId),
  ready: Schema.Boolean,
  pending: Schema.Boolean,
});
export type CoreVoiceReadiness = typeof CoreVoiceReadiness.Type;

/** What readiness reads from the chosen environment; each read is per connection. */
export interface VoiceReadinessSources {
  readonly preferences: Stream.Stream<CoreDevicePreferences>;
  readonly connected: (environmentId: EnvironmentId) => Stream.Stream<boolean>;
  readonly capable: (
    environmentId: EnvironmentId,
    capability: "voiceTranscription" | "cloudVoiceTranscription",
  ) => Stream.Stream<boolean>;
  /** The session's operate scope there (apps/web's useEnvironmentScope). */
  readonly canDictate: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
  /** The transcriber's status there; false only when it says it is unsupported. */
  readonly supported: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
}

/**
 * Follows the device's choice to its environment's connection, capabilities and scopes, as
 * apps/web re-derives `prepared`. The scope and the status are read once each time the
 * environment comes up, as apps/web's per-connection status probe.
 */
export const voiceReadinessChanges = (sources: VoiceReadinessSources) =>
  sources.preferences.pipe(
    Stream.changesWith(
      (a, b) =>
        a.voiceDestination === b.voiceDestination &&
        a.voiceEnvironmentId === b.voiceEnvironmentId &&
        a.voiceCloudProvider === b.voiceCloudProvider &&
        a.voiceCloudModel === b.voiceCloudModel,
    ),
    Stream.switchMap((preferences): Stream.Stream<CoreVoiceReadiness> => {
      const destination = preferences.voiceDestination;
      const environmentId = preferences.voiceEnvironmentId;
      const settled = (ready: boolean): CoreVoiceReadiness => ({
        destination,
        environmentId,
        ready,
        pending: false,
      });
      if ((destination !== "environment" && destination !== "cloud") || environmentId === null) {
        return Stream.succeed(settled(false));
      }
      const cloud = destination === "cloud";
      // Unavailable until the new choice's environment answers, as apps/web.
      const answering = Stream.zipLatest(
        sources.connected(environmentId),
        sources.capable(environmentId, cloud ? "cloudVoiceTranscription" : "voiceTranscription"),
      ).pipe(
        Stream.map(([connected, capable]) => connected && capable),
        Stream.changes,
        Stream.switchMap((up) =>
          !up
            ? Stream.succeed(settled(false))
            : Stream.concat(
                Stream.succeed({ ...settled(false), pending: true }),
                Stream.fromEffect(
                  Effect.gen(function* () {
                    if (!(yield* sources.canDictate(environmentId))) return settled(false);
                    return settled(cloud || (yield* sources.supported(environmentId)));
                  }),
                ),
              ),
        ),
      );
      return Stream.concat(Stream.succeed({ ...settled(false), pending: true }), answering);
    }),
  );

export class SettingsCoreApi extends Context.Service<
  SettingsCoreApi,
  {
    /** Device client settings (the apps/web `t3code:client-settings:v1` store): current, then each change. */
    readonly clientSettings: Stream.Stream<ClientSettings>;
    readonly updateClientSettings: (patch: ClientSettingsPatch) => Effect.Effect<void>;
    readonly devicePreferences: Stream.Stream<CoreDevicePreferences>;
    readonly updateDevicePreferences: (patch: CoreDevicePreferencesPatch) => Effect.Effect<void>;
    /**
     * apps/web's pendingCloudAudioChoice: stores the cloud choice as pending (the previous one
     * still applies) and returns the commit that makes it count once its key is saved.
     */
    readonly pendingCloudVoice: (
      patch: CoreDevicePreferencesPatch,
    ) => Effect.Effect<Effect.Effect<void>>;
    /** Every environment Voice settings can send audio to, with its voice capabilities. */
    readonly voiceEnvironments: Stream.Stream<ReadonlyArray<CoreVoiceEnvironment>>;
    /** The chosen destination's readiness, shared by every reader: the latest, then changes. */
    readonly voiceReadiness: Stream.Stream<CoreVoiceReadiness>;
    /** The connected server's settings, keybindings and capabilities, live. */
    readonly serverState: Stream.Stream<CoreServerState, SettingsServerStateError>;
    readonly updateServerSettings: (
      patch: typeof ClientServerSettingsPatch.Type,
    ) => Effect.Effect<ServerSettings, SettingsCoreRequestError>;
    readonly upsertKeybinding: (
      input: ServerUpsertKeybindingInput,
    ) => Effect.Effect<ResolvedKeybindingsConfig, KeybindingError>;
    readonly removeKeybinding: (
      input: ServerRemoveKeybindingInput,
    ) => Effect.Effect<ResolvedKeybindingsConfig, KeybindingError>;
    readonly openInEditor: (input: {
      readonly path: string;
      readonly editor: EditorId;
    }) => Effect.Effect<void, SettingsCoreRequestError>;
    readonly licenses: Effect.Effect<ReadonlyArray<CoreLicenseEntry>, LicenseManifestError>;
    readonly copyText: (text: string) => Effect.Effect<void, ClipboardWriteError>;
    readonly requestNotificationPermission: Effect.Effect<NotificationPermission>;
    /** Audio inputs the browser reports; labels stay empty until microphone permission. */
    readonly listMicrophones: Effect.Effect<ReadonlyArray<CoreMicrophone>>;
    /** apps/web's theme library (`t3code:theme`, appearance mode, halves, custom themes). */
    readonly themeState: Stream.Stream<CoreThemeState>;
    readonly updateThemeState: (patch: CoreThemeStatePatch) => Effect.Effect<void>;
    /** Whether the OS asks for dark mode: current, then each change. */
    readonly systemDark: Stream.Stream<boolean>;
    /** Null when the family is installed (and monospace when asked), otherwise why it is refused. */
    readonly checkFontFamily: (input: {
      readonly family: string;
      readonly monospace: boolean;
    }) => Effect.Effect<string | null>;
    readonly readTextFile: (file: File) => Effect.Effect<string, TextFileReadError>;
    /**
     * The speech status and model catalog of the environment this device transcribes on, from
     * its /api/voice endpoints.
     */
    readonly speechCatalog: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<CoreSpeechCatalog, SpeechReadError>;
    readonly runSpeechAction: (
      environmentId: EnvironmentId,
      action: CoreSpeechAction,
    ) => Effect.Effect<void, SpeechRequestError>;
    /** Whether the selected model is in memory; null when the environment doesn't say. */
    readonly speechModelLoadState: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<CoreSpeechModelLoadState | null, SpeechReadError>;
    /** Which cloud speech providers have an API key saved on the environment. */
    readonly cloudSpeechKeys: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<CloudSpeechKeys, SpeechReadError>;
    /** OpenRouter's transcription models, which the environment fetches from OpenRouter. */
    readonly cloudSpeechModels: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<CloudSpeechModel>, SpeechReadError>;
    /** Saves (or with null removes) a provider's API key on the environment. */
    readonly setCloudSpeechKey: (
      environmentId: EnvironmentId,
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, SpeechRequestError>;
  }
>()("@t3tools/web-effect/services/SettingsCoreApi") {}

const lastEditor = storedJson("t3code:last-editor", EditorId);

/**
 * apps/web's preferred editor: the last one picked when the server still offers it, else the
 * first available in EDITORS order, which is remembered for next time.
 */
export const preferredEditor = Effect.fn("preferredEditor")(function* (
  available: ReadonlyArray<EditorId>,
) {
  const stored = Option.getOrNull(yield* lastEditor.get);
  if (stored !== null && available.includes(stored)) return stored;
  const first = EDITORS.find((editor) => available.includes(editor.id))?.id ?? null;
  if (first !== null) yield* lastEditor.set(first);
  return first;
});

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const TYPOGRAPHY_ADVANCED_STORAGE_KEY = "t3code:typography-advanced";
const VOICE_AUDIO_GRANT_KEY = "t3code:voice-audio-grant:v1";
const VOICE_CLEANUP_GRANT_KEY = "t3code:voice-cleanup-grant:v1";

// apps/web's keys and formats; the voice grants and theme entries stay loosely typed so values
// only apps/web writes survive a round trip.
// One unreadable value falls back to its default instead of losing every setting.
const storedClientSettings = storedJson(CLIENT_SETTINGS_STORAGE_KEY, SavedClientSettings);
const storedTypographyAdvanced = storedJson(TYPOGRAPHY_ADVANCED_STORAGE_KEY, Schema.Boolean);
// apps/web's useHiddenNavigationEntries key, so both apps hide the same links.
const storedHiddenNavigationEntries = storedJson(
  "t3code.hiddenNavigationEntries",
  HiddenNavigationEntries,
);
const storedResizeImageAttachments = storedJson("t3code.resizeImageAttachments", Schema.Boolean);
const storedVoiceAudioGrant = storedJson(VOICE_AUDIO_GRANT_KEY, Schema.Unknown);
const storedVoiceCleanupGrant = storedJson(VOICE_CLEANUP_GRANT_KEY, Schema.Unknown);
const storedVoiceRawAudio = storedJson("t3code:voice-raw-audio:v1", Schema.NullOr(Schema.Boolean));
const storedThemePreference = storedString(THEME_STORAGE_KEY, Schema.String);
const storedThemeHalves = storedJson(THEME_HALVES_STORAGE_KEY, Schema.Unknown);
const storedCustomThemes = storedJson(CUSTOM_THEMES_STORAGE_KEY, Schema.Unknown);
const storedEnvironmentThemes = storedJson(ENVIRONMENT_THEMES_STORAGE_KEY, Schema.Unknown);
const storedAppearanceMode = storedString(THEME_APPEARANCE_MODE_STORAGE_KEY, Schema.String);
const storedThemeFollowSystem = storedString("t3code:theme-follow-system", Schema.String);

const readUnknown = (stored: StoredValue<unknown>): unknown => stored.readOr(null);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function newGrantId(): string {
  // A grant only needs to differ from the one it replaces.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const decodeAudioChoice = Schema.decodeUnknownOption(AudioChoice);

/** A pending cloud choice's saved marker: null when absent, undefined when storage is blocked. */
function readSaveMarker(id: string): string | null | undefined {
  try {
    return window.localStorage.getItem(voiceAudioGrantSavedKey(id));
  } catch {
    return undefined;
  }
}

/** Reads apps/web's voice consent grants, including choices only apps/web can make (device). */
function readVoicePreferences(): Pick<
  CoreDevicePreferences,
  | "voiceDestination"
  | "voiceEnvironmentId"
  | "voiceCloudProvider"
  | "voiceCloudModel"
  | "voiceCleanupEnabled"
> {
  // apps/web's useAudioChoice: a value it can't decode is no choice, and a pending cloud choice
  // applies only once its key was saved.
  const stored = Option.getOrNull(decodeAudioChoice(readUnknown(storedVoiceAudioGrant)));
  const pending = stored === null ? null : pendingAudioGrant(stored);
  const choice = activeAudioChoice(stored, pending === null ? null : readSaveMarker(pending.id));
  const destination = choice === null || choice === "off" ? null : choice.destination;
  const cleanup = readUnknown(storedVoiceCleanupGrant);
  return {
    voiceDestination: destination?.kind ?? (choice === null ? "unset" : "off"),
    voiceEnvironmentId:
      destination === null || destination.kind === "device" ? null : destination.environmentId,
    voiceCloudProvider: destination?.kind === "cloud" ? destination.provider : null,
    voiceCloudModel:
      destination?.kind === "cloud" && destination.provider === "openrouter"
        ? destination.model
        : null,
    voiceCleanupEnabled: typeof cleanup === "string" && cleanup.length > 0,
  };
}

function readDevicePreferences(): CoreDevicePreferences {
  return {
    hiddenNavigationEntries: storedHiddenNavigationEntries.readOr([]),
    typographyAdvanced: storedTypographyAdvanced.readOr(false),
    resizeImageAttachments: storedResizeImageAttachments.readOr(
      DEFAULT_CORE_DEVICE_PREFERENCES.resizeImageAttachments,
    ),
    ...readVoicePreferences(),
    voiceRawAudio: storedVoiceRawAudio.readOr(null),
  };
}

/** The audio grant destination the preferences name; null is Off. */
function audioDestinationOf(next: CoreDevicePreferences) {
  const environmentId = next.voiceEnvironmentId;
  return next.voiceDestination === "device"
    ? { kind: "device" as const }
    : environmentId === null
      ? null
      : next.voiceDestination === "environment"
        ? { kind: "environment" as const, environmentId }
        : next.voiceDestination === "cloud" && next.voiceCloudProvider !== null
          ? {
              kind: "cloud" as const,
              provider: next.voiceCloudProvider,
              environmentId,
              ...(next.voiceCloudProvider === "openrouter" && next.voiceCloudModel
                ? { model: next.voiceCloudModel }
                : {}),
            }
          : null;
}

const readAudioChoice = () =>
  Option.getOrNull(decodeAudioChoice(readUnknown(storedVoiceAudioGrant)));

/** apps/web's replaceChoice: a replaced pending grant's saved marker goes with it. */
function replaceAudioChoice(choice: unknown) {
  const old = pendingAudioGrant(readAudioChoice());
  storedVoiceAudioGrant.write(choice);
  if (old !== null && pendingAudioGrant(readAudioChoice())?.id !== old.id) {
    try {
      window.localStorage.removeItem(voiceAudioGrantSavedKey(old.id));
    } catch {
      // Storage refused; a stale marker only matters for a grant id nothing stores any more.
    }
  }
}

function writeDevicePreferences(previous: CoreDevicePreferences, next: CoreDevicePreferences) {
  if (previous.hiddenNavigationEntries !== next.hiddenNavigationEntries) {
    storedHiddenNavigationEntries.write(next.hiddenNavigationEntries);
  }
  if (previous.typographyAdvanced !== next.typographyAdvanced) {
    storedTypographyAdvanced.write(next.typographyAdvanced);
  }
  if (previous.resizeImageAttachments !== next.resizeImageAttachments) {
    storedResizeImageAttachments.write(next.resizeImageAttachments);
  }
  if (
    previous.voiceDestination !== next.voiceDestination ||
    previous.voiceEnvironmentId !== next.voiceEnvironmentId ||
    previous.voiceCloudProvider !== next.voiceCloudProvider ||
    previous.voiceCloudModel !== next.voiceCloudModel
  ) {
    const destination = audioDestinationOf(next);
    replaceAudioChoice(destination === null ? "off" : { id: newGrantId(), destination });
  }
  if (previous.voiceCleanupEnabled !== next.voiceCleanupEnabled) {
    storedVoiceCleanupGrant.write(next.voiceCleanupEnabled ? newGrantId() : null);
  }
  if (previous.voiceRawAudio !== next.voiceRawAudio) storedVoiceRawAudio.write(next.voiceRawAudio);
}

/**
 * apps/web's pendingCloudAudioChoice: the choice waits as `pending` while the previous one
 * applies; the returned commit marks it saved only while it is still the pending choice.
 */
function writePendingCloudChoice(next: CoreDevicePreferences) {
  const destination = audioDestinationOf(next);
  if (destination === null) return () => false;
  const choice = readAudioChoice();
  const pendingNow = choice === null ? null : pendingAudioGrant(choice);
  const previous = activeAudioChoice(
    choice,
    pendingNow === null ? null : readSaveMarker(pendingNow.id),
  );
  const pending = { id: newGrantId(), destination };
  replaceAudioChoice({ pending, previous });
  return () => {
    if (pendingAudioGrant(readAudioChoice())?.id !== pending.id) return false;
    try {
      window.localStorage.setItem(voiceAudioGrantSavedKey(pending.id), "true");
      return true;
    } catch {
      return false;
    }
  };
}

export function mergeClientSettings(
  current: ClientSettings,
  patch: ClientSettingsPatch,
): ClientSettings {
  return { ...current, ...patch };
}

export function mergeDevicePreferences(
  current: CoreDevicePreferences,
  patch: CoreDevicePreferencesPatch,
): CoreDevicePreferences {
  return { ...current, ...patch };
}

function toLicenseEntries(body: unknown): ReadonlyArray<CoreLicenseEntry> {
  return decodeThirdPartyLicenseManifest(body).entries.map((entry) => ({
    key: thirdPartyLicenseEntryKey(entry),
    name: entry.name,
    version: entry.version,
    license: entry.license,
    bundles: formatLicenseBundles(entry.bundles),
    noticeText: entry.noticeText,
    sourceUrl: entry.sourceUrl,
    searchText: [entry.name, entry.version, entry.license, ...entry.bundles]
      .filter((value): value is string => value !== null)
      .join(" ")
      .toLowerCase(),
  }));
}

export const copyText = (text: string) =>
  Effect.tryPromise({
    try: () => writeClipboardText(text),
    catch: (cause) => new ClipboardWriteError({ cause }),
  });

export const requestNotificationPermission: Effect.Effect<NotificationPermission> = Effect.suspend(
  () => {
    if (typeof Notification === "undefined" || !window.isSecureContext) {
      return Effect.succeed("unsupported" as const);
    }
    return Effect.tryPromise({
      try: () => Notification.requestPermission(),
      catch: () => "unsupported" as const,
    }).pipe(Effect.orElseSucceed(() => "unsupported" as const));
  },
);

/** The stored theme as it resolves now, so the first paint matches what the theme store applies. */
export const readResolvedTheme = () =>
  resolveCoreTheme(
    readThemeState(),
    typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

/** apps/web's stored theme library as it reads it, legacy theme ids included. */
export function readThemeState(): CoreThemeState {
  const stored = storedThemePreference.readOr("");
  const preference =
    stored.length > 0 ? canonicalThemeId(stored) : DEFAULT_CORE_THEME_STATE.preference;
  const halvesRaw = readUnknown(storedThemeHalves);
  const half = (appearance: "light" | "dark") => {
    const id = isRecord(halvesRaw) ? halvesRaw[appearance] : null;
    return typeof id === "string" ? canonicalThemeId(id) : null;
  };
  const halves = { light: half("light"), dark: half("dark") };
  const customThemes = parseStoredThemes(readUnknown(storedCustomThemes));
  const storedMode = storedAppearanceMode.readOr("");
  const followSystem = storedThemeFollowSystem.readOr("");
  // The last published set paints the first frame; the environment's own arrives on connect.
  const environmentThemes = parseStoredThemes(readUnknown(storedEnvironmentThemes));
  const base: CoreThemeState = {
    preference,
    appearanceMode: "system",
    halves,
    customThemes,
    environmentThemes,
  };
  // apps/web's readAppearanceModePreference: the saved mode, else the older follow-system flag
  // (following by default when the theme is "system"), else the theme's own appearance. A theme
  // it can't resolve yet counts as "system" there.
  const theme =
    preference === "light" || preference === "dark" || findTheme(base, preference) !== null
      ? preference
      : "system";
  const followsSystem =
    followSystem === "true" ? true : followSystem === "false" ? false : theme === "system";
  const appearanceMode: CoreAppearanceMode =
    storedMode === "system" || storedMode === "light" || storedMode === "dark"
      ? storedMode
      : followsSystem
        ? "system"
        : theme === "light" || theme === "dark"
          ? theme
          : (legacyThemeAppearance(stored) ?? findTheme(base, theme)?.appearance ?? "light");
  return { ...base, appearanceMode };
}

function storedThemeEntry(theme: CoreThemeDefinition) {
  return {
    id: theme.id,
    label: theme.label,
    appearance: theme.appearance,
    colors: theme.colors,
    ...(theme.variants ? { variants: theme.variants } : {}),
    ...(theme.collection ? { collection: theme.collection } : {}),
    ...(theme.css ? { css: theme.css } : {}),
    ...(theme.syntax ? { syntax: theme.syntax } : {}),
  };
}

const writeThemeState = Effect.fnUntraced(function* (
  previous: CoreThemeState,
  next: CoreThemeState,
) {
  if (previous.preference !== next.preference) yield* storedThemePreference.set(next.preference);
  if (previous.appearanceMode !== next.appearanceMode) {
    yield* storedAppearanceMode.set(next.appearanceMode);
  }
  if (previous.halves !== next.halves) {
    const halves = {
      ...(next.halves.light ? { light: next.halves.light } : {}),
      ...(next.halves.dark ? { dark: next.halves.dark } : {}),
    };
    yield* Object.keys(halves).length > 0
      ? storedThemeHalves.set(halves)
      : storedThemeHalves.remove;
  }
  if (previous.customThemes !== next.customThemes) {
    // Entries apps/web wrote that this app can't read stay where they were.
    const known = new Set(previous.customThemes.map((theme) => theme.id));
    const raw = readUnknown(storedCustomThemes);
    const untouched = Array.isArray(raw)
      ? raw.filter(
          (entry) => !(isRecord(entry) && typeof entry.id === "string" && known.has(entry.id)),
        )
      : [];
    yield* storedCustomThemes.set([...untouched, ...next.customThemes.map(storedThemeEntry)]);
  }
});

const systemDarkChanges: Stream.Stream<boolean> = Stream.callback<boolean>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        Queue.offerUnsafe(queue, false);
        return null;
      }
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = (event: MediaQueryListEvent) => Queue.offerUnsafe(queue, event.matches);
      Queue.offerUnsafe(queue, media.matches);
      media.addEventListener("change", onChange);
      return { media, onChange };
    }),
    (listener) =>
      Effect.sync(() => listener?.media.removeEventListener("change", listener.onChange)),
  ),
);

const checkFontFamily = (input: { readonly family: string; readonly monospace: boolean }) =>
  Effect.sync(() => {
    if (input.family.trim().length === 0) return null;
    if (!isFontFamilyAvailable(input.family)) {
      return asText(msg`${{ family: input.family.trim() }} isn't installed on this device.`);
    }
    if (input.monospace && !isMonospaceFamily(input.family)) {
      return asText(msg`"${{ font: input.family.trim() }}" isn't monospace`);
    }
    return null;
  });

export const readTextFile = (file: File) =>
  Effect.tryPromise({
    try: () => file.text(),
    catch: (cause) => new TextFileReadError({ fileName: file.name, cause }),
  });

function speechStatusFrom(status: EnvironmentSpeechStatus): CoreSpeechStatus {
  if (!status.supported) {
    return {
      supported: false,
      reason: status.reason,
      modelId: "",
      model: "",
      state: "missing-model",
      supportsStreaming: false,
      supportsTranslation: false,
      supportsLanguageDetection: false,
      languages: [],
      acceleration: "auto",
      modelUnloadTimeout: "min_15",
      gpuDevices: [],
      benchmarkTier: null,
      supportsModelLinking: false,
    };
  }
  return {
    supported: true,
    reason: null,
    modelId: status.modelId,
    model: status.model,
    state: status.state,
    supportsStreaming: status.supportsStreaming,
    supportsTranslation: status.supportsTranslation,
    supportsLanguageDetection: status.supportsLanguageDetection ?? false,
    languages: [...(status.languages ?? [])],
    acceleration: status.acceleration,
    modelUnloadTimeout: status.modelUnloadTimeout,
    ...(status.modelLoadState === undefined ? {} : { modelLoadState: status.modelLoadState }),
    gpuDevices: status.gpuDevices.map((device) => ({ id: device.id, name: device.name })),
    benchmarkTier: status.benchmarkTier,
    supportsModelLinking: status.supportsModelLinking === true,
  };
}

function speechModelsFrom(models: EnvironmentSpeechModels): ReadonlyArray<CoreSpeechModel> {
  return models.models.map((model) => ({
    id: model.id,
    name: model.name,
    description: model.description,
    size: model.size,
    languages: [...model.languages],
    accuracy: model.accuracy,
    speed: model.speed,
    recommended: model.recommended,
    active: model.active,
    state: model.state,
    downloaded: model.downloaded ?? null,
    supportsStreaming: model.supportsStreaming,
    supportsLanguageDetection: model.supportsLanguageDetection,
    supportsTranslation: model.supportsTranslation,
    ...(model.benchmark === undefined ? {} : { benchmark: model.benchmark }),
    ...(model.linkedFrom === undefined ? {} : { linkedFrom: model.linkedFrom }),
  }));
}

// In Electron the desktop keeps client settings in its own store, as apps/web's localApi does.
const loadClientSettings = Effect.gen(function* () {
  const stored = storedClientSettings.readOr(DEFAULT_CLIENT_SETTINGS);
  const bridge = yield* DesktopBridgeRef;
  if (bridge === undefined) return stored;
  const saved = yield* Effect.tryPromise({
    try: () => bridge.getClientSettings(),
    catch: (cause) => new DesktopBridgeError({ operation: "getClientSettings", cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not read the desktop client settings.", { error }),
    ),
    Effect.orElseSucceed(() => null),
  );
  return saved ?? stored;
});

/** The saved UI language, read before the app mounts so its first paint is in that language. */
export const savedLanguage: Effect.Effect<string> = loadClientSettings.pipe(
  Effect.map((settings) => settings.language),
);

/**
 * Saved settings this build can't read, as a newer apps/web may write. apps/web never replaces
 * them with defaults, so neither does this app: changes then last for the session only.
 */
export const unreadableStoredClientSettings = (): boolean => {
  try {
    return (
      window.localStorage.getItem(CLIENT_SETTINGS_STORAGE_KEY) !== null &&
      Option.isNone(storedClientSettings.read())
    );
  } catch {
    return false;
  }
};

const saveClientSettings = Effect.fn("SettingsCoreApi.saveClientSettings")(function* (
  settings: ClientSettings,
) {
  const bridge = yield* DesktopBridgeRef;
  if (bridge === undefined) {
    return unreadableStoredClientSettings()
      ? yield* Effect.logWarning("Kept saved client settings this version can't read.")
      : yield* storedClientSettings.set(settings);
  }
  yield* Effect.tryPromise({
    try: () => bridge.setClientSettings(settings),
    catch: (cause) => new DesktopBridgeError({ operation: "setClientSettings", cause }),
  }).pipe(Effect.ignore({ log: "Warn" }));
});

export const makeDeviceStores = Effect.gen(function* () {
  const client = yield* SubscriptionRef.make(yield* loadClientSettings);
  const device = yield* SubscriptionRef.make(readDevicePreferences());
  const themeReadFailed = !localStorageReadable();
  const theme = yield* SubscriptionRef.make(readThemeState());
  return {
    clientSettings: SubscriptionRef.changes(client),
    updateClientSettings: Effect.fn("SettingsCoreApi.updateClientSettings")(function* (
      patch: ClientSettingsPatch,
    ) {
      // apps/web's localSidebarRowLayoutSetAt: a layout edited here outranks agent sets before it.
      const now = DateTime.formatIso(yield* DateTime.now);
      const next = yield* SubscriptionRef.updateAndGet(client, (current) =>
        mergeClientSettings(
          current,
          patch.sidebarRowLayout !== undefined && patch.sidebarRowLayoutSetAt === undefined
            ? {
                ...patch,
                sidebarRowLayoutSetAt: sidebarRowLayoutEditedAt(current.sidebarRowLayoutSetAt, now),
              }
            : patch,
        ),
      );
      yield* saveClientSettings(next);
    }),
    // apps/web's adoptAgentSidebarRowLayout: compared again once queued, so a local edit wins.
    adoptAgentSidebarRowLayout: Effect.fn("SettingsCoreApi.adoptAgentSidebarRowLayout")(
      function* (newest: {
        readonly layout: ClientSettings["sidebarRowLayout"];
        readonly setAt: string;
      }) {
        const current = yield* SubscriptionRef.get(client);
        if (current.sidebarRowLayoutSetAt >= newest.setAt) return;
        const next = yield* SubscriptionRef.updateAndGet(client, (latest) =>
          latest.sidebarRowLayoutSetAt >= newest.setAt
            ? latest
            : mergeClientSettings(latest, {
                sidebarRowLayout: newest.layout,
                sidebarRowLayoutSetAt: newest.setAt,
              }),
        );
        yield* saveClientSettings(next);
      },
    ),
    devicePreferences: SubscriptionRef.changes(device),
    updateDevicePreferences: Effect.fn("SettingsCoreApi.updateDevicePreferences")(function* (
      patch: CoreDevicePreferencesPatch,
    ) {
      yield* SubscriptionRef.update(device, (current) => {
        const next = mergeDevicePreferences(current, patch);
        writeDevicePreferences(current, next);
        return next;
      });
    }),
    pendingCloudVoice: Effect.fn("SettingsCoreApi.pendingCloudVoice")(function* (
      patch: CoreDevicePreferencesPatch,
    ) {
      const current = yield* SubscriptionRef.get(device);
      const commit = writePendingCloudChoice(mergeDevicePreferences(current, patch));
      yield* SubscriptionRef.set(device, readDevicePreferences());
      return Effect.suspend(() =>
        commit() ? SubscriptionRef.set(device, readDevicePreferences()) : Effect.void,
      );
    }),
    themeState: SubscriptionRef.changes(theme),
    updateThemeState: Effect.fn("SettingsCoreApi.updateThemeState")(function* (
      patch: CoreThemeStatePatch,
    ) {
      const current = yield* SubscriptionRef.get(theme);
      const next = { ...current, ...patch };
      yield* writeThemeState(current, next);
      yield* SubscriptionRef.set(theme, next);
    }),
    themeRef: theme,
    /** The startup read of the theme failed, so it fell back to the default. */
    themeReadFailed,
  };
});

/**
 * apps/web's useEnvironmentTheme: the themes the primary environment publishes join the library
 * and are stored for the next launch. A server that can publish has none until its theme event.
 */
const followEnvironmentThemes = Effect.fn("SettingsCoreApi.followEnvironmentThemes")(function* (
  theme: SubscriptionRef.SubscriptionRef<CoreThemeState>,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  yield* serverConfig.config.pipe(
    ServerConfig.selectConfig(["environmentThemes", "environment"], (config) =>
      config.environmentThemes !== undefined
        ? config.environmentThemes
        : config.environment.capabilities.environmentThemes === true
          ? null
          : [],
    ),
    Stream.filter((themes) => themes !== null),
    Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    Stream.runForEach((published) =>
      Effect.gen(function* () {
        const environmentThemes =
          published.length === 0
            ? []
            : (yield* Effect.promise(
                () => import("../domain/settings/environmentThemes.ts"),
              )).publishedThemeDefinitions(published);
        yield* storedEnvironmentThemes.set(environmentThemes);
        yield* SubscriptionRef.update(theme, (current) => ({ ...current, environmentThemes }));
      }),
    ),
    Effect.forkScoped,
  );
});

/**
 * apps/web: a theme read that failed at startup is tried once more on the next frame, unless the
 * theme changed meanwhile. Missing preferences are valid and are not retried.
 */
export const retryThemeRead = Effect.fn("SettingsCoreApi.retryThemeRead")(function* (
  theme: SubscriptionRef.SubscriptionRef<CoreThemeState>,
) {
  const initial = yield* SubscriptionRef.get(theme);
  yield* nextFrame.pipe(
    Effect.andThen(
      SubscriptionRef.update(theme, (current) =>
        current === initial ? readThemeState() : current,
      ),
    ),
    Effect.forkScoped,
  );
});

const nextFrame = Effect.callback<void>((resume) => {
  const frame = requestAnimationFrame(() => resume(Effect.void));
  return Effect.sync(() => cancelAnimationFrame(frame));
});

const readAppliedGeneration = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const writeAppliedGeneration = (key: string, generation: string) => {
  try {
    window.localStorage.setItem(key, generation);
  } catch {
    // Storage refused; the generation stays unrecorded.
  }
};

/**
 * apps/web's startDefaultThemeAdoption: the primary environment's default theme and mode apply
 * once per time they are set, re-checked as published and installed themes change so a theme that
 * resolves late still applies.
 */
export const followDefaultTheme = Effect.fn("SettingsCoreApi.followDefaultTheme")(function* (
  theme: SubscriptionRef.SubscriptionRef<CoreThemeState>,
  update: (patch: CoreThemeStatePatch) => Effect.Effect<void>,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const defaults = serverConfig.config.pipe(
    ServerConfig.selectConfig(["settings", "environment"], (config) => ({
      environmentId: config.environment.environmentId,
      settings: config.settings,
    })),
  );
  yield* Stream.zipLatest(defaults, SubscriptionRef.changes(theme)).pipe(
    Stream.runForEach(([{ environmentId, settings }, state]) =>
      Effect.gen(function* () {
        const adoption = adoptDefaults(state, settings, environmentId, readAppliedGeneration);
        if (adoption.applied.length === 0) return;
        // apps/web's setTheme saves the current mode first, so a new theme can't infer another.
        if (adoption.patch.preference !== undefined) {
          yield* storedAppearanceMode.set(state.appearanceMode);
        }
        // Recorded before the change lands, so the theme change it causes finds it applied. Storage
        // that refuses the record only means the default applies again, as in apps/web.
        yield* Effect.sync(() => {
          for (const { key, generation } of adoption.applied)
            writeAppliedGeneration(key, generation);
        });
        yield* update(adoption.patch);
      }),
    ),
    Effect.forkScoped,
  );
});

/**
 * apps/web's adoptAgentSidebarRowLayout: like the theme, an agent's sidebar row layout applies
 * once per set, then local edits win. Read from every connected server, so hosted web, which has
 * no local environment, adopts it too.
 */
export const followAgentSidebarRowLayout = Effect.fn("SettingsCoreApi.followAgentSidebarRowLayout")(
  function* (
    configs: Stream.Stream<
      ReadonlyArray<{
        readonly settings: Pick<
          ServerSettings,
          "defaultSidebarRowLayout" | "defaultSidebarRowLayoutSetAt"
        >;
      }>
    >,
    stores: {
      readonly clientSettings: Stream.Stream<ClientSettings>;
      readonly adoptAgentSidebarRowLayout: (newest: {
        readonly layout: ClientSettings["sidebarRowLayout"];
        readonly setAt: string;
      }) => Effect.Effect<void>;
    },
  ) {
    yield* Stream.zipLatest(configs, stores.clientSettings).pipe(
      Stream.map(([servers, client]) =>
        newestAgentSidebarRowLayout(servers, client.sidebarRowLayoutSetAt),
      ),
      Stream.filter((newest) => newest !== null),
      Stream.changesWith((a, b) => a.setAt === b.setAt),
      Stream.runForEach(stores.adoptAgentSidebarRowLayout),
      Effect.forkScoped,
    );
  },
);

/** Every connected environment's server settings, as they change. */
const environmentServerSettings = Effect.gen(function* () {
  const environments = yield* Environments.Environments;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  return environments.entries.pipe(
    Stream.map((entries) => entries.map((entry) => entry.environmentId)),
    Stream.changesWith((a, b) => a.length === b.length && a.every((id, i) => id === b[i])),
    Stream.switchMap((ids) => {
      const known = new Map<EnvironmentId, ServerSettings>();
      return Stream.mergeAll(
        ids.map((id) =>
          servers.config(id).pipe(
            Stream.map((config) => [id, config?.settings ?? null] as const),
            Stream.changesWith(
              ([, a], [, b]) => a?.defaultSidebarRowLayoutSetAt === b?.defaultSidebarRowLayoutSetAt,
            ),
          ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.map(([id, settings]) => {
          if (settings === null) known.delete(id);
          else known.set(id, settings);
          return [...known.values()].map((entry) => ({ settings: entry }));
        }),
      );
    }),
  );
});

const make = Effect.gen(function* () {
  const microphone = yield* Microphone.Microphone;
  const speechPrewarm = yield* SpeechPrewarm.SpeechPrewarm;
  const { origin: pageOrigin } = yield* PageLocation;
  const desktop = yield* DesktopBridgeRef;
  const rpc = yield* T3Rpc.T3Rpc;
  const server = yield* ServerSettingsApi.ServerSettingsApi;
  const { themeRef, themeReadFailed, ...stores } = yield* makeDeviceStores;
  if (themeReadFailed) yield* retryThemeRead(themeRef);
  yield* followEnvironmentThemes(themeRef);
  yield* followDefaultTheme(themeRef, stores.updateThemeState);
  yield* followAgentSidebarRowLayout(yield* environmentServerSettings, stores);

  const serverState = server.serverState.pipe(
    Stream.mapError((cause) => new SettingsServerStateError({ cause })),
  );

  const environments = yield* Environments.Environments;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  // Speech goes to the environment this device's voice choice names, not the settings scope's.
  const speechGet = <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    environmentId: EnvironmentId,
  ) =>
    environments
      .rpc(environmentId)
      .http.execute(HttpClientRequest.get(path))
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.mapError((cause) => new SpeechReadError({ path, cause })),
      );
  const speechPost = (path: string, body: unknown, environmentId: EnvironmentId) =>
    environments
      .rpc(environmentId)
      .http.execute(HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // A failed model download names its reason, which the toast shows in place of the status.
            const response = cause._tag === "HttpClientError" ? cause.response : undefined;
            const body =
              response === undefined ? Option.none() : yield* Effect.option(response.json);
            const internal = Option.flatMap(body, decodeInternalError).pipe(
              Option.filter((error) => speechModelDownloadErrorDetail(error) !== undefined),
            );
            // So does a linked path that matches no model it could install.
            const unmatched = Option.flatMap(body, decodeRequestInvalidError).pipe(
              Option.filter((error) => error.reason === "speech_model_unmatched"),
            );
            return yield* new SpeechRequestError({
              path,
              cause: Option.getOrElse(
                Option.orElse(internal, () => unmatched),
                () => cause,
              ),
            });
          }),
        ),
      );

  /** The connection's failure and the call's both surface as this operation's failure. */
  const request = <A, E>(
    operation: SettingsCoreRequestError["operation"],
    run: (client: Effect.Success<typeof rpc.client>) => Effect.Effect<A, E>,
  ) =>
    rpc.client.pipe(
      Effect.flatMap(run),
      Effect.mapError((cause) => new SettingsCoreRequestError({ operation, cause })),
    );

  const voiceReadiness = yield* Stream.share(
    voiceReadinessChanges({
      preferences: stores.devicePreferences,
      connected: (environmentId) =>
        environments.entries.pipe(
          Stream.map((entries) =>
            entries.some(
              (entry) =>
                entry.environmentId === environmentId &&
                entry.phase === "connected" &&
                entry.enabled !== false,
            ),
          ),
        ),
      capable: (environmentId, capability) =>
        servers
          .config(environmentId)
          .pipe(Stream.map((config) => config?.environment.capabilities[capability] === true)),
      canDictate: (environmentId) =>
        environments.sessionGrants(environmentId).pipe(
          Effect.map(
            (grants) =>
              grants.authenticated && grants.scopes.includes(AuthOrchestrationOperateScope),
          ),
          Effect.orElseSucceed(() => false),
        ),
      supported: (environmentId) =>
        speechGet("/api/voice/status", EnvironmentSpeechStatus, environmentId).pipe(
          Effect.map((status) => status.supported),
          // A status that cannot be read still offers voice, as apps/web.
          Effect.orElseSucceed(() => true),
        ),
    }),
    { capacity: 1, strategy: "sliding", replay: 1, idleTimeToLive: "30 seconds" },
  );

  return {
    ...stores,
    voiceReadiness,
    serverState,
    updateServerSettings: Effect.fn("SettingsCoreApi.updateServerSettings")(function* (
      patch: typeof ClientServerSettingsPatch.Type,
    ) {
      return yield* server
        .updateServerSettings(patch)
        .pipe(
          Effect.mapError(
            (cause) => new SettingsCoreRequestError({ operation: "updateServerSettings", cause }),
          ),
        );
    }),
    upsertKeybinding: Effect.fn("SettingsCoreApi.upsertKeybinding")(function* (
      input: ServerUpsertKeybindingInput,
    ) {
      const result = yield* request("upsertKeybinding", (client) =>
        client[WS_METHODS.serverUpsertKeybinding]({ ...input, ...keybindingOverridesReply }),
      );
      return keybindingsOfReply(result);
    }),
    removeKeybinding: Effect.fn("SettingsCoreApi.removeKeybinding")(function* (
      input: ServerRemoveKeybindingInput,
    ) {
      const result = yield* request("removeKeybinding", (client) =>
        client[WS_METHODS.serverRemoveKeybinding]({ ...input, ...keybindingOverridesReply }),
      );
      return keybindingsOfReply(result);
    }),
    openInEditor: Effect.fn("SettingsCoreApi.openInEditor")(function* (input: {
      readonly path: string;
      readonly editor: EditorId;
    }) {
      yield* request("openInEditor", (client) =>
        client[WS_METHODS.shellOpenInEditor]({
          cwd: input.path,
          editor: input.editor,
          position: {},
        }),
      );
    }),
    licenses: rpc.http.execute(HttpClientRequest.get("/third-party-licenses.json")).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Unknown)),
      Effect.mapError((cause) => new LicenseManifestUnavailableError({ cause })),
      Effect.flatMap((body) =>
        Effect.try({
          try: () => toLicenseEntries(body),
          catch: (cause) => new LicenseManifestInvalidError({ cause }),
        }),
      ),
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(new LicenseManifestTimeoutError()),
      }),
    ),
    copyText,
    requestNotificationPermission,
    listMicrophones: microphone.devices,
    systemDark: systemDarkChanges,
    checkFontFamily,
    readTextFile,
    speechCatalog: (environmentId: EnvironmentId) =>
      Effect.all({
        status: speechGet("/api/voice/status", EnvironmentSpeechStatus, environmentId),
        // apps/web reads Handy's benchmarks with the catalog the page shows.
        models: speechGet("/api/voice/models?benchmarks=1", EnvironmentSpeechModels, environmentId),
      }).pipe(
        Effect.map(({ status, models }) => ({
          status: speechStatusFrom(status),
          models: speechModelsFrom(models),
        })),
      ),
    speechModelLoadState: (environmentId: EnvironmentId) =>
      speechGet("/api/voice/status", EnvironmentSpeechStatus, environmentId).pipe(
        Effect.map((status) => (status.supported ? (status.modelLoadState ?? null) : null)),
      ),
    voiceEnvironments: environments.entries.pipe(
      Stream.switchMap((entries) =>
        entries.length === 0
          ? Stream.succeed([])
          : Stream.zipLatestAll(
              ...entries.map((entry) =>
                servers.config(entry.environmentId).pipe(
                  Stream.prepend([null]),
                  Stream.map((config): CoreVoiceEnvironment => ({
                    environmentId: entry.environmentId,
                    label: Environments.environmentDisplayLabel(entry, entries),
                    connected: entry.phase === "connected",
                    disconnected: voiceDestinationDisconnected(entry.connectionPhase),
                    voiceTranscription:
                      config === null
                        ? null
                        : config.environment.capabilities.voiceTranscription === true,
                    localDefault:
                      entry.primary &&
                      primaryIsClientHost(pageOrigin, desktop) &&
                      entry.phase === "connected" &&
                      config?.environment.capabilities.voiceTranscription === true,
                    cloudVoiceTranscription:
                      config?.environment.capabilities.cloudVoiceTranscription === true,
                    ...cloudSpeechSecrets(config),
                  })),
                ),
              ),
            ),
      ),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    ),
    cloudSpeechKeys: (environmentId: EnvironmentId) =>
      speechGet("/api/voice/cloud/keys", CloudSpeechKeys, environmentId),
    cloudSpeechModels: (environmentId: EnvironmentId) =>
      speechGet("/api/voice/cloud/openrouter/models", CloudSpeechModels, environmentId).pipe(
        Effect.map(({ models }) => models),
      ),
    setCloudSpeechKey: Effect.fn("SettingsCoreApi.setCloudSpeechKey")(function* (
      environmentId: EnvironmentId,
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) {
      yield* speechPost(
        `/api/voice/cloud/${provider}/key`,
        { key: Redacted.isRedacted(key) ? Redacted.value(key) : key },
        environmentId,
      );
    }),
    runSpeechAction: Effect.fn("SettingsCoreApi.runSpeechAction")(function* (
      environmentId: EnvironmentId,
      action: CoreSpeechAction,
    ) {
      const post = (path: string, body: unknown) => speechPost(path, body, environmentId);
      if (
        action._tag === "Install" ||
        action._tag === "Select" ||
        action._tag === "Remove" ||
        action._tag === "UnloadTimeout" ||
        action._tag === "Unload"
      )
        speechPrewarm.forget(environmentId);
      switch (action._tag) {
        case "Download":
          return yield* post("/api/voice/models/download", { modelId: action.modelId });
        case "Install": {
          // apps/web's installEnvironmentSpeechModel: the download answers once it finishes.
          yield* post("/api/voice/models/download", { modelId: action.modelId });
          const { models } = yield* speechGet(
            "/api/voice/models",
            EnvironmentSpeechModels,
            environmentId,
          ).pipe(Effect.mapError(({ path, cause }) => new SpeechRequestError({ path, cause })));
          const installed = models.find((model) => model.id === action.modelId);
          return installed?.state === "installed" && !installed.active
            ? yield* post("/api/voice/models/select", { modelId: action.modelId })
            : undefined;
        }
        case "Select":
          return yield* post("/api/voice/models/select", { modelId: action.modelId });
        case "Remove":
          return yield* post("/api/voice/models/remove", { modelId: action.modelId });
        case "Cancel":
          return yield* post("/api/voice/models/cancel", { modelId: action.modelId });
        case "Acceleration":
          return yield* post("/api/voice/acceleration", {
            acceleration: action.acceleration,
          });
        case "UnloadTimeout":
          return yield* post("/api/voice/model-unload-timeout", {
            timeout: action.timeout,
          });
        case "Unload":
          return yield* post("/api/voice/models/unload", {});
        case "Link":
          return yield* post("/api/voice/models/link", { path: action.path });
      }
    }),
  };
});

export const layer = Layer.effect(SettingsCoreApi, make);
