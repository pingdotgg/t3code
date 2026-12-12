import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ClientServerSettingsPatch,
  type ClientSettings,
  type ClientSettingsPatch,
  CloudSpeechKeys,
  CloudSpeechProvider,
  type CloudSpeechModel,
  type ResolvedKeybindingsConfig,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
  type SecretReference,
} from "@t3tools/contracts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  compileResolvedKeybindingRule,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";
import { msg } from "gt-i18n";
import { asText } from "../i18n/messages.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  DEFAULT_CORE_DEVICE_PREFERENCES,
  type CoreDevicePreferencesPatch,
  type CoreServerState,
  type CoreSpeechAction,
  type CoreSpeechCatalog,
} from "../domain/settings/CoreSettingsDomain.ts";
import {
  DEFAULT_CORE_THEME_STATE,
  type CoreThemeState,
  type CoreThemeStatePatch,
} from "../domain/settings/CoreThemes.ts";
import * as ServerSettingsApi from "./ServerSettingsApi.ts";
import {
  type CoreVoiceEnvironment,
  KeybindingInvalidError,
  SettingsCoreApi,
  mergeClientSettings,
  voiceReadinessChanges,
  mergeDevicePreferences,
  readTextFile,
} from "./SettingsCoreApi.ts";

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
  managedTelemetryOff: false,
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

export const MEMORY_SPEECH_CATALOG: CoreSpeechCatalog = {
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
    modelLoadState: "loaded",
    gpuDevices: [{ id: "0", name: "Memory GPU" }],
    benchmarkTier: "accelerated",
    supportsModelLinking: true,
  },
  models: [
    {
      id: "base-en",
      name: "Base (English)",
      description: "Fast and small.",
      size: 150_000_000,
      languages: ["en"],
      accuracy: 0.8,
      speed: 0.9,
      recommended: false,
      active: true,
      state: "installed",
      downloaded: null,
      supportsStreaming: true,
      supportsTranslation: false,
      supportsLanguageDetection: true,
      benchmark: {
        accuracy: { en: { grade: "B", errorPercent: 7.5 } },
        secondsPer30s: { cpu: 2, accelerated: 0.8 },
      },
    },
    {
      id: "large",
      name: "Large",
      description: "Most accurate, many languages.",
      size: 1_500_000_000,
      languages: ["en", "de", "fr"],
      accuracy: 0.95,
      speed: 0.4,
      recommended: true,
      active: false,
      state: "downloadable",
      downloaded: null,
      supportsStreaming: false,
      supportsTranslation: true,
      supportsLanguageDetection: true,
      benchmark: {
        accuracy: {
          en: { grade: "A", errorPercent: 3.2 },
          de: { grade: "A-", errorPercent: 4.4 },
          fr: { grade: "B+", errorPercent: 5.9 },
        },
        secondsPer30s: { cpu: 9, accelerated: 3.1 },
      },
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
    case "Install":
      return applyMemorySpeechAction(
        applyMemorySpeechAction(catalog, { _tag: "Download", modelId: action.modelId }),
        { _tag: "Select", modelId: action.modelId },
      );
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
    case "Unload":
      return { ...catalog, status: { ...catalog.status, modelLoadState: "unloaded" } };
    case "Link":
      return catalog;
  }
}

/** In-memory settings for play tests: device stores start at their defaults, nothing touches storage. */
export const makeMemory = (options?: {
  readonly server?: Partial<CoreServerState>;
  readonly client?: Partial<ClientSettings>;
  readonly theme?: Partial<CoreThemeState>;
  /** Voice settings' environments; the memory server alone when omitted. */
  readonly voiceEnvironments?: ReadonlyArray<CoreVoiceEnvironment>;
  /**
   * Whether a chosen environment's transcriber is ready (connected, capable, dictation allowed);
   * the stream lets a test drop and restore it. Ready when omitted.
   */
  readonly voiceReady?: Stream.Stream<boolean>;
  /** Each environment's speech catalog; the memory catalog wherever omitted. */
  readonly speechCatalogs?: Readonly<Record<string, CoreSpeechCatalog>>;
  /** Saved cloud keys per environment; Grok's alone wherever omitted. */
  readonly cloudKeys?: Readonly<Record<string, CloudSpeechKeys>>;
  /** Receives each cloud key saved, a pasted key's value or a secret reference. */
  readonly savedCloudKeys?: Array<{
    readonly provider: CloudSpeechProvider;
    readonly key: string | SecretReference | null;
  }>;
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
      const speech = yield* SubscriptionRef.make<Readonly<Record<string, CoreSpeechCatalog>>>(
        options?.speechCatalogs ?? {},
      );
      const catalogOn = (environmentId: string) =>
        SubscriptionRef.get(speech).pipe(
          Effect.map((catalogs) => catalogs[environmentId] ?? MEMORY_SPEECH_CATALOG),
        );
      const cloudKeys = yield* SubscriptionRef.make<Readonly<Record<string, CloudSpeechKeys>>>(
        options?.cloudKeys ?? {},
      );
      const keysOn = (environmentId: string) =>
        SubscriptionRef.get(cloudKeys).pipe(
          Effect.map(
            (byEnvironment): CloudSpeechKeys =>
              byEnvironment[environmentId] ?? { openai: false, xai: true, openrouter: false },
          ),
        );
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
        voiceReadiness: voiceReadinessChanges({
          preferences: SubscriptionRef.changes(device),
          connected: () => options?.voiceReady ?? Stream.succeed(true),
          capable: () => Stream.succeed(true),
          canDictate: () => Effect.succeed(true),
          supported: () => Effect.succeed(true),
        }),
        // The previous choice applies until the commit, as apps/web's pending grant.
        pendingCloudVoice: Effect.fn("SettingsCoreApiMemory.pendingCloudVoice")(
          (patch: CoreDevicePreferencesPatch) =>
            Effect.succeed(
              SubscriptionRef.update(device, (current) => mergeDevicePreferences(current, patch)),
            ),
        ),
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
            noticeText: "MIT License\n\nCopyright (c) Effectful Technologies Inc.",
            sourceUrl: "https://github.com/Effect-TS/effect",
            searchText: "effect 4.0.0 mit web",
          },
        ]),
        copyText: Effect.fn("SettingsCoreApiMemory.copyText")(function* () {}),
        requestNotificationPermission: Effect.succeed("granted" as const),
        listMicrophones: Effect.succeed([{ deviceId: "mic-1", label: "Studio Microphone" }]),
        themeState: SubscriptionRef.changes(theme),
        updateThemeState: Effect.fn("SettingsCoreApiMemory.updateThemeState")(function* (
          patch: CoreThemeStatePatch,
        ) {
          yield* SubscriptionRef.update(theme, (current) => ({ ...current, ...patch }));
        }),
        systemDark: Stream.succeed(false),
        checkFontFamily: checkFontFamilyMemory,
        readTextFile,
        speechCatalog: catalogOn,
        speechModelLoadState: Effect.fn("SettingsCoreApiMemory.speechModelLoadState")(function* (
          environmentId: string,
        ) {
          return (yield* catalogOn(environmentId)).status.modelLoadState ?? null;
        }),
        voiceEnvironments: Stream.succeed(
          options?.voiceEnvironments ?? [
            {
              environmentId: memoryEnvironmentId,
              label: MEMORY_CORE_SERVER_STATE.environmentLabel,
              connected: true,
              voiceTranscription: true,
              localDefault: false,
              cloudVoiceTranscription: true,
              secretSources: [],
              cloudSpeechReferences: [],
            },
          ],
        ),
        cloudSpeechKeys: keysOn,
        cloudSpeechModels: Effect.fn("SettingsCoreApiMemory.cloudSpeechModels")(() =>
          Effect.succeed(MEMORY_CLOUD_MODELS),
        ),
        setCloudSpeechKey: Effect.fn("SettingsCoreApiMemory.setCloudSpeechKey")(function* (
          environmentId: string,
          provider: CloudSpeechProvider,
          key: Redacted.Redacted<string> | SecretReference | null,
        ) {
          options?.savedCloudKeys?.push({
            provider,
            key: Redacted.isRedacted(key) ? Redacted.value(key) : key,
          });
          const keys = yield* keysOn(environmentId);
          yield* SubscriptionRef.update(cloudKeys, (byEnvironment) => ({
            ...byEnvironment,
            [environmentId]: { ...keys, [provider]: key !== null },
          }));
        }),
        runSpeechAction: Effect.fn("SettingsCoreApiMemory.runSpeechAction")(function* (
          environmentId: string,
          action: CoreSpeechAction,
        ) {
          const catalog = yield* catalogOn(environmentId);
          yield* SubscriptionRef.update(speech, (catalogs) => ({
            ...catalogs,
            [environmentId]: applyMemorySpeechAction(catalog, action),
          }));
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
