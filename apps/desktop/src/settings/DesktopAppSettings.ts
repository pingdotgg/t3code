import {
  DesktopServerExposureModeSchema,
  DesktopUpdateChannelSchema,
  type DesktopServerExposureMode,
  type DesktopUpdateChannel,
} from "@t3tools/contracts/ipc";
import { DEFAULT_QUICK_CHAT_SHORTCUT } from "@t3tools/shared/quickChat";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as SharedProfileSettings from "./SharedProfileSettings.ts";
import {
  DEFAULT_LINUX_PASSWORD_STORE,
  normalizeLinuxPasswordStorePreference,
  type LinuxPasswordStorePreference,
} from "../linuxSecretStorage.ts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { isValidDistroName } from "../wsl/wslPathParsing.ts";

const CustomFrontend = Schema.Union([
  Schema.Struct({ directory: Schema.NonEmptyString }),
  Schema.Struct({ server: Schema.NonEmptyString, publicKey: Schema.NonEmptyString }),
]);
export type CustomFrontend = typeof CustomFrontend.Type;

export interface DesktopToolSettings {
  readonly notchIslandEnabled: boolean;
  readonly keepAwakeOnAC: boolean;
  readonly quickChatShortcut: string | null;
}

export interface DesktopSettings extends DesktopToolSettings {
  readonly customFrontend: CustomFrontend | null;
  readonly localEnvironmentEnabled: boolean;
  readonly linuxPasswordStore: LinuxPasswordStorePreference;
  readonly mainWindowBounds: DesktopWindowBounds | null;
  readonly mainWindowMaximized: boolean;
  readonly translucentWindow: boolean;
  readonly serverExposureMode: DesktopServerExposureMode;
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleServePort: number;
  readonly updateChannel: DesktopUpdateChannel;
  readonly updateChannelConfiguredByUser: boolean;
  readonly wslBackendEnabled: boolean;
  readonly wslDistro: string | null;
  // Requires restart because the pool chooses its primary spec at layer initialization.
  readonly wslOnly: boolean;
}

export interface DesktopSettingsChange {
  readonly settings: DesktopSettings;
  readonly changed: boolean;
}

const DEFAULT_TAILSCALE_SERVE_PORT = 443;
// Fits half and third tiles of common scaled displays (down to 480x432 DIP) on
// Wayland, where Electron's client-side frame adds 32x42 DIP to the enforced
// minimum. The web layout already handles phone widths.
export const MIN_MAIN_WINDOW_SIZE = {
  width: 400,
  height: 360,
} as const;
export const DesktopWindowBoundsSchema = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.width)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.height)),
});
export type DesktopWindowBounds = typeof DesktopWindowBoundsSchema.Type;
export const DEFAULT_MAIN_WINDOW_SIZE = {
  width: 1100,
  height: 780,
} as const;

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  notchIslandEnabled: true,
  keepAwakeOnAC: false,
  quickChatShortcut: DEFAULT_QUICK_CHAT_SHORTCUT,
  customFrontend: null,
  localEnvironmentEnabled: true,
  linuxPasswordStore: DEFAULT_LINUX_PASSWORD_STORE,
  mainWindowBounds: null,
  mainWindowMaximized: false,
  translucentWindow: false,
  serverExposureMode: "local-only",
  tailscaleServeEnabled: false,
  tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
  updateChannel: "latest",
  updateChannelConfiguredByUser: false,
  wslBackendEnabled: false,
  wslDistro: null,
  wslOnly: false,
};

const DesktopWindowBoundsDocument = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

// A value this build cannot read drops only its own key, so the rest of the file
// still loads and is written back instead of every setting resetting to defaults.
const optionalReadableKey = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

const DesktopSettingsDocument = Schema.Struct({
  notchIslandEnabled: optionalReadableKey(Schema.Boolean),
  keepAwakeOnAC: optionalReadableKey(Schema.Boolean),
  quickChatShortcut: optionalReadableKey(Schema.NullOr(Schema.String)),
  customFrontend: optionalReadableKey(CustomFrontend),
  localEnvironmentEnabled: optionalReadableKey(Schema.Boolean),
  linuxPasswordStore: optionalReadableKey(Schema.Unknown),
  mainWindowBounds: optionalReadableKey(Schema.NullOr(DesktopWindowBoundsDocument)),
  mainWindowMaximized: optionalReadableKey(Schema.Boolean),
  translucentWindow: optionalReadableKey(Schema.Boolean),
  serverExposureMode: optionalReadableKey(DesktopServerExposureModeSchema),
  tailscaleServeEnabled: optionalReadableKey(Schema.Boolean),
  tailscaleServePort: optionalReadableKey(Schema.Number),
  updateChannel: optionalReadableKey(DesktopUpdateChannelSchema),
  updateChannelConfiguredByUser: optionalReadableKey(Schema.Boolean),
  wslBackendEnabled: optionalReadableKey(Schema.Boolean),
  wslMode: optionalReadableKey(Schema.Literals(["local", "wsl"])),
  wslDistro: optionalReadableKey(Schema.NullOr(Schema.String)),
  wslOnly: optionalReadableKey(Schema.Boolean),
});

type DesktopSettingsDocument = typeof DesktopSettingsDocument.Type;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const DesktopSettingsJson = fromLenientJson(DesktopSettingsDocument);
const decodeDesktopSettingsJson = Schema.decodeEffect(DesktopSettingsJson);
const encodeDesktopSettingsJson = Schema.encodeEffect(DesktopSettingsJson);
const decodeDesktopWindowBounds = Schema.decodeUnknownOption(DesktopWindowBoundsSchema);
const desktopWindowBoundsEquivalence = Schema.toEquivalence(DesktopWindowBoundsSchema);

const settingsChange = (settings: DesktopSettings, changed: boolean): DesktopSettingsChange => ({
  settings,
  changed,
});

const DesktopSettingsWriteOperation = Schema.Literals([
  "create-temporary-file-name",
  "resolve-symlink",
  "read-document",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-settings-file",
]);
type DesktopSettingsWriteOperation = typeof DesktopSettingsWriteOperation.Type;

export class DesktopSettingsWriteError extends Schema.TaggedError<DesktopSettingsWriteError>()(
  "DesktopSettingsWriteError",
  {
    operation: DesktopSettingsWriteOperation,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop settings write failed during ${this.operation} at ${this.path}.`;
  }
}

export class DesktopAppSettings extends Context.Service<
  DesktopAppSettings,
  {
    readonly load: Effect.Effect<DesktopSettings>;
    readonly get: Effect.Effect<DesktopSettings>;
    readonly getPreferences: Effect.Effect<DesktopSettings>;
    readonly setDesktopTools: (
      patch: Partial<DesktopToolSettings>,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setCustomFrontend: (
      frontend: CustomFrontend | null,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setLocalEnvironmentEnabled: (
      enabled: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setWindowTranslucency: (
      enabled: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setMainWindowBounds: (
      bounds: DesktopWindowBounds,
      isMaximized: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setServerExposureMode: (
      mode: DesktopServerExposureMode,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setTailscaleServe: (input: {
      readonly enabled: boolean;
      readonly port: Option.Option<number>;
    }) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setUpdateChannel: (
      channel: DesktopUpdateChannel,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setWslBackendEnabled: (
      enabled: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setWslDistro: (
      distro: string | null,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setWslOnly: (
      enabled: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly applyWslWindowsFallback: Effect.Effect<
      DesktopSettingsChange,
      DesktopSettingsWriteError
    >;
    readonly applyWslWindowsFallbackInMemory: Effect.Effect<DesktopSettingsChange>;
    readonly useWindowsForLaunch: Effect.Effect<void>;
    readonly useServiceForLaunch: Effect.Effect<void>;
  }
>()("@t3tools/desktop/settings/DesktopAppSettings") {}

export function resolveDefaultDesktopSettings(appVersion: string): DesktopSettings {
  return {
    ...DEFAULT_DESKTOP_SETTINGS,
    updateChannel: desktopUpdateChannelOf(appVersion),
  };
}

function normalizeTailscaleServePort(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535
    ? value
    : DEFAULT_TAILSCALE_SERVE_PORT;
}

function normalizeWslDistro(value: unknown): string | null {
  return typeof value === "string" && isValidDistroName(value) ? value : null;
}

export function normalizeMainWindowBounds(value: unknown): DesktopWindowBounds | null {
  return Option.getOrNull(decodeDesktopWindowBounds(value));
}

function normalizeDesktopSettingsDocument(
  parsed: DesktopSettingsDocument,
  appVersion: string,
): DesktopSettings {
  const defaultSettings = resolveDefaultDesktopSettings(appVersion);
  const mainWindowBounds = normalizeMainWindowBounds(parsed.mainWindowBounds);
  const parsedUpdateChannel = Option.fromNullishOr(parsed.updateChannel);
  const isLegacySettings = parsed.updateChannelConfiguredByUser === undefined;
  const updateChannelConfiguredByUser =
    parsed.updateChannelConfiguredByUser === true ||
    (isLegacySettings && Option.contains(parsedUpdateChannel, "nightly"));

  const wslBackendEnabled =
    parsed.wslBackendEnabled === true ||
    (parsed.wslBackendEnabled === undefined && parsed.wslMode === "wsl");

  return {
    notchIslandEnabled: parsed.notchIslandEnabled ?? defaultSettings.notchIslandEnabled,
    keepAwakeOnAC: parsed.keepAwakeOnAC ?? defaultSettings.keepAwakeOnAC,
    quickChatShortcut:
      parsed.quickChatShortcut === undefined
        ? defaultSettings.quickChatShortcut
        : parsed.quickChatShortcut,
    customFrontend: parsed.customFrontend ?? null,
    localEnvironmentEnabled: parsed.localEnvironmentEnabled !== false,
    linuxPasswordStore: normalizeLinuxPasswordStorePreference(parsed.linuxPasswordStore),
    mainWindowBounds,
    translucentWindow: parsed.translucentWindow === true,
    mainWindowMaximized: mainWindowBounds !== null && parsed.mainWindowMaximized === true,
    serverExposureMode:
      parsed.serverExposureMode === "network-accessible" ? "network-accessible" : "local-only",
    tailscaleServeEnabled: parsed.tailscaleServeEnabled === true,
    tailscaleServePort: normalizeTailscaleServePort(parsed.tailscaleServePort),
    updateChannel: updateChannelConfiguredByUser
      ? Option.getOrElse(parsedUpdateChannel, () => defaultSettings.updateChannel)
      : defaultSettings.updateChannel,
    updateChannelConfiguredByUser,
    wslBackendEnabled,
    wslDistro: normalizeWslDistro(parsed.wslDistro),
    wslOnly: parsed.wslOnly === true,
  };
}

function toDesktopSettingsDocument(
  settings: DesktopSettings,
  defaults: DesktopSettings,
): DesktopSettingsDocument {
  const document: Mutable<DesktopSettingsDocument> = {};

  if (settings.notchIslandEnabled !== defaults.notchIslandEnabled)
    document.notchIslandEnabled = settings.notchIslandEnabled;
  if (settings.keepAwakeOnAC !== defaults.keepAwakeOnAC)
    document.keepAwakeOnAC = settings.keepAwakeOnAC;
  if (settings.quickChatShortcut !== defaults.quickChatShortcut)
    document.quickChatShortcut = settings.quickChatShortcut;
  if (settings.customFrontend) document.customFrontend = settings.customFrontend;
  if (settings.localEnvironmentEnabled !== defaults.localEnvironmentEnabled) {
    document.localEnvironmentEnabled = settings.localEnvironmentEnabled;
  }

  if (settings.linuxPasswordStore !== defaults.linuxPasswordStore) {
    document.linuxPasswordStore = settings.linuxPasswordStore;
  }
  if (settings.mainWindowBounds !== null) {
    document.mainWindowBounds = settings.mainWindowBounds;
  }
  if (settings.translucentWindow) document.translucentWindow = true;
  if (settings.mainWindowMaximized) {
    document.mainWindowMaximized = true;
  }
  if (settings.serverExposureMode !== defaults.serverExposureMode) {
    document.serverExposureMode = settings.serverExposureMode;
  }
  if (settings.tailscaleServeEnabled !== defaults.tailscaleServeEnabled) {
    document.tailscaleServeEnabled = settings.tailscaleServeEnabled;
  }
  if (settings.tailscaleServePort !== defaults.tailscaleServePort) {
    document.tailscaleServePort = settings.tailscaleServePort;
  }
  // A chosen channel is kept even when it matches this build's default: a build on
  // the other channel reads the same file and would otherwise fall back to its own.
  if (settings.updateChannelConfiguredByUser || settings.updateChannel !== defaults.updateChannel) {
    document.updateChannel = settings.updateChannel;
  }
  if (settings.updateChannelConfiguredByUser !== defaults.updateChannelConfiguredByUser) {
    document.updateChannelConfiguredByUser = settings.updateChannelConfiguredByUser;
  }
  if (settings.wslBackendEnabled !== defaults.wslBackendEnabled) {
    document.wslBackendEnabled = settings.wslBackendEnabled;
  }
  if (settings.wslDistro !== defaults.wslDistro) {
    document.wslDistro = settings.wslDistro;
  }
  if (settings.wslOnly !== defaults.wslOnly) {
    document.wslOnly = settings.wslOnly;
  }

  return document;
}

function setServerExposureMode(
  settings: DesktopSettings,
  requestedMode: DesktopServerExposureMode,
): DesktopSettings {
  return settings.serverExposureMode === requestedMode
    ? settings
    : {
        ...settings,
        serverExposureMode: requestedMode,
      };
}

function setWindowTranslucency(settings: DesktopSettings, enabled: boolean): DesktopSettings {
  return settings.translucentWindow === enabled
    ? settings
    : { ...settings, translucentWindow: enabled };
}

function setMainWindowBounds(
  settings: DesktopSettings,
  bounds: DesktopWindowBounds,
  isMaximized: boolean,
): DesktopSettings {
  return settings.mainWindowBounds !== null &&
    desktopWindowBoundsEquivalence(settings.mainWindowBounds, bounds) &&
    settings.mainWindowMaximized === isMaximized
    ? settings
    : {
        ...settings,
        mainWindowBounds: bounds,
        mainWindowMaximized: isMaximized,
      };
}

function setTailscaleServe(
  settings: DesktopSettings,
  input: { readonly enabled: boolean; readonly port: Option.Option<number> },
): DesktopSettings {
  const port = Option.match(input.port, {
    onNone: () => settings.tailscaleServePort,
    onSome: normalizeTailscaleServePort,
  });
  return settings.tailscaleServeEnabled === input.enabled && settings.tailscaleServePort === port
    ? settings
    : {
        ...settings,
        tailscaleServeEnabled: input.enabled,
        tailscaleServePort: port,
      };
}

function setUpdateChannel(
  settings: DesktopSettings,
  requestedChannel: DesktopUpdateChannel,
): DesktopSettings {
  return settings.updateChannel === requestedChannel
    ? settings
    : {
        ...settings,
        updateChannel: requestedChannel,
        updateChannelConfiguredByUser: true,
      };
}

function setWslBackendEnabled(settings: DesktopSettings, enabled: boolean): DesktopSettings {
  return settings.wslBackendEnabled === enabled
    ? settings
    : {
        ...settings,
        wslBackendEnabled: enabled,
      };
}

function setWslDistro(settings: DesktopSettings, distro: string | null): DesktopSettings {
  const normalized = normalizeWslDistro(distro);
  return settings.wslDistro === normalized
    ? settings
    : {
        ...settings,
        wslDistro: normalized,
      };
}

function setWslOnly(settings: DesktopSettings, enabled: boolean): DesktopSettings {
  return settings.wslOnly === enabled
    ? settings
    : {
        ...settings,
        wslOnly: enabled,
      };
}

function setLocalEnvironmentEnabled(settings: DesktopSettings, enabled: boolean): DesktopSettings {
  return settings.localEnvironmentEnabled === enabled
    ? settings
    : { ...settings, localEnvironmentEnabled: enabled };
}

function applyWslWindowsFallback(settings: DesktopSettings): DesktopSettings {
  return setWslOnly(setWslBackendEnabled(settings, false), false);
}

// Fails only when the file may exist but could not be read; a missing file means defaults.
function readSettings(
  fileSystem: FileSystem.FileSystem,
  settingsPath: string,
  appVersion: string,
): Effect.Effect<DesktopSettings, PlatformError.PlatformError> {
  const defaultSettings = resolveDefaultDesktopSettings(appVersion);

  return fileSystem.readFileString(settingsPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(defaultSettings),
        onSome: (raw) =>
          decodeDesktopSettingsJson(raw).pipe(
            Effect.map((parsed) => normalizeDesktopSettingsDocument(parsed, appVersion)),
            Effect.orElseSucceed(() => defaultSettings),
          ),
      }),
    ),
  );
}

const writeSettings = Effect.fn("desktop.settings.writeSettings")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly settingsPath: string;
  readonly settings: DesktopSettings;
  readonly previousSettings: DesktopSettings | undefined;
  readonly defaultSettings: DesktopSettings;
  readonly suffix: string;
}): Effect.fn.Return<void, DesktopSettingsWriteError> {
  const targetPath = yield* resolveSymlinkTarget(input.settingsPath).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.path),
    Effect.mapError(
      (cause) =>
        new DesktopSettingsWriteError({
          operation: "resolve-symlink",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  const directory = input.path.dirname(targetPath);
  const tempPath = `${targetPath}.${process.pid}.${input.suffix}.tmp`;
  const next = toDesktopSettingsDocument(input.settings, input.defaultSettings);
  let encode = encodeDesktopSettingsJson(next);
  if (input.previousSettings) {
    const existing = yield* SharedProfileSettings.read(input.fileSystem, targetPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopSettingsWriteError({
            operation: "read-document",
            path: input.settingsPath,
            cause,
          }),
      ),
    );
    const previous = toDesktopSettingsDocument(input.previousSettings, input.defaultSettings);
    const document = SharedProfileSettings.patch(existing, previous, next);
    if (previous.wslBackendEnabled !== next.wslBackendEnabled) delete document.wslMode;
    encode = SharedProfileSettings.encode(document);
  }
  const encoded = yield* encode.pipe(
    Effect.mapError(
      (cause) =>
        new DesktopSettingsWriteError({
          operation: "encode-document",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  yield* input.fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopSettingsWriteError({
          operation: "create-directory",
          path: directory,
          cause,
        }),
    ),
  );
  yield* Effect.gen(function* () {
    yield* input.fileSystem.writeFileString(tempPath, `${encoded}\n`).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopSettingsWriteError({
            operation: "write-temporary-file",
            path: tempPath,
            cause,
          }),
      ),
    );
    yield* input.fileSystem.rename(tempPath, targetPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopSettingsWriteError({
            operation: "replace-settings-file",
            path: input.settingsPath,
            cause,
          }),
      ),
    );
  }).pipe(Effect.ensuring(input.fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
});

// Attaching to a running service must survive window-bound writes without changing which
// backend the next desktop launch should use.
const withServiceForLaunch = Effect.fn("desktop.settings.withServiceForLaunch")(function* (
  settings: Omit<DesktopAppSettings["Service"], "useServiceForLaunch">,
) {
  const service = yield* Ref.make(false);
  return DesktopAppSettings.of({
    ...settings,
    useServiceForLaunch: Ref.set(service, true),
    load: Ref.set(service, false).pipe(Effect.andThen(settings.load)),
    get: Effect.gen(function* () {
      const current = yield* settings.get;
      return (yield* Ref.get(service)) ? setLocalEnvironmentEnabled(current, false) : current;
    }),
    setLocalEnvironmentEnabled: Effect.fn("desktop.settings.chooseLocalEnvironment")(
      function* (enabled) {
        const change = yield* settings.setLocalEnvironmentEnabled(enabled);
        const wasAttached = yield* Ref.getAndSet(service, false);
        return wasAttached && enabled ? settingsChange(change.settings, true) : change;
      },
    ),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settingsRef = yield* SynchronizedRef.make({
    settings: environment.defaultDesktopSettings,
    windowsForLaunch: false,
  });
  // Writing over a settings file we could not read would erase the preferences it holds.
  const persistenceEnabled = yield* Ref.make(true);

  // Only the running backend sees a temporary fallback. Settings and disk keep the user's mode.
  const getPreferences = Effect.map(SynchronizedRef.get(settingsRef), (state) => state.settings);
  const get = Effect.map(SynchronizedRef.get(settingsRef), ({ settings, windowsForLaunch }) =>
    windowsForLaunch ? applyWslWindowsFallback(settings) : settings,
  );

  const persist = (
    update: (settings: DesktopSettings) => DesktopSettings,
    mode: "settings" | "wsl-mode" = "settings",
  ): Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError> =>
    SynchronizedRef.modifyEffect(settingsRef, (state) => {
      const nextSettings = update(state.settings);
      const windowsForLaunch = mode !== "wsl-mode" && state.windowsForLaunch;
      if (nextSettings === state.settings && windowsForLaunch === state.windowsForLaunch) {
        return Effect.succeed([settingsChange(state.settings, false), state] as const);
      }

      return Ref.get(persistenceEnabled).pipe(
        Effect.flatMap((enabled) =>
          enabled
            ? random.uuidV4().pipe(
                Effect.map((uuid) => uuid.replace(/-/g, "")),
                Effect.flatMap((suffix) =>
                  writeSettings({
                    fileSystem,
                    path,
                    settingsPath: environment.desktopSettingsPath,
                    settings: nextSettings,
                    previousSettings: environment.inPlaceDesktop ? state.settings : undefined,
                    defaultSettings: environment.defaultDesktopSettings,
                    suffix,
                  }),
                ),
              )
            : Effect.void,
        ),
        Effect.as([
          settingsChange(nextSettings, true),
          { settings: nextSettings, windowsForLaunch },
        ] as const),
      );
    });

  return yield* withServiceForLaunch({
    get,
    getPreferences,
    load: Effect.gen(function* () {
      const settings = yield* readSettings(
        fileSystem,
        environment.desktopSettingsPath,
        environment.appVersion,
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "Could not read desktop settings; using defaults without saving changes.",
            cause,
          ).pipe(
            Effect.annotateLogs({ settingsPath: environment.desktopSettingsPath }),
            Effect.andThen(Ref.set(persistenceEnabled, false)),
            Effect.as(resolveDefaultDesktopSettings(environment.appVersion)),
          ),
        ),
      );
      yield* SynchronizedRef.set(settingsRef, { settings, windowsForLaunch: false });
      return settings;
    }).pipe(Effect.withSpan("desktop.settings.load")),
    setWindowTranslucency: Effect.fn("desktop.settings.setWindowTranslucency")((enabled) =>
      persist((settings) => setWindowTranslucency(settings, enabled)),
    ),
    setMainWindowBounds: Effect.fn("desktop.settings.setMainWindowBounds")(
      function* (bounds, isMaximized) {
        yield* Effect.annotateCurrentSpan({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          isMaximized,
        });

        return yield* persist((settings) => setMainWindowBounds(settings, bounds, isMaximized));
      },
    ),
    setServerExposureMode: Effect.fn("desktop.settings.setServerExposureMode")(function* (mode) {
      yield* Effect.annotateCurrentSpan({ mode });

      return yield* persist((settings) => setServerExposureMode(settings, mode));
    }),
    setTailscaleServe: Effect.fn("desktop.settings.setTailscaleServe")(function* (input) {
      yield* Effect.annotateCurrentSpan(input);

      return yield* persist((settings) => setTailscaleServe(settings, input));
    }),
    setUpdateChannel: Effect.fn("desktop.settings.setUpdateChannel")(function* (channel) {
      yield* Effect.annotateCurrentSpan({ channel });

      return yield* persist((settings) => setUpdateChannel(settings, channel));
    }),
    setWslBackendEnabled: Effect.fn("desktop.settings.setWslBackendEnabled")(function* (enabled) {
      yield* Effect.annotateCurrentSpan({ enabled });

      return yield* persist((settings) => setWslBackendEnabled(settings, enabled), "wsl-mode");
    }),
    setWslDistro: Effect.fn("desktop.settings.setWslDistro")(function* (distro) {
      yield* Effect.annotateCurrentSpan({ distro: distro ?? null });

      return yield* persist((settings) => setWslDistro(settings, distro));
    }),
    setWslOnly: Effect.fn("desktop.settings.setWslOnly")(function* (enabled) {
      yield* Effect.annotateCurrentSpan({ enabled });

      return yield* persist((settings) => setWslOnly(settings, enabled), "wsl-mode");
    }),
    setDesktopTools: Effect.fn("desktop.settings.setDesktopTools")((patch) =>
      persist((settings) => ({ ...settings, ...patch })),
    ),
    setCustomFrontend: Effect.fn("desktop.settings.setCustomFrontend")((customFrontend) =>
      persist((settings) => ({ ...settings, customFrontend })),
    ),
    setLocalEnvironmentEnabled: Effect.fn("desktop.settings.setLocalEnvironmentEnabled")(
      function* (enabled) {
        yield* Effect.annotateCurrentSpan({ enabled });

        return yield* persist((settings) => setLocalEnvironmentEnabled(settings, enabled));
      },
    ),
    applyWslWindowsFallback: persist(applyWslWindowsFallback, "wsl-mode").pipe(
      Effect.withSpan("desktop.settings.applyWslWindowsFallback"),
    ),
    applyWslWindowsFallbackInMemory: SynchronizedRef.modify(settingsRef, (state) => {
      const next = applyWslWindowsFallback(state.settings);
      return [
        settingsChange(next, next !== state.settings),
        { settings: next, windowsForLaunch: false },
      ] as const;
    }).pipe(Effect.withSpan("desktop.settings.applyWslWindowsFallbackInMemory")),
    useWindowsForLaunch: SynchronizedRef.update(settingsRef, (state) => ({
      ...state,
      windowsForLaunch: true,
    })),
  });
});

export const layer = Layer.effect(DesktopAppSettings, make);

export const layerTest = (initialSettings: DesktopSettings = DEFAULT_DESKTOP_SETTINGS) =>
  Layer.effect(
    DesktopAppSettings,
    Effect.gen(function* () {
      const settingsRef = yield* SynchronizedRef.make({
        settings: initialSettings,
        windowsForLaunch: false,
      });
      const getPreferences = Effect.map(
        SynchronizedRef.get(settingsRef),
        (state) => state.settings,
      );
      const update = (
        f: (settings: DesktopSettings) => DesktopSettings,
        mode: "settings" | "wsl-mode" = "settings",
      ) =>
        SynchronizedRef.modify(settingsRef, (state) => {
          const nextSettings = f(state.settings);
          const windowsForLaunch = mode !== "wsl-mode" && state.windowsForLaunch;
          if (nextSettings === state.settings && windowsForLaunch === state.windowsForLaunch) {
            return [settingsChange(state.settings, false), state] as const;
          }
          return [
            settingsChange(nextSettings, true),
            { settings: nextSettings, windowsForLaunch },
          ] as const;
        });

      return yield* withServiceForLaunch({
        get: Effect.map(SynchronizedRef.get(settingsRef), ({ settings, windowsForLaunch }) =>
          windowsForLaunch ? applyWslWindowsFallback(settings) : settings,
        ),
        getPreferences,
        load: SynchronizedRef.modify(
          settingsRef,
          (state) =>
            [
              state.settings,
              state.windowsForLaunch
                ? { settings: state.settings, windowsForLaunch: false }
                : state,
            ] as const,
        ),
        setWindowTranslucency: Effect.fn("DesktopAppSettings.setWindowTranslucency")((enabled) =>
          update((settings) => setWindowTranslucency(settings, enabled)),
        ),
        setMainWindowBounds: Effect.fn("DesktopAppSettings.setMainWindowBounds")(
          function (bounds, isMaximized) {
            return update((settings) => setMainWindowBounds(settings, bounds, isMaximized));
          },
        ),
        setServerExposureMode: Effect.fn("DesktopAppSettings.setServerExposureMode")(
          function (mode) {
            return update((settings) => setServerExposureMode(settings, mode));
          },
        ),
        setTailscaleServe: Effect.fn("DesktopAppSettings.setTailscaleServe")(function (input) {
          return update((settings) => setTailscaleServe(settings, input));
        }),
        setUpdateChannel: Effect.fn("DesktopAppSettings.setUpdateChannel")(function (channel) {
          return update((settings) => setUpdateChannel(settings, channel));
        }),
        setWslBackendEnabled: Effect.fn("DesktopAppSettings.setWslBackendEnabled")(
          function (enabled) {
            return update((settings) => setWslBackendEnabled(settings, enabled), "wsl-mode");
          },
        ),
        setWslDistro: Effect.fn("DesktopAppSettings.setWslDistro")(function (distro) {
          return update((settings) => setWslDistro(settings, distro));
        }),
        setWslOnly: Effect.fn("DesktopAppSettings.setWslOnly")(function (enabled) {
          return update((settings) => setWslOnly(settings, enabled), "wsl-mode");
        }),
        setDesktopTools: Effect.fn("desktop.settings.setDesktopTools")((patch) =>
          update((settings) => ({ ...settings, ...patch })),
        ),
        setCustomFrontend: Effect.fn("DesktopAppSettings.setCustomFrontend")((customFrontend) =>
          update((settings) => ({ ...settings, customFrontend })),
        ),
        setLocalEnvironmentEnabled: Effect.fn("DesktopAppSettings.setLocalEnvironmentEnabled")(
          function (enabled) {
            return update((settings) => setLocalEnvironmentEnabled(settings, enabled));
          },
        ),
        applyWslWindowsFallback: update(applyWslWindowsFallback, "wsl-mode"),
        applyWslWindowsFallbackInMemory: SynchronizedRef.modify(settingsRef, (state) => {
          const next = applyWslWindowsFallback(state.settings);
          return [
            settingsChange(next, next !== state.settings),
            { settings: next, windowsForLaunch: false },
          ] as const;
        }),
        useWindowsForLaunch: SynchronizedRef.update(settingsRef, (state) => ({
          ...state,
          windowsForLaunch: true,
        })),
      });
    }),
  );
