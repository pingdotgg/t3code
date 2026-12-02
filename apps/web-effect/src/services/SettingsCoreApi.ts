import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  WS_METHODS,
  ClientServerSettingsPatch,
  type ClientSettings,
  type ClientSettingsPatch,
  EDITORS,
  EditorId,
  EnvironmentId,
  EnvironmentSpeechModels,
  EnvironmentSpeechStatus,
  CloudSpeechKeys,
  CloudSpeechModels,
  CloudSpeechProvider,
  type CloudSpeechModel,
  type ResolvedKeybindingsConfig,
  type ServerRemoveKeybindingInput,
  type ServerSettings,
  type ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import { desktopBridge } from "../lib/desktop.ts";
import { DesktopBridgeError } from "./connection/desktop.ts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  compileResolvedKeybindingRule,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";
import {
  decodeThirdPartyLicenseManifest,
  formatLicenseBundles,
  thirdPartyLicenseEntryKey,
} from "@t3tools/shared/thirdPartyLicenses";
import { msg } from "gt-i18n";
import { asText } from "../i18n/messages.ts";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import { storedJson, storedString, type StoredValue } from "../lib/storage.ts";

import {
  DEFAULT_CORE_DEVICE_PREFERENCES,
  errorMessage,
  type CoreDevicePreferences,
  type CoreDevicePreferencesPatch,
  type CoreLicenseEntry,
  type CoreMicrophone,
  type CoreServerState,
  type CoreSpeechAction,
  type CoreSpeechCatalog,
  type CoreSpeechModel,
  type CoreSpeechStatus,
  type NotificationPermission,
} from "../components/settings/CoreSettingsDomain.ts";
import { isFontFamilyAvailable, isMonospaceFamily } from "../components/settings/CoreAppearance.ts";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  DEFAULT_CORE_THEME_STATE,
  ENVIRONMENT_THEMES_STORAGE_KEY,
  findTheme,
  parseStoredThemes,
  resolveCoreTheme,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  THEME_STORAGE_KEY,
  type CoreAppearanceMode,
  type CoreThemeDefinition,
  type CoreThemeState,
  type CoreThemeStatePatch,
} from "../components/settings/CoreThemes.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as ServerSettingsApi from "./ServerSettingsApi.ts";
import * as T3Rpc from "./T3Rpc.ts";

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

class SpeechReadError extends Schema.TaggedError<SpeechReadError>()("SpeechReadError", {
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
class KeybindingInvalidError extends Schema.TaggedError<KeybindingInvalidError>()(
  "KeybindingInvalidError",
  {},
) {
  override get message(): string {
    return "Invalid keybinding.";
  }
}

type LicenseManifestError =
  | LicenseManifestUnavailableError
  | LicenseManifestInvalidError
  | LicenseManifestTimeoutError;
type KeybindingError = SettingsCoreRequestError | KeybindingInvalidError;

/**
 * The text Settings shows for a failure, as it read when the service failed with strings:
 * server failures keep their own detail, which lives only in `cause`.
 */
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
    case "SettingsCoreRequestError":
    case "LicenseManifestInvalidError":
    case "SpeechRequestError":
      return errorMessage(error.cause);
    default:
      return error.message;
  }
}

export class SettingsCoreApi extends Context.Service<
  SettingsCoreApi,
  {
    /** Device client settings (the apps/web `t3code:client-settings:v1` store): current, then each change. */
    readonly clientSettings: Stream.Stream<ClientSettings>;
    readonly updateClientSettings: (patch: ClientSettingsPatch) => Effect.Effect<void>;
    readonly devicePreferences: Stream.Stream<CoreDevicePreferences>;
    readonly updateDevicePreferences: (patch: CoreDevicePreferencesPatch) => Effect.Effect<void>;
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
    /** The environment's speech status and model catalog, from its /api/voice endpoints. */
    readonly speechCatalog: Effect.Effect<CoreSpeechCatalog, SpeechReadError>;
    readonly runSpeechAction: (action: CoreSpeechAction) => Effect.Effect<void, SpeechRequestError>;
    /** Which cloud speech providers have an API key saved on the environment. */
    readonly cloudSpeechKeys: Effect.Effect<CloudSpeechKeys, SpeechReadError>;
    /** OpenRouter's transcription models, which the environment fetches from OpenRouter. */
    readonly cloudSpeechModels: Effect.Effect<ReadonlyArray<CloudSpeechModel>, SpeechReadError>;
    /** Saves (or with null removes) a provider's API key on the environment. */
    readonly setCloudSpeechKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | null,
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
const storedClientSettings = storedJson(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsSchema);
const storedTypographyAdvanced = storedJson(TYPOGRAPHY_ADVANCED_STORAGE_KEY, Schema.Boolean);
const storedVoiceAudioGrant = storedJson(VOICE_AUDIO_GRANT_KEY, Schema.Unknown);
const storedVoiceCleanupGrant = storedJson(VOICE_CLEANUP_GRANT_KEY, Schema.Unknown);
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

/** Reads apps/web's voice consent grants, including choices only apps/web can make (cloud, device). */
const isCloudSpeechProvider = Schema.is(CloudSpeechProvider);

function readVoicePreferences(): Pick<
  CoreDevicePreferences,
  | "voiceDestination"
  | "voiceEnvironmentId"
  | "voiceCloudProvider"
  | "voiceCloudModel"
  | "voiceCleanupEnabled"
> {
  const choice = readUnknown(storedVoiceAudioGrant);
  const grant =
    isRecord(choice) && isRecord(choice.pending)
      ? choice.pending
      : isRecord(choice)
        ? choice
        : null;
  const destination = grant && isRecord(grant.destination) ? grant.destination : null;
  const kind = destination?.kind;
  // apps/web's stored grant is untyped JSON; its environment id is trusted as written.
  const environmentId =
    destination && typeof destination.environmentId === "string"
      ? EnvironmentId.make(destination.environmentId)
      : null;
  const cleanup = readUnknown(storedVoiceCleanupGrant);
  return {
    voiceDestination:
      kind === "environment" || kind === "cloud" || kind === "device" ? kind : "off",
    voiceEnvironmentId: environmentId,
    voiceCloudProvider:
      kind === "cloud" && isCloudSpeechProvider(destination?.provider)
        ? destination.provider
        : null,
    voiceCloudModel:
      kind === "cloud" && typeof destination?.model === "string" ? destination.model : null,
    voiceCleanupEnabled: typeof cleanup === "string" && cleanup.length > 0,
  };
}

function readDevicePreferences(): CoreDevicePreferences {
  return {
    typographyAdvanced: storedTypographyAdvanced.readOr(false),
    ...readVoicePreferences(),
  };
}

function writeDevicePreferences(previous: CoreDevicePreferences, next: CoreDevicePreferences) {
  if (previous.typographyAdvanced !== next.typographyAdvanced) {
    storedTypographyAdvanced.write(next.typographyAdvanced);
  }
  if (
    previous.voiceDestination !== next.voiceDestination ||
    previous.voiceEnvironmentId !== next.voiceEnvironmentId ||
    previous.voiceCloudProvider !== next.voiceCloudProvider ||
    previous.voiceCloudModel !== next.voiceCloudModel
  ) {
    const environmentId = next.voiceEnvironmentId;
    const destination =
      next.voiceDestination === "device"
        ? { kind: "device" }
        : environmentId === null
          ? null
          : next.voiceDestination === "environment"
            ? { kind: "environment", environmentId }
            : next.voiceDestination === "cloud" && next.voiceCloudProvider !== null
              ? {
                  kind: "cloud",
                  provider: next.voiceCloudProvider,
                  environmentId,
                  ...(next.voiceCloudProvider === "openrouter" && next.voiceCloudModel
                    ? { model: next.voiceCloudModel }
                    : {}),
                }
              : null;
    const value = destination === null ? "off" : { id: newGrantId(), destination };
    storedVoiceAudioGrant.write(value);
  }
  if (previous.voiceCleanupEnabled !== next.voiceCleanupEnabled) {
    storedVoiceCleanupGrant.write(next.voiceCleanupEnabled ? newGrantId() : null);
  }
}

function mergeClientSettings(current: ClientSettings, patch: ClientSettingsPatch): ClientSettings {
  return { ...current, ...patch };
}

function mergeDevicePreferences(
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

const copyText = (text: string) =>
  Effect.tryPromise({
    try: () => navigator.clipboard.writeText(text),
    catch: (cause) => new ClipboardWriteError({ cause }),
  });

const requestNotificationPermission: Effect.Effect<NotificationPermission> = Effect.suspend(() => {
  if (typeof Notification === "undefined" || !window.isSecureContext) {
    return Effect.succeed("unsupported" as const);
  }
  return Effect.tryPromise({
    try: () => Notification.requestPermission(),
    catch: () => "unsupported" as const,
  }).pipe(Effect.orElseSucceed(() => "unsupported" as const));
});

const listMicrophones: Effect.Effect<ReadonlyArray<CoreMicrophone>> = Effect.suspend(() => {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return Effect.succeed([]);
  }
  return Effect.tryPromise({
    try: () => navigator.mediaDevices.enumerateDevices(),
    catch: () => "unavailable" as const,
  }).pipe(
    Effect.map((devices) =>
      devices
        .filter((device) => device.kind === "audioinput")
        .map((device) => ({ deviceId: device.deviceId, label: device.label })),
    ),
    Effect.orElseSucceed(() => []),
  );
});

/** The stored theme as it resolves now, so the first paint matches what the theme store applies. */
export const readResolvedTheme = () =>
  resolveCoreTheme(
    readThemeState(),
    typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

function readThemeState(): CoreThemeState {
  const stored = storedThemePreference.readOr("");
  const preference = stored.length > 0 ? stored : DEFAULT_CORE_THEME_STATE.preference;
  const halvesRaw = readUnknown(storedThemeHalves);
  const halves = {
    light: isRecord(halvesRaw) && typeof halvesRaw.light === "string" ? halvesRaw.light : null,
    dark: isRecord(halvesRaw) && typeof halvesRaw.dark === "string" ? halvesRaw.dark : null,
  };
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
  const appearanceMode: CoreAppearanceMode =
    storedMode === "system" || storedMode === "light" || storedMode === "dark"
      ? storedMode
      : followSystem === "true" || preference === "system"
        ? "system"
        : preference === "light" || preference === "dark"
          ? preference
          : (findTheme(base, preference)?.appearance ?? "system");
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

const readTextFile = (file: File) =>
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
    gpuDevices: status.gpuDevices.map((device) => ({ id: device.id, name: device.name })),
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
  }));
}

// In Electron the desktop keeps client settings in its own store, as apps/web's localApi does.
const loadClientSettings = Effect.gen(function* () {
  const stored = storedClientSettings.readOr(DEFAULT_CLIENT_SETTINGS);
  if (desktopBridge === undefined) return stored;
  const bridge = desktopBridge;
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

const saveClientSettings = (settings: ClientSettings): Effect.Effect<void> => {
  const bridge = desktopBridge;
  return bridge === undefined
    ? storedClientSettings.set(settings)
    : Effect.tryPromise({
        try: () => bridge.setClientSettings(settings),
        catch: (cause) => new DesktopBridgeError({ operation: "setClientSettings", cause }),
      }).pipe(Effect.ignore({ log: "Warn" }));
};

const makeDeviceStores = Effect.gen(function* () {
  const client = yield* SubscriptionRef.make(yield* loadClientSettings);
  const device = yield* SubscriptionRef.make(readDevicePreferences());
  const theme = yield* SubscriptionRef.make(readThemeState());
  return {
    clientSettings: SubscriptionRef.changes(client),
    updateClientSettings: Effect.fn("SettingsCoreApi.updateClientSettings")(function* (
      patch: ClientSettingsPatch,
    ) {
      const next = yield* SubscriptionRef.updateAndGet(client, (current) =>
        mergeClientSettings(current, patch),
      );
      yield* saveClientSettings(next);
    }),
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
                () => import("../components/settings/environmentThemes.ts"),
              )).publishedThemeDefinitions(published);
        yield* storedEnvironmentThemes.set(environmentThemes);
        yield* SubscriptionRef.update(theme, (current) => ({ ...current, environmentThemes }));
      }),
    ),
    Effect.forkScoped,
  );
});

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const server = yield* ServerSettingsApi.ServerSettingsApi;
  const { themeRef, ...stores } = yield* makeDeviceStores;
  yield* followEnvironmentThemes(themeRef);

  const serverState = server.serverState.pipe(
    Stream.mapError((cause) => new SettingsServerStateError({ cause })),
  );

  const speechGet = <A, I>(path: string, schema: Schema.Codec<A, I>) =>
    rpc.http.execute(HttpClientRequest.get(path)).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.mapError((cause) => new SpeechReadError({ path, cause })),
    );
  const speechPost = (path: string, body: unknown) =>
    rpc.http
      .execute(HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new SpeechRequestError({ path, cause })),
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

  return {
    ...stores,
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
        client[WS_METHODS.serverUpsertKeybinding](input),
      );
      return result.keybindings;
    }),
    removeKeybinding: Effect.fn("SettingsCoreApi.removeKeybinding")(function* (
      input: ServerRemoveKeybindingInput,
    ) {
      const result = yield* request("removeKeybinding", (client) =>
        client[WS_METHODS.serverRemoveKeybinding](input),
      );
      return result.keybindings;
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
    listMicrophones,
    systemDark: systemDarkChanges,
    checkFontFamily,
    readTextFile,
    speechCatalog: Effect.all({
      status: speechGet("/api/voice/status", EnvironmentSpeechStatus),
      models: speechGet("/api/voice/models", EnvironmentSpeechModels),
    }).pipe(
      Effect.map(({ status, models }) => ({
        status: speechStatusFrom(status),
        models: speechModelsFrom(models),
      })),
    ),
    cloudSpeechKeys: speechGet("/api/voice/cloud/keys", CloudSpeechKeys),
    cloudSpeechModels: speechGet("/api/voice/cloud/openrouter/models", CloudSpeechModels).pipe(
      Effect.map(({ models }) => models),
    ),
    setCloudSpeechKey: Effect.fn("SettingsCoreApi.setCloudSpeechKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | null,
    ) {
      yield* speechPost(`/api/voice/cloud/${provider}/key`, {
        key: key === null ? null : Redacted.value(key),
      });
    }),
    runSpeechAction: Effect.fn("SettingsCoreApi.runSpeechAction")(function* (
      action: CoreSpeechAction,
    ) {
      switch (action._tag) {
        case "Download":
          return yield* speechPost("/api/voice/models/download", { modelId: action.modelId });
        case "Select":
          return yield* speechPost("/api/voice/models/select", { modelId: action.modelId });
        case "Remove":
          return yield* speechPost("/api/voice/models/remove", { modelId: action.modelId });
        case "Cancel":
          return yield* speechPost("/api/voice/models/cancel", { modelId: action.modelId });
        case "Acceleration":
          return yield* speechPost("/api/voice/acceleration", {
            acceleration: action.acceleration,
          });
        case "UnloadTimeout":
          return yield* speechPost("/api/voice/model-unload-timeout", {
            timeout: action.timeout,
          });
      }
    }),
  };
});

export const layer = Layer.effect(SettingsCoreApi, make);

function sameKeybindingTarget(
  rule: ResolvedKeybindingsConfig[number],
  target: ServerRemoveKeybindingInput,
): boolean {
  const shortcut = parseKeybindingShortcut(target.key);
  const when = target.when ? parseKeybindingWhenExpression(target.when) : undefined;
  return (
    rule.command === target.command &&
    shortcut !== null &&
    JSON.stringify(rule.shortcut) === JSON.stringify(shortcut) &&
    JSON.stringify(rule.whenAst ?? null) === JSON.stringify(when ?? null)
  );
}

export const MEMORY_CORE_SERVER_STATE: CoreServerState = {
  environmentId: memoryEnvironmentId,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data
  environmentLabel: "Memory",
  serverVersion: "0.0.0-memory",
  platformOs: "darwin",
  settings: DEFAULT_SERVER_SETTINGS,
  keybindings: [],
  keybindingsConfigPath: "/home/memory/.t3/keybindings.json",
  keybindingIssues: [],
  availableEditors: ["vscode"],
  agentFeedback: true,
  fastWorktreeCheckout: true,
  voiceTranscription: true,
  cloudVoiceTranscription: true,
  secretProviders: true,
  textGenerators: true,
  managedOrganization: null,
  managedSupportUrl: null,
};

const checkFontFamilyMemory = (input: { readonly family: string; readonly monospace: boolean }) =>
  Effect.succeed(
    input.family.trim() === "Missing Font"
      ? asText(msg`${{ family: "Missing Font" }} isn't installed on this device.`)
      : null,
  );

const MEMORY_CLOUD_MODELS: ReadonlyArray<CloudSpeechModel> = [
  { id: "openai/whisper-large-v3", name: "Whisper Large v3" },
  { id: "mistralai/voxtral-small", name: "Voxtral Small" },
];

const MEMORY_SPEECH_CATALOG: CoreSpeechCatalog = {
  status: {
    supported: true,
    reason: null,
    modelId: "base-en",
    model: "Base (English)",
    state: "ready",
    supportsStreaming: true,
    supportsTranslation: true,
    supportsLanguageDetection: true,
    languages: ["en", "de", "fr"],
    acceleration: "auto",
    modelUnloadTimeout: "min_15",
    gpuDevices: [{ id: "gpu:0", name: "Memory GPU" }],
  },
  models: [
    {
      id: "base-en",
      name: "Base (English)",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data
      description: "Fast and small.",
      size: 150_000_000,
      languages: ["en"],
      accuracy: 0.8,
      speed: 0.9,
      recommended: false,
      active: true,
      state: "installed",
      downloaded: null,
    },
    {
      id: "large",
      name: "Large",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data
      description: "Most accurate, many languages.",
      size: 1_500_000_000,
      languages: ["en", "de", "fr"],
      accuracy: 0.95,
      speed: 0.4,
      recommended: true,
      active: false,
      state: "downloadable",
      downloaded: null,
    },
  ],
};

function applyMemorySpeechAction(
  catalog: CoreSpeechCatalog,
  action: CoreSpeechAction,
): CoreSpeechCatalog {
  switch (action._tag) {
    case "Download":
    case "Remove":
      return {
        ...catalog,
        models: catalog.models.map((model) =>
          model.id === action.modelId
            ? { ...model, state: action._tag === "Download" ? "installed" : "downloadable" }
            : model,
        ),
      };
    case "Select": {
      const model = catalog.models.find((candidate) => candidate.id === action.modelId);
      return {
        status: model
          ? { ...catalog.status, modelId: model.id, model: model.name, languages: model.languages }
          : catalog.status,
        models: catalog.models.map((candidate) => ({
          ...candidate,
          active: candidate.id === action.modelId,
        })),
      };
    }
    case "Cancel":
      return catalog;
    case "Acceleration":
      return { ...catalog, status: { ...catalog.status, acceleration: action.acceleration } };
    case "UnloadTimeout":
      return { ...catalog, status: { ...catalog.status, modelUnloadTimeout: action.timeout } };
  }
}

/** In-memory settings for play tests: device stores start at their defaults, nothing touches storage. */
export const makeMemory = (options?: {
  readonly server?: Partial<CoreServerState>;
  readonly client?: Partial<ClientSettings>;
  readonly theme?: Partial<CoreThemeState>;
}) =>
  Layer.effect(
    SettingsCoreApi,
    Effect.gen(function* () {
      const client = yield* SubscriptionRef.make<ClientSettings>({
        ...DEFAULT_CLIENT_SETTINGS,
        ...options?.client,
      });
      const device = yield* SubscriptionRef.make(DEFAULT_CORE_DEVICE_PREFERENCES);
      const theme = yield* SubscriptionRef.make<CoreThemeState>({
        ...DEFAULT_CORE_THEME_STATE,
        ...options?.theme,
      });
      const speech = yield* SubscriptionRef.make<CoreSpeechCatalog>(MEMORY_SPEECH_CATALOG);
      const cloudKeys = yield* SubscriptionRef.make<CloudSpeechKeys>({
        openai: false,
        xai: true,
        openrouter: false,
      });
      const server = yield* SubscriptionRef.make<CoreServerState>({
        ...MEMORY_CORE_SERVER_STATE,
        ...options?.server,
      });
      const editKeybindings = (
        edit: (current: ResolvedKeybindingsConfig) => ResolvedKeybindingsConfig,
      ) =>
        SubscriptionRef.modify(server, (state) => {
          const keybindings = edit(mergeWithDefaultKeybindings(state.keybindings));
          return [keybindings, { ...state, keybindings }] as const;
        });
      return {
        clientSettings: SubscriptionRef.changes(client),
        updateClientSettings: Effect.fn("SettingsCoreApiMemory.updateClientSettings")(function* (
          patch: ClientSettingsPatch,
        ) {
          yield* SubscriptionRef.update(client, (current) => mergeClientSettings(current, patch));
        }),
        devicePreferences: SubscriptionRef.changes(device),
        updateDevicePreferences: Effect.fn("SettingsCoreApiMemory.updateDevicePreferences")(
          function* (patch: CoreDevicePreferencesPatch) {
            yield* SubscriptionRef.update(device, (current) =>
              mergeDevicePreferences(current, patch),
            );
          },
        ),
        serverState: SubscriptionRef.changes(server),
        updateServerSettings: Effect.fn("SettingsCoreApiMemory.updateServerSettings")(function* (
          patch: typeof ClientServerSettingsPatch.Type,
        ) {
          return yield* SubscriptionRef.modify(server, (state) => {
            const settings = applyServerSettingsPatch(state.settings, patch);
            return [settings, { ...state, settings }] as const;
          });
        }),
        upsertKeybinding: Effect.fn("SettingsCoreApiMemory.upsertKeybinding")(function* (
          input: ServerUpsertKeybindingInput,
        ) {
          const compiled = compileResolvedKeybindingRule(input);
          if (!compiled) return yield* new KeybindingInvalidError();
          const replace = input.replace;
          return yield* editKeybindings((current) => [
            ...current.filter((rule) => !replace || !sameKeybindingTarget(rule, replace)),
            compiled,
          ]);
        }),
        removeKeybinding: Effect.fn("SettingsCoreApiMemory.removeKeybinding")(function* (
          input: ServerRemoveKeybindingInput,
        ) {
          return yield* editKeybindings((current) =>
            current.filter((rule) => !sameKeybindingTarget(rule, input)),
          );
        }),
        openInEditor: Effect.fn("SettingsCoreApiMemory.openInEditor")(function* () {}),
        licenses: Effect.succeed([
          {
            key: "effect",
            name: "effect",
            version: "4.0.0",
            license: "MIT",
            bundles: "Web",
            // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data
            noticeText: "MIT License\n\nCopyright (c) Effectful Technologies Inc.",
            sourceUrl: "https://github.com/Effect-TS/effect",
            // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data
            searchText: "effect 4.0.0 mit web",
          },
        ]),
        copyText: Effect.fn("SettingsCoreApiMemory.copyText")(function* () {}),
        requestNotificationPermission: Effect.succeed("granted" as const),
        listMicrophones: Effect.succeed([
          // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data
          { deviceId: "mic-1", label: "Studio Microphone" },
        ]),
        themeState: SubscriptionRef.changes(theme),
        updateThemeState: Effect.fn("SettingsCoreApiMemory.updateThemeState")(function* (
          patch: CoreThemeStatePatch,
        ) {
          yield* SubscriptionRef.update(theme, (current) => ({ ...current, ...patch }));
        }),
        systemDark: Stream.succeed(false),
        checkFontFamily: checkFontFamilyMemory,
        readTextFile,
        speechCatalog: SubscriptionRef.get(speech),
        cloudSpeechKeys: SubscriptionRef.get(cloudKeys),
        cloudSpeechModels: Effect.succeed(MEMORY_CLOUD_MODELS),
        setCloudSpeechKey: Effect.fn("SettingsCoreApiMemory.setCloudSpeechKey")(function* (
          provider: CloudSpeechProvider,
          key: Redacted.Redacted<string> | null,
        ) {
          yield* SubscriptionRef.update(cloudKeys, (keys) => ({
            ...keys,
            [provider]: key !== null,
          }));
        }),
        runSpeechAction: Effect.fn("SettingsCoreApiMemory.runSpeechAction")(function* (
          action: CoreSpeechAction,
        ) {
          yield* SubscriptionRef.update(speech, (catalog) =>
            applyMemorySpeechAction(catalog, action),
          );
        }),
      };
    }),
  );

export const layerMemory = makeMemory();

/** Tests: the memory settings' server half as the environment's ServerSettingsApi. */
export const layerServerSettingsFromMemory = Layer.effect(
  ServerSettingsApi.ServerSettingsApi,
  Effect.map(SettingsCoreApi, (core) =>
    ServerSettingsApi.ServerSettingsApi.of({
      serverState: core.serverState.pipe(
        Stream.mapError((cause) => new ServerSettingsApi.ServerSettingsStateError({ cause })),
      ),
      updateServerSettings: Effect.fn("SettingsCoreApiMemory.serverSettings.update")(
        function* (patch) {
          return yield* core
            .updateServerSettings(patch)
            .pipe(
              Effect.mapError(
                (cause) => new ServerSettingsApi.ServerSettingsUpdateError({ cause }),
              ),
            );
        },
      ),
    }),
  ),
);
