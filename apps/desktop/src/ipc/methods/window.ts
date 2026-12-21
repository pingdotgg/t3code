import {
  ContextMenuItemSchema,
  ContextMenuSource,
  DesktopAppBrandingSchema,
  DatabaseMigrationProgress,
  DesktopEnvironmentBootstrapSchema,
  DesktopMediaReadSchema,
  DesktopThemeSchema,
  EDITORS,
  EditorId,
  PickedThemeFileSchema,
  PickFolderOptionsSchema,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  REMOTE_CAPABLE_EDITOR_IDS,
  SystemSettingsPaneSchema,
  type DesktopEnvironmentBootstrap,
  type PickedThemeFile,
} from "@t3tools/contracts";
import { PROJECT_FAVICON_EXTENSIONS } from "@t3tools/shared/projectFavicon";
import { resolveEditorCommand } from "@t3tools/shared/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as DesktopState from "../../app/DesktopState.ts";

import * as DesktopBackendConfiguration from "../../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopClockFormat from "../../app/DesktopClockFormat.ts";
import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "../../app/DesktopLegacyLocalStorage.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as DesktopPrimaryPaste from "../../app/DesktopPrimaryPaste.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../../shell/DesktopShellEnvironment.ts";
import * as DesktopWslBackend from "../../wsl/DesktopWslBackend.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronAudio from "../../electron/ElectronAudio.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronMenu from "../../electron/ElectronMenu.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as WslImagePaste from "../../window/WslImagePaste.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as Electron from "electron";
import { msg } from "gt-i18n";
import * as MacPermissions from "../../permissions/MacPermissions.ts";
import { safariPermissionCheck } from "../../preview/BrowserImport/SafariPermission.ts";
import { m } from "../../i18n/messages.ts";
import { pickCustomFrontend } from "../../window/DesktopFrontendPicker.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  extractDistroFromUncPath,
  resolveWslPickFolderDefaultPath,
  wslUncPathToLinuxPath,
} from "../../wsl/wslPathParsing.ts";

const ContextMenuPosition = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

const ContextMenuInput = Schema.Struct({
  items: Schema.Array(ContextMenuItemSchema),
  position: Schema.optionalKey(ContextMenuPosition),
  source: Schema.optionalKey(ContextMenuSource),
});

function toWebSocketBaseUrl(httpBaseUrl: URL): string {
  const url = new URL(httpBaseUrl.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export const getDatabaseMigrationProgress = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_DATABASE_MIGRATION_PROGRESS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DatabaseMigrationProgress),
  handler: Effect.fn("desktop.ipc.window.getDatabaseMigrationProgress")(function* () {
    const state = yield* DesktopState.DesktopState;
    return yield* Ref.get(state.databaseMigrationProgress);
  }),
});

export const DesktopBootConfigSchema = Schema.Struct({
  legacyLocalStorage: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  primaryPasteEnabled: Schema.Boolean,
  appBranding: Schema.NullOr(DesktopAppBrandingSchema),
  relayTelemetryEnabled: Schema.NullOr(Schema.Boolean),
  systemLocale: Schema.NullOr(Schema.String),
  preferredSystemLanguages: Schema.Array(Schema.String),
  localEnvironmentBootstraps: Schema.Array(DesktopEnvironmentBootstrapSchema),
  localEnvironmentEnabled: Schema.Boolean,
  windowFullscreenState: Schema.Boolean,
});
export type DesktopBootConfig = typeof DesktopBootConfigSchema.Type;

export const installBootConfig = Effect.fn("desktop.ipc.window.installBootConfig")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const env = yield* HostProcess.Environment;
  const policyAllows = yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read.pipe(
    Effect.map((found) => found?.document.limits?.telemetry !== false),
    Effect.orElseSucceed(() => false),
  );
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const primaryPaste = yield* DesktopPrimaryPaste.DesktopPrimaryPaste;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;

  yield* ipc.handleSync(
    DesktopIpc.makeSyncIpcMethod({
      channel: IpcChannels.GET_BOOT_CONFIG_CHANNEL,
      result: DesktopBootConfigSchema,
      handler: Effect.fn("desktop.ipc.window.getBootConfig")(function* () {
        const discoveryFinished = yield* shellEnvironment.discoveryFinished;
        const relayTelemetryEnabled =
          !policyAllows || !isRelayTracingEnabled(env) ? false : discoveryFinished ? true : null;
        const systemLocale = yield* electronApp.systemLocale;
        const preferredSystemLanguages = yield* electronApp.preferredSystemLanguages;
        const currentWindow = yield* electronWindow.currentMainOrFirst;
        const localEnvironmentEnabled = (yield* appSettings.get).localEnvironmentEnabled;
        const localEnvironmentBootstraps = yield* readLocalEnvironmentBootstraps();
        const legacyLocalStorage = Option.getOrNull(yield* legacy.take);

        return {
          legacyLocalStorage,
          primaryPasteEnabled: primaryPaste.enabled,
          appBranding: environment.branding,
          relayTelemetryEnabled,
          systemLocale,
          preferredSystemLanguages,
          localEnvironmentBootstraps,
          localEnvironmentEnabled,
          windowFullscreenState: Option.isSome(currentWindow) && currentWindow.value.isFullScreen(),
        };
      }),
    }),
  );
});

export const isCustomFrontend = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.IS_CUSTOM_FRONTEND_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.isCustomFrontend")(function* () {
    return (yield* DesktopCustomFrontend.DesktopCustomFrontend).current() !== undefined;
  }),
});

export const restoreBundledFrontend = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESTORE_BUNDLED_FRONTEND_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.restoreBundledFrontend")(function* () {
    yield* (yield* DesktopCustomFrontend.DesktopCustomFrontend).restore;
  }),
});

export const chooseCustomFrontend = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CHOOSE_CUSTOM_FRONTEND_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.chooseCustomFrontend")(function* () {
    const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    yield* pickCustomFrontend(
      settings.get.pipe(Effect.map((current) => current.customFrontend)),
      frontend.choose,
    );
  }),
});

export const getAppBranding = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_APP_BRANDING_CHANNEL,
  result: Schema.NullOr(DesktopAppBrandingSchema),
  handler: Effect.fn("desktop.ipc.window.getAppBranding")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return environment.branding;
  }),
});

/**
 * Relay traces leave the machine, so a policy with `telemetry: false`, or one that cannot be read,
 * stops them. Read once here: a sync IPC handler cannot wait on the filesystem. Until the login
 * shell's environment (which may opt out) is known, answer null so the renderer asks again.
 */
export const installRelayTelemetryEnabled = Effect.fn("desktop.ipc.window.installRelayTelemetry")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    const env = yield* HostProcess.Environment;
    const policyAllows = yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read.pipe(
      Effect.map((found) => found?.document.limits?.telemetry !== false),
      Effect.orElseSucceed(() => false),
    );
    const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
    yield* ipc.handleSync(
      DesktopIpc.makeSyncIpcMethod({
        channel: IpcChannels.GET_RELAY_TELEMETRY_ENABLED_CHANNEL,
        result: Schema.NullOr(Schema.Boolean),
        handler: () =>
          shellEnvironment.discoveryFinished.pipe(
            Effect.map((known) =>
              !policyAllows || !isRelayTracingEnabled(env) ? false : known ? true : null,
            ),
          ),
      }),
    );
  },
);

export const getSystemLocale = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_SYSTEM_LOCALE_CHANNEL,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.window.getSystemLocale")(function* () {
    const electronApp = yield* ElectronApp.ElectronApp;
    const clockFormat = yield* DesktopClockFormat.DesktopClockFormat;
    const locale = yield* electronApp.systemLocale;
    return clockFormat.hourCycle
      ? ElectronApp.toSystemLocaleTag(locale, clockFormat.hourCycle)
      : locale;
  }),
});

export const getPrimaryPasteEnabled = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_PRIMARY_PASTE_ENABLED_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.getPrimaryPasteEnabled")(function* () {
    const primaryPaste = yield* DesktopPrimaryPaste.DesktopPrimaryPaste;
    return primaryPaste.enabled;
  }),
});

export const getPreferredSystemLanguages = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_PREFERRED_SYSTEM_LANGUAGES_CHANNEL,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.window.getPreferredSystemLanguages")(function* () {
    const electronApp = yield* ElectronApp.ElectronApp;
    return yield* electronApp.preferredSystemLanguages;
  }),
});

export const getWindowFullscreenState = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_WINDOW_FULLSCREEN_STATE_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.getWindowFullscreenState")(function* () {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.currentMainOrFirst;
    return Option.isSome(window) && window.value.isFullScreen();
  }),
});

const readLocalEnvironmentBootstraps = Effect.fnUntraced(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const instances = yield* pool.list;
  const bootstraps: DesktopEnvironmentBootstrap[] = [];
  for (const instance of instances) {
    const isPrimary = instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID;
    const config = yield* instance.currentConfig;
    const snapshot = yield* instance.snapshot;
    if (Option.isNone(config) || Option.isSome(config.value.preflightFailure)) {
      const fatalPreflight =
        Option.isSome(config) &&
        Option.isSome(config.value.preflightFailure) &&
        config.value.preflightFailure.value.fatal;
      const stoppedPreflight =
        Option.isSome(config) &&
        Option.isSome(config.value.preflightFailure) &&
        (!snapshot.desiredRunning || !snapshot.restartScheduled);
      if (isPrimary || fatalPreflight || stoppedPreflight) continue;
      bootstraps.push({
        id: instance.id,
        label: yield* instance.label,
        runningDistro: null,
        httpBaseUrl: null,
        wsBaseUrl: null,
      });
      continue;
    }
    const { bootstrap, httpBaseUrl } = config.value;
    const runningDistro = config.value.runningDistro ?? null;
    bootstraps.push({
      id: instance.id,
      label: runningDistro === null ? yield* instance.label : `WSL (${runningDistro})`,
      runningDistro,
      httpBaseUrl: httpBaseUrl.href,
      wsBaseUrl: toWebSocketBaseUrl(httpBaseUrl),
      // The renderer uses this token with httpBaseUrl once the backend has reported ready.
      // Use the current window's derived token; the launch config's token may be stale.
      ...(!snapshot.ready
        ? {}
        : bootstrap.desktopBootstrapSecret
          ? { bootstrapToken: yield* configuration.currentBootstrapToken }
          : bootstrap.desktopBootstrapToken
            ? { bootstrapToken: bootstrap.desktopBootstrapToken }
            : {}),
    });
  }
  return bootstraps;
});

export const getLocalEnvironmentBootstraps = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
  result: Schema.Array(DesktopEnvironmentBootstrapSchema),
  // The renderer polls this even while idle. Skip tracing the call and its backend reads.
  trace: false,
  handler: readLocalEnvironmentBootstraps,
});

function extractWslDistroFromEnvironmentId(envId: string): string | null {
  if (!envId.startsWith(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX)) {
    return null;
  }
  const suffix = envId.slice(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX.length);
  return suffix === "default" || suffix.length === 0 ? null : suffix;
}

export const getLocalEnvironmentBearerToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.window.getLocalEnvironmentBearerToken")(function* () {
    const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
    return yield* localAuth.getBearerToken;
  }),
});

// Ask the distro: its automount root is configurable, so /mnt/<drive> is only the default.
const windowsPathToWsl = Effect.fn("desktop.ipc.window.windowsPathToWsl")(function* (
  distro: string | null,
  windowsPath: string,
) {
  const linuxUncPath = wslUncPathToLinuxPath(windowsPath);
  if (linuxUncPath !== null) return Option.some(linuxUncPath);
  const wslEnvironment = yield* DesktopWslEnvironment.DesktopWslEnvironment;
  return yield* wslEnvironment.windowsToWslPath(
    extractDistroFromUncPath(windowsPath) ?? distro,
    windowsPath,
  );
});

// WSL-only mode runs the WSL backend as the primary instance, so a wsl:* target may not be pooled.
const targetRunningDistro = Effect.fn("desktop.ipc.window.targetRunningDistro")(function* (
  targetId: string,
  settings: DesktopAppSettings.DesktopSettings,
) {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const pooled = yield* pool.get(DesktopBackendManager.BackendInstanceId(targetId));
  const instance = Option.isSome(pooled)
    ? pooled
    : settings.wslOnly && settings.wslBackendEnabled
      ? Option.some(yield* pool.primary)
      : Option.none();
  if (Option.isNone(instance)) return undefined;
  const config = yield* instance.value.currentConfig;
  if (Option.isNone(config) || Option.isSome(config.value.preflightFailure)) return undefined;
  return config.value.runningDistro;
});

export const pickFolder = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PICK_FOLDER_CHANNEL,
  payload: Schema.UndefinedOr(PickFolderOptionsSchema),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.pickFolder")(function* (options) {
    const dialog = yield* ElectronDialog.ElectronDialog;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const wslEnvironment = yield* DesktopWslEnvironment.DesktopWslEnvironment;
    const settings = yield* appSettings.get;
    // A picked path only means something to a backend on this machine.
    if (!settings.localEnvironmentEnabled) {
      return null;
    }
    const targetId = options?.targetEnvironmentId;
    const wslDistroFromTarget =
      targetId !== undefined && targetId.startsWith(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX)
        ? extractWslDistroFromEnvironmentId(targetId)
        : null;
    const useWsl =
      targetId !== undefined &&
      targetId !== PRIMARY_LOCAL_ENVIRONMENT_ID &&
      targetId.startsWith(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX);
    // Match the orchestrator's persisted distro fallback for wsl:default.
    const wslDistro = useWsl ? (wslDistroFromTarget ?? settings.wslDistro) : null;
    // The target can outlive WSL itself; without WSL the lookups below run its install stub.
    if (useWsl && !(yield* wslEnvironment.recheckAvailability)) {
      return null;
    }
    const defaultPath = useWsl
      ? Option.fromNullishOr(
          resolveWslPickFolderDefaultPath(
            options,
            { distro: wslDistro },
            yield* wslEnvironment.listDistros,
            Option.getOrNull(yield* wslEnvironment.getUserHome(wslDistro)),
          ),
        )
      : environment.resolvePickFolderDefaultPath(options);
    const selectedPath = yield* dialog.pickFolder({
      owner: yield* electronWindow.focusedMainOrFirst,
      defaultPath,
    });
    if (Option.isNone(selectedPath)) {
      return null;
    }
    if (!useWsl) {
      return selectedPath.value;
    }
    // Only the target backend's running distro can take a Linux path; any other UNC folder keeps its
    // distro so the renderer routes it, or asks for that distro's backend.
    const uncDistro = extractDistroFromUncPath(selectedPath.value);
    if (uncDistro !== null) {
      const runningDistro = yield* targetRunningDistro(targetId, settings);
      if (runningDistro?.toLowerCase() !== uncDistro.toLowerCase()) return selectedPath.value;
    }
    const converted = yield* windowsPathToWsl(wslDistro, selectedPath.value);
    return Option.getOrElse(converted, () => selectedPath.value);
  }),
});

export const toLocalBackendPath = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.TO_LOCAL_BACKEND_PATH_CHANNEL,
  payload: Schema.Struct({ backendId: Schema.String, path: Schema.String }),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.toLocalBackendPath")(function* ({ backendId, path }) {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const instance = yield* pool.get(DesktopBackendManager.BackendInstanceId(backendId));
    if (Option.isNone(instance)) return null;
    const config = yield* instance.value.currentConfig;
    if (Option.isNone(config) || Option.isSome(config.value.preflightFailure)) return null;
    const { runningDistro } = config.value;
    if (runningDistro === undefined) return path;
    const uncDistro = extractDistroFromUncPath(path);
    if (uncDistro !== null && uncDistro.toLowerCase() !== runningDistro.toLowerCase()) return null;
    return Option.getOrNull(yield* windowsPathToWsl(runningDistro, path));
  }),
});

export const pickProjectFavicon = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PICK_PROJECT_FAVICON_CHANNEL,
  payload: Schema.UndefinedOr(Schema.String),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.pickProjectFavicon")(function* (initialPath) {
    const dialog = yield* ElectronDialog.ElectronDialog;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    if (!(yield* appSettings.get).localEnvironmentEnabled) {
      return null;
    }
    const paths = yield* dialog.pickFiles({
      owner: yield* electronWindow.focusedMainOrFirst,
      defaultPath: Option.fromNullishOr(initialPath),
      multiple: false,
      filters: [
        {
          name: m(msg("Images")),
          extensions: PROJECT_FAVICON_EXTENSIONS.map((extension) => extension.slice(1)),
        },
      ],
    });
    return paths[0] ?? null;
  }),
});

export const setTheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_THEME_CHANNEL,
  payload: DesktopThemeSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.setTheme")(function* (theme) {
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    yield* electronTheme.setSource(theme);
  }),
});

export const showContextMenu = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONTEXT_MENU_CHANNEL,
  payload: ContextMenuInput,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.showContextMenu")(function* (input) {
    const electronMenu = yield* ElectronMenu.ElectronMenu;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.focusedMainOrFirst;
    if (Option.isNone(window)) {
      return null;
    }

    const selectedItemId = yield* electronMenu.showContextMenu({
      window: window.value,
      items: input.items,
      position: Option.fromNullishOr(input.position),
      source: Option.fromNullishOr(input.source),
    });
    return Option.getOrNull(selectedItemId);
  }),
});

export const openExternal = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_EXTERNAL_CHANNEL,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.openExternal")(function* (url) {
    const shell = yield* ElectronShell.ElectronShell;
    return yield* shell.openExternal(url);
  }),
});

const READ_MEDIA_MAX_BYTES = 256 * 1024 * 1024;

// No URL field: media URLs can carry signed query tokens.
class MediaReadError extends Schema.TaggedError<MediaReadError>()("MediaReadError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

// The renderer can display media it cannot fetch(); reading here keeps Save and Copy working for it.
export const readMedia = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.READ_MEDIA_CHANNEL,
  payload: Schema.String,
  result: Schema.NullOr(DesktopMediaReadSchema),
  handler: Effect.fn("desktop.ipc.window.readMedia")(function* (url, event) {
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (
      event === undefined ||
      Option.isNone(window) ||
      window.value.webContents.id !== event.sender.id ||
      !/^https?:$/.test(URL.parse(url)?.protocol ?? "")
    ) {
      return null;
    }
    const session = window.value.webContents.session;
    return yield* Effect.tryPromise({
      try: async () => {
        // Like an <img>, send the session's cookies.
        const abort = new AbortController();
        const response = await session.fetch(url, {
          credentials: "include",
          signal: abort.signal,
        });
        const mimeType = response.headers.get("content-type") ?? "";
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          return { status: response.status, mimeType, data: new Uint8Array() };
        }
        // The whole body crosses IPC, so stop before a huge file can exhaust main-process memory.
        // Aborting closes the connection; cancelling the body alone leaves it open in session.fetch.
        const tooLarge = async () => {
          abort.abort();
          await response.body?.cancel().catch(() => undefined);
          return { status: 413, mimeType, data: new Uint8Array() };
        };
        const declared = Number(response.headers.get("content-length") ?? "");
        if (declared > READ_MEDIA_MAX_BYTES) return await tooLarge();
        // Fill one buffer of the declared size so the file is held once, not as chunks plus a copy.
        let buffer = Number.isSafeInteger(declared) && declared > 0 ? Buffer.alloc(declared) : null;
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          if (size + chunk.byteLength > READ_MEDIA_MAX_BYTES) return await tooLarge();
          if (buffer && size + chunk.byteLength <= buffer.byteLength) {
            buffer.set(chunk, size);
          } else {
            // A decoded body can outgrow its Content-Length (gzip); collect the rest as chunks.
            if (buffer) chunks.push(buffer.subarray(0, size));
            buffer = null;
            chunks.push(chunk);
          }
          size += chunk.byteLength;
        }
        const data = buffer
          ? size === buffer.byteLength
            ? buffer
            : Buffer.from(buffer.subarray(0, size))
          : Buffer.concat(chunks, size);
        return { status: response.status, mimeType, data };
      },
      catch: (cause) => new MediaReadError({ message: "Could not read media.", cause }),
    }).pipe(Effect.orElseSucceed(() => null));
  }),
});

export const takeWslImagePaste = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.TAKE_WSL_IMAGE_PASTE_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.Uint8Array),
  handler: Effect.fn("desktop.ipc.window.takeWslImagePaste")(function* () {
    const focused = Electron.webContents.getFocusedWebContents();
    if (!focused) return null;
    const png = yield* Effect.promise(() => WslImagePaste.takeWslImagePaste(focused));
    return focused === Electron.webContents.getFocusedWebContents() ? png : null;
  }),
});

export const writeClipboardPng = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.WRITE_CLIPBOARD_PNG_CHANNEL,
  payload: Schema.Uint8Array,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.writeClipboardPng")(function* (png) {
    yield* Effect.promise(() =>
      Electron.clipboard.write([
        new Electron.ClipboardItem({
          "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
        }),
      ]),
    );
  }),
});

export const openSystemSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_SYSTEM_SETTINGS_CHANNEL,
  payload: SystemSettingsPaneSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.openSystemSettings")(function* (pane) {
    const shell = yield* ElectronShell.ElectronShell;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin") return false;
    const owner = Electron.BrowserWindow.getFocusedWindow();
    const opened = yield* shell.openSystemSettings(pane);
    if (opened && environment.isPackaged) {
      const permissions = yield* MacPermissions.MacPermissions;
      const isGranted = yield* safariPermissionCheck;
      yield* permissions.showHelper(pane, owner, isGranted);
    }
    return opened;
  }),
});

const REMOTE_EDITOR_PROBE_CONCURRENCY = 8;

export const probeRemoteEditors = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PROBE_REMOTE_EDITORS_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Array(EditorId),
  handler: Effect.fn("desktop.ipc.window.probeRemoteEditors")(function* () {
    const env = yield* HostProcess.Environment;
    const resolved = yield* Effect.forEach(
      REMOTE_CAPABLE_EDITOR_IDS,
      (editorId) => {
        const editor = EDITORS.find((editor) => editor.id === editorId);
        return editor
          ? resolveEditorCommand(editor, env).pipe(Effect.map(Option.isSome))
          : Effect.succeed(false);
      },
      { concurrency: REMOTE_EDITOR_PROBE_CONCURRENCY },
    );
    return REMOTE_CAPABLE_EDITOR_IDS.filter((_, index) => resolved[index]);
  }),
});

export const pasteAsText = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PASTE_AS_TEXT_CHANNEL,
  payload: Schema.UndefinedOr(Schema.String),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.pasteAsText")(function* (threadPopoutName, event) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.main;
    if (
      event === undefined ||
      Option.isNone(window) ||
      window.value.isDestroyed() ||
      window.value.webContents.id !== event.sender.id
    ) {
      return;
    }
    // The app prepared one window for this paste: the main window, or the pop-out it names. The
    // keyboard can move while the request is on its way, and another window is not prepared.
    const target =
      threadPopoutName === undefined
        ? window
        : yield* (yield* DesktopWindow.DesktopWindow).threadPopout(threadPopoutName);
    const focused = Electron.webContents.getFocusedWebContents();
    if (
      focused &&
      !focused.isDestroyed() &&
      Option.isSome(target) &&
      Electron.BrowserWindow.fromWebContents(focused) === target.value
    ) {
      focused.paste();
    }
  }),
});

export const revealWindow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REVEAL_WINDOW_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.revealWindow")(function* (_input, event) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.main;
    if (
      event === undefined ||
      Option.isNone(window) ||
      window.value.webContents.id !== event.sender.id
    ) {
      return;
    }
    yield* electronWindow.reveal(window.value);
  }),
});

export const allowThreadPopout = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.ALLOW_THREAD_POPOUT_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.allowThreadPopout")(function* (name) {
    yield* (yield* DesktopWindow.DesktopWindow).allowThreadPopout(name);
  }),
});

export const revealThreadPopout = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REVEAL_THREAD_POPOUT_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.revealThreadPopout")(function* (name) {
    yield* (yield* DesktopWindow.DesktopWindow).revealThreadPopout(name);
  }),
});

const htmlFullscreenStates = new WeakMap<
  Electron.BrowserWindow,
  { owned: boolean; leaving: boolean }
>();

const htmlFullscreenState = (window: Electron.BrowserWindow) => {
  const existing = htmlFullscreenStates.get(window);
  if (existing !== undefined) return existing;
  const state = { owned: false, leaving: false };
  window.on("leave-full-screen", () => {
    // Leaving OS fullscreen any other way, such as F11, hands the window back to the user.
    if (!state.leaving) state.owned = false;
    state.leaving = false;
  });
  htmlFullscreenStates.set(window, state);
  return state;
};

// The main window keeps HTML fullscreen inside itself so preview guests stay in their webview,
// so the app's own fullscreen elements, such as chat videos, take the screen here.
export const syncHtmlFullscreen = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SYNC_HTML_FULLSCREEN_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.syncHtmlFullscreen")(function* (fullscreen, event) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const main = yield* electronWindow.main;
    if (
      event === undefined ||
      Option.isNone(main) ||
      main.value.isDestroyed() ||
      main.value.webContents.id !== event.sender.id
    ) {
      return;
    }
    const window = main.value;
    const state = htmlFullscreenState(window);
    if (fullscreen) {
      // macOS reports fullscreen until its exit animation ends, and Electron queues the re-entry.
      if (state.owned || (window.isFullScreen() && !state.leaving)) return;
      state.owned = true;
      window.setFullScreen(true);
    } else if (state.owned) {
      state.owned = false;
      state.leaving = window.isFullScreen();
      window.setFullScreen(false);
    }
  }),
});

const PICKED_THEME_FILE_MAX_BYTES = 256 * 1024;

export const pickThemeFiles = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PICK_THEME_FILES_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.NullOr(Schema.Array(PickedThemeFileSchema)),
  handler: Effect.fn("desktop.ipc.window.pickThemeFiles")(function* () {
    const dialog = yield* ElectronDialog.ElectronDialog;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const extensionsDir = path.join(yield* HostProcess.HomeDirectory, ".vscode", "extensions");
    const defaultPath = yield* fileSystem
      .exists(extensionsDir)
      .pipe(Effect.orElseSucceed(() => false));
    const paths = yield* dialog.pickFiles({
      owner: yield* electronWindow.focusedMainOrFirst,
      defaultPath: defaultPath ? Option.some(extensionsDir) : Option.none(),
      filters: [{ name: "JSON", extensions: ["json"] }],
      multiple: true,
    });
    if (paths.length === 0) {
      return null;
    }
    return yield* Effect.forEach(paths, (filePath) => {
      const name = path.basename(filePath);
      return Effect.gen(function* () {
        const info = yield* fileSystem.stat(filePath);
        const size = Number(info.size);
        if (size > PICKED_THEME_FILE_MAX_BYTES) {
          return { name, size, text: "" } satisfies PickedThemeFile;
        }
        const text = yield* fileSystem.readFileString(filePath);
        return { name, size, text } satisfies PickedThemeFile;
      }).pipe(Effect.orElseSucceed((): PickedThemeFile => ({ name, size: 0, text: "" })));
    });
  }),
});

export const checkSystemPermission = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CHECK_SYSTEM_PERMISSION_CHANNEL,
  payload: SystemSettingsPaneSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.checkSystemPermission")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin") return false;
    const check = yield* safariPermissionCheck;
    return yield* Effect.promise(check);
  }),
});

export const restartAudioService = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESTART_AUDIO_SERVICE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: ElectronAudio.restart,
});
