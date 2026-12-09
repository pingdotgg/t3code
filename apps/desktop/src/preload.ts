import type {
  ClientSettings,
  DesktopBridge,
  DesktopPreviewAnnotationVoiceEvent,
  DesktopPreviewFindResultEvent,
  DesktopPreviewOpenLinkEvent,
  DesktopPreviewPointerEvent,
  DesktopPreviewRecordingInputEvent,
  DesktopPreviewTabState,
  DesktopSnapShotEvent,
} from "@t3tools/contracts";
import { exposeClerkBridge } from "@clerk/electron/preload";
import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";

import * as IpcChannels from "./ipc/channels.ts";
import { mergeLegacyLocalStorage } from "./legacyLocalStorageMerge.ts";

declare const __T3CODE_BUILD_CONNECT_CONFIG__: NonNullable<DesktopBridge["connectConfig"]> | null;

const SNAP_SHOT_EVENT_TYPES = new Set([
  "requested",
  "started",
  "ready",
  "failed",
  "shortcut-changed",
]);
function isSnapShotEvent(value: unknown): value is DesktopSnapShotEvent {
  if (typeof value !== "object" || value === null) return false;
  const { type, id } = value as { type?: unknown; id?: unknown };
  return (
    typeof type === "string" &&
    SNAP_SHOT_EVENT_TYPES.has(type) &&
    (id === undefined || typeof id === "string")
  );
}

exposeClerkBridge({ passkeys: true });

interface PreloadBootPayload {
  readonly bootId?: string;
  readonly branding?: ReturnType<DesktopBridge["getAppBranding"]>;
  readonly primaryPasteEnabled?: boolean;
  readonly localEnvironmentEnabled?: boolean;
  readonly windowFullscreen?: boolean;
  readonly relayTelemetryEnabled?: boolean;
  readonly localEnvironmentBootstraps?: ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>;
  readonly initialConnectionCatalogNull?: boolean;
  readonly initialClientSettings?: ClientSettings | null;
  readonly hasLegacyLocalStorage?: boolean;
  readonly systemLocale?: string;
  readonly preferredSystemLanguages?: readonly string[];
  readonly bootPrimaryShellSeedJson?: string;
}

// Fetch one-shot startup metadata over trusted main-frame sync IPC instead of process.argv so
// workspace paths, project names, and client settings are never exposed in OS command lines, and
// Cmd+R reloads or crash recoveries cleanly receive null.
const preloadBoot: PreloadBootPayload | null = (() => {
  try {
    const payload: unknown = ipcRenderer.sendSync(IpcChannels.TAKE_PRELOAD_BOOT_CHANNEL);
    return typeof payload === "object" && payload !== null ? (payload as PreloadBootPayload) : null;
  } catch {
    return null;
  }
})();
const isInitialWindowBoot = preloadBoot !== null;

// Runs before any app script reads localStorage. See DesktopLegacyLocalStorage.
if (!isInitialWindowBoot || preloadBoot?.hasLegacyLocalStorage !== false) {
  try {
    const legacyItems: unknown = ipcRenderer.sendSync(
      IpcChannels.TAKE_LEGACY_LOCAL_STORAGE_CHANNEL,
    );
    if (typeof legacyItems === "object" && legacyItems !== null) {
      if (mergeLegacyLocalStorage(window.localStorage, legacyItems as Record<string, string>)) {
        void ipcRenderer.invoke(IpcChannels.COMPLETE_LEGACY_LOCAL_STORAGE_CHANNEL);
      }
    }
  } catch {}
}

// Refresh Frame 0 boot hints from persisted desktop state before renderer scripts execute.
// bootPrimaryShellSeedJson intentionally replaces any prior t3code:boot-shell-v1 entry so
// deleted or added projects reflect the latest shutdown snapshot on initial launch.
if (isInitialWindowBoot) {
  try {
    if (
      typeof preloadBoot?.bootPrimaryShellSeedJson === "string" &&
      preloadBoot.bootPrimaryShellSeedJson.length > 0
    ) {
      window.localStorage.setItem("t3code:boot-shell-v1", preloadBoot.bootPrimaryShellSeedJson);
    }
  } catch {}

  // Hand off persisted client settings and the one-shot initial-reveal marker via sessionStorage.
  try {
    window.sessionStorage.setItem("t3code:initial-reveal-pending-v1", "1");
    if (
      preloadBoot?.initialClientSettings !== null &&
      typeof preloadBoot?.initialClientSettings === "object" &&
      window.sessionStorage.getItem("t3code:boot-client-settings-v1") === null
    ) {
      window.sessionStorage.setItem(
        "t3code:boot-client-settings-v1",
        JSON.stringify(preloadBoot.initialClientSettings),
      );
    }
  } catch {}
} else {
  // On Cmd+R reload, background forceReload, or popout window open, drop cached boot client
  // settings (so live disk settings reload via IPC) and the initial-reveal marker (so reloads
  // never call revealWindow and steal OS focus).
  try {
    window.sessionStorage.removeItem("t3code:boot-client-settings-v1");
    window.sessionStorage.removeItem("t3code:initial-reveal-pending-v1");
  } catch {}
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Electron exposes the client platform in its sandboxed preload process.
const clientPlatform = process.platform;

if (clientPlatform === "darwin") {
  // Native buttons ignore Chromium zoom; reserve native points even after reload.
  const syncWindowControlInset = () => {
    document.documentElement?.style.setProperty(
      "--desktop-window-controls-inset",
      `${90 / webFrame.getZoomFactor()}px`,
    );
  };
  if (document.documentElement) {
    syncWindowControlInset();
  }
  window.addEventListener("DOMContentLoaded", syncWindowControlInset, { once: true });
  window.addEventListener("resize", syncWindowControlInset);
}

const syncHtmlFullscreen = () => {
  const element = document.fullscreenElement;
  // A preview guest's fullscreen surfaces here as its <webview>, which stays inside the window.
  void ipcRenderer.invoke(
    IpcChannels.SYNC_HTML_FULLSCREEN_CHANNEL,
    element !== null && element.tagName !== "WEBVIEW",
  );
};
// A reload or renderer crash never reports the old document's exit, so always sync on reloads
// or crash recovery, and skip only on initial window boot when the window starts non-fullscreen.
if (
  !isInitialWindowBoot ||
  document.fullscreenElement !== null ||
  preloadBoot?.windowFullscreen === true
) {
  syncHtmlFullscreen();
}
document.addEventListener("fullscreenchange", syncHtmlFullscreen);

let primaryPasteEnabled =
  typeof preloadBoot?.primaryPasteEnabled === "boolean" ? preloadBoot.primaryPasteEnabled : true;
if (typeof preloadBoot?.primaryPasteEnabled !== "boolean") {
  try {
    primaryPasteEnabled =
      ipcRenderer.sendSync(IpcChannels.GET_PRIMARY_PASTE_ENABLED_CHANNEL) !== false;
  } catch {}
}

if (!primaryPasteEnabled) {
  // Blink pastes the PRIMARY selection on a middle-click mouseup unless it is default-prevented.
  window.addEventListener(
    "mouseup",
    (event) => {
      if (event.button === 1) event.preventDefault();
    },
    true,
  );
}

function unwrapEnsureSshEnvironmentResult(result: unknown) {
  if (
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    result.type === IpcChannels.SSH_PASSWORD_PROMPT_CANCELLED_RESULT
  ) {
    const message =
      "message" in result && typeof result.message === "string"
        ? result.message
        : "SSH authentication cancelled.";
    throw new Error(message);
  }
  return result as Awaited<ReturnType<DesktopBridge["ensureSshEnvironment"]>>;
}

function preloadNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : 0;
}

const PRELOAD_STARTED_AT = preloadNowMs();
const LOCAL_ENVIRONMENT_BOOTSTRAPS_CACHE_TTL_MS = 1_500;
const LOCAL_ENVIRONMENT_BOOTSTRAPS_EARLY_TTL_MS = 800;
const LOCAL_ENVIRONMENT_BOOTSTRAPS_EMPTY_TTL_MS = 50;

function localEnvironmentBootstrapsCacheTtlMs(
  bootstraps: ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>,
): number {
  if (bootstraps.some((entry) => typeof entry.bootstrapToken === "string")) {
    return LOCAL_ENVIRONMENT_BOOTSTRAPS_CACHE_TTL_MS;
  }
  if (bootstraps.some((entry) => entry.httpBaseUrl !== null)) {
    return LOCAL_ENVIRONMENT_BOOTSTRAPS_EARLY_TTL_MS;
  }
  return 0;
}

let hasCachedAppBranding = preloadBoot !== null && "branding" in preloadBoot;
let cachedAppBranding: ReturnType<DesktopBridge["getAppBranding"]> =
  hasCachedAppBranding && typeof preloadBoot?.branding === "object" && preloadBoot.branding !== null
    ? preloadBoot.branding
    : null;
let cachedRelayTelemetryEnabled: boolean | null =
  typeof preloadBoot?.relayTelemetryEnabled === "boolean"
    ? preloadBoot.relayTelemetryEnabled
    : null;
let cachedSystemLocale: string | null | undefined =
  typeof preloadBoot?.systemLocale === "string" ? preloadBoot.systemLocale : undefined;
let cachedPreferredSystemLanguages: readonly string[] | undefined = Array.isArray(
  preloadBoot?.preferredSystemLanguages,
)
  ? preloadBoot.preferredSystemLanguages.filter((tag): tag is string => typeof tag === "string")
  : undefined;
let cachedLocalEnvironmentEnabled: boolean | undefined =
  isInitialWindowBoot && typeof preloadBoot?.localEnvironmentEnabled === "boolean"
    ? preloadBoot.localEnvironmentEnabled
    : undefined;
let cachedLocalEnvironmentBootstraps:
  | ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>
  | undefined =
  isInitialWindowBoot && Array.isArray(preloadBoot?.localEnvironmentBootstraps)
    ? preloadBoot.localEnvironmentBootstraps
    : undefined;
let cachedLocalEnvironmentBootstrapsExpiresAt =
  cachedLocalEnvironmentBootstraps !== undefined
    ? (() => {
        const ttlMs = localEnvironmentBootstrapsCacheTtlMs(cachedLocalEnvironmentBootstraps);
        return ttlMs > 0 ? PRELOAD_STARTED_AT + ttlMs : 0;
      })()
    : 0;
let cachedWindowFullscreenState: boolean | undefined =
  isInitialWindowBoot && typeof preloadBoot?.windowFullscreen === "boolean"
    ? preloadBoot.windowFullscreen
    : undefined;
let hasInitialClientSettings =
  isInitialWindowBoot && preloadBoot !== null && "initialClientSettings" in preloadBoot;
let initialClientSettings: ClientSettings | null =
  hasInitialClientSettings &&
  (preloadBoot?.initialClientSettings === null ||
    typeof preloadBoot?.initialClientSettings === "object")
    ? (preloadBoot.initialClientSettings ?? null)
    : null;
let initialConnectionCatalogNull =
  isInitialWindowBoot && preloadBoot?.initialConnectionCatalogNull === true;

if (clientPlatform === "darwin") {
  ipcRenderer.on(
    IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL,
    (_event: Electron.IpcRendererEvent, fullscreen: unknown) => {
      if (typeof fullscreen === "boolean") {
        cachedWindowFullscreenState = fullscreen;
      }
    },
  );
}

window.addEventListener("languagechange", () => {
  cachedSystemLocale = undefined;
  cachedPreferredSystemLanguages = undefined;
});

const DESKTOP_TOPOLOGY_CHANGED_EVENT = "t3:desktop-topology-changed";
const invalidateCachedLocalEnvironmentBootstraps = () => {
  cachedLocalEnvironmentBootstraps = undefined;
  cachedLocalEnvironmentBootstrapsExpiresAt = 0;
};
ipcRenderer.on(IpcChannels.LOCAL_ENVIRONMENT_TOPOLOGY_CHANGED_CHANNEL, () => {
  invalidateCachedLocalEnvironmentBootstraps();
  window.dispatchEvent(new Event(DESKTOP_TOPOLOGY_CHANGED_EVENT));
});

const RENDERER_IDLE_COMPACT_EVENT = "t3:renderer-idle-compact";
const DESKTOP_IDLE_COMPACT_CHANNEL = "t3:desktop:idle-compact";
window.addEventListener(RENDERER_IDLE_COMPACT_EVENT, () => {
  try {
    webFrame.clearCache();
  } catch {
    // Ignore environments where Blink memory cache clearing is unavailable.
  }
  ipcRenderer.send(DESKTOP_IDLE_COMPACT_CHANNEL);
});

contextBridge.exposeInMainWorld("desktopBridge", {
  connectConfig: __T3CODE_BUILD_CONNECT_CONFIG__,
  isCustomFrontend: () => ipcRenderer.sendSync(IpcChannels.IS_CUSTOM_FRONTEND_CHANNEL) === true,
  restoreBundledFrontend: () => ipcRenderer.invoke(IpcChannels.RESTORE_BUNDLED_FRONTEND_CHANNEL),
  getDatabaseMigrationProgress: () =>
    ipcRenderer.invoke(IpcChannels.GET_DATABASE_MIGRATION_PROGRESS_CHANNEL),
  getAppBranding: () => {
    if (!hasCachedAppBranding) {
      const result = ipcRenderer.sendSync(IpcChannels.GET_APP_BRANDING_CHANNEL);
      cachedAppBranding =
        typeof result === "object" && result !== null
          ? (result as ReturnType<DesktopBridge["getAppBranding"]>)
          : null;
      hasCachedAppBranding = true;
    }
    return cachedAppBranding;
  },
  getRelayTelemetryEnabled: () => {
    if (cachedRelayTelemetryEnabled === null) {
      const enabled = ipcRenderer.sendSync(IpcChannels.GET_RELAY_TELEMETRY_ENABLED_CHANNEL);
      if (enabled !== null) {
        cachedRelayTelemetryEnabled = enabled === true;
      }
    }
    return cachedRelayTelemetryEnabled;
  },
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  getClientPlatform: () => clientPlatform,
  restartAudioService: () => ipcRenderer.invoke(IpcChannels.RESTART_AUDIO_SERVICE_CHANNEL),
  setNotificationBadge: (badge) =>
    ipcRenderer.invoke(IpcChannels.SET_NOTIFICATION_BADGE_CHANNEL, badge),
  onNotificationBadgeClear: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IpcChannels.SET_NOTIFICATION_BADGE_CHANNEL, handler);
    return () => ipcRenderer.removeListener(IpcChannels.SET_NOTIFICATION_BADGE_CHANNEL, handler);
  },
  onTrackpadScrollBegin: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IpcChannels.TRACKPAD_SCROLL_BEGIN_CHANNEL, handler);
    return () => ipcRenderer.removeListener(IpcChannels.TRACKPAD_SCROLL_BEGIN_CHANNEL, handler);
  },
  onTrackpadScrollEnd: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IpcChannels.TRACKPAD_SCROLL_END_CHANNEL, handler);
    return () => ipcRenderer.removeListener(IpcChannels.TRACKPAD_SCROLL_END_CHANNEL, handler);
  },
  revealWindow: () => ipcRenderer.invoke(IpcChannels.REVEAL_WINDOW_CHANNEL),
  allowThreadPopout: (name) => ipcRenderer.invoke(IpcChannels.ALLOW_THREAD_POPOUT_CHANNEL, name),
  revealThreadPopout: (name) => ipcRenderer.invoke(IpcChannels.REVEAL_THREAD_POPOUT_CHANNEL, name),
  getPrimaryPasteEnabled: () => primaryPasteEnabled,
  getSystemLocale: () => {
    if (cachedSystemLocale === undefined) {
      const result = ipcRenderer.sendSync(IpcChannels.GET_SYSTEM_LOCALE_CHANNEL);
      cachedSystemLocale = typeof result === "string" ? result : null;
    }
    return cachedSystemLocale;
  },
  getPreferredSystemLanguages: () => {
    if (cachedPreferredSystemLanguages === undefined) {
      const result: unknown = ipcRenderer.sendSync(
        IpcChannels.GET_PREFERRED_SYSTEM_LANGUAGES_CHANNEL,
      );
      cachedPreferredSystemLanguages = Array.isArray(result)
        ? result.filter((tag): tag is string => typeof tag === "string")
        : [];
    }
    return cachedPreferredSystemLanguages;
  },
  getLocalEnvironmentBootstraps: () => {
    const now = preloadNowMs();
    if (
      cachedLocalEnvironmentBootstraps !== undefined &&
      now < cachedLocalEnvironmentBootstrapsExpiresAt
    ) {
      return cachedLocalEnvironmentBootstraps;
    }
    const result = ipcRenderer.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL);
    const bootstraps = Array.isArray(result)
      ? (result as ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>)
      : [];
    cachedLocalEnvironmentBootstraps = bootstraps;
    const ttlMs = localEnvironmentBootstrapsCacheTtlMs(bootstraps);
    cachedLocalEnvironmentBootstrapsExpiresAt =
      now + (ttlMs > 0 ? ttlMs : LOCAL_ENVIRONMENT_BOOTSTRAPS_EMPTY_TTL_MS);
    return bootstraps;
  },
  getLocalEnvironmentBearerToken: () =>
    ipcRenderer
      .invoke(IpcChannels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL)
      .then((token: string) => {
        // Backend readiness can arrive while an empty bootstrap result is still cached; clear it
        // immediately so the renderer reads the live local endpoint without waiting for TTL expiry.
        if (token) {
          cachedLocalEnvironmentBootstraps = undefined;
          cachedLocalEnvironmentBootstrapsExpiresAt = 0;
        }
        return token;
      }),
  getLocalEnvironmentEnabled: () => {
    if (cachedLocalEnvironmentEnabled === undefined) {
      cachedLocalEnvironmentEnabled =
        ipcRenderer.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL) !== false;
    }
    return cachedLocalEnvironmentEnabled;
  },
  setLocalEnvironmentEnabled: async (enabled) => {
    cachedLocalEnvironmentEnabled = undefined;
    cachedLocalEnvironmentBootstraps = undefined;
    cachedLocalEnvironmentBootstrapsExpiresAt = 0;
    try {
      await ipcRenderer.invoke(IpcChannels.SET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL, enabled);
    } finally {
      cachedLocalEnvironmentEnabled = undefined;
      cachedLocalEnvironmentBootstraps = undefined;
      cachedLocalEnvironmentBootstrapsExpiresAt = 0;
    }
  },
  getHostEnvironmentId: () => ipcRenderer.invoke(IpcChannels.GET_HOST_ENVIRONMENT_ID_CHANNEL),
  getClientSettings: () => {
    if (hasInitialClientSettings) {
      hasInitialClientSettings = false;
      const seeded = initialClientSettings;
      initialClientSettings = null;
      return Promise.resolve(seeded);
    }
    return ipcRenderer.invoke(IpcChannels.GET_CLIENT_SETTINGS_CHANNEL);
  },
  setClientSettings: (settings) => {
    hasInitialClientSettings = false;
    initialClientSettings = null;
    try {
      window.sessionStorage.setItem("t3code:boot-client-settings-v1", JSON.stringify(settings));
    } catch {}
    return ipcRenderer.invoke(IpcChannels.SET_CLIENT_SETTINGS_CHANNEL, settings);
  },
  requestSnapShotPermissions: (includeAccessibility) =>
    ipcRenderer.invoke(IpcChannels.REQUEST_SNAP_SHOT_PERMISSIONS_CHANNEL, includeAccessibility),
  getSnapShotState: () => ipcRenderer.invoke(IpcChannels.GET_SNAP_SHOT_STATE_CHANNEL),
  setupSnapShot: (action) => ipcRenderer.invoke(IpcChannels.SETUP_SNAP_SHOT_CHANNEL, action),
  previewSnapShotConfig: (request) =>
    ipcRenderer.invoke(IpcChannels.PREVIEW_SNAP_SHOT_CONFIG_CHANNEL, request),
  applySnapShotConfig: (id) => ipcRenderer.invoke(IpcChannels.APPLY_SNAP_SHOT_CONFIG_CHANNEL, id),
  checkSnapShotShortcut: (shortcut) =>
    ipcRenderer.invoke(IpcChannels.CHECK_SNAP_SHOT_SHORTCUT_CHANNEL, shortcut),
  setSnapShotShortcutSuppressed: (suppressed) =>
    ipcRenderer.invoke(IpcChannels.SET_SNAP_SHOT_SHORTCUT_SUPPRESSED_CHANNEL, suppressed),
  listPendingSnapShots: () => ipcRenderer.invoke(IpcChannels.LIST_PENDING_SNAP_SHOTS_CHANNEL),
  readSnapShot: (id) => ipcRenderer.invoke(IpcChannels.READ_SNAP_SHOT_CHANNEL, id),
  setSnapShotAnimationDestination: (destination) =>
    ipcRenderer.invoke(IpcChannels.SET_SNAP_SHOT_ANIMATION_DESTINATION_CHANNEL, destination),
  dismissSnapShotAnimation: (id) =>
    ipcRenderer.invoke(IpcChannels.DISMISS_SNAP_SHOT_ANIMATION_CHANNEL, id),
  acknowledgeSnapShot: (id) => ipcRenderer.invoke(IpcChannels.ACKNOWLEDGE_SNAP_SHOT_CHANNEL, id),
  getConnectionCatalog: () => {
    if (initialConnectionCatalogNull) {
      initialConnectionCatalogNull = false;
      return Promise.resolve(null);
    }
    return ipcRenderer.invoke(IpcChannels.GET_CONNECTION_CATALOG_CHANNEL);
  },
  setConnectionCatalog: (catalog, sshTunnelClaim) => {
    initialConnectionCatalogNull = false;
    return ipcRenderer.invoke(
      IpcChannels.SET_CONNECTION_CATALOG_CHANNEL,
      sshTunnelClaim === undefined ? catalog : { catalog, sshTunnelClaim },
    );
  },
  discoverSshHosts: () => ipcRenderer.invoke(IpcChannels.DISCOVER_SSH_HOSTS_CHANNEL),
  resolveSshHost: (alias) => ipcRenderer.invoke(IpcChannels.RESOLVE_SSH_HOST_CHANNEL, alias),
  ensureSshEnvironment: async (target, options) =>
    unwrapEnsureSshEnvironmentResult(
      await ipcRenderer.invoke(IpcChannels.ENSURE_SSH_ENVIRONMENT_CHANNEL, {
        target,
        ...(options === undefined ? {} : { options }),
      }),
    ),
  releaseSshTunnelClaim: (claim) =>
    ipcRenderer.invoke(IpcChannels.RELEASE_SSH_TUNNEL_CLAIM_CHANNEL, claim),
  disconnectSshEnvironment: (target) =>
    ipcRenderer.invoke(IpcChannels.DISCONNECT_SSH_ENVIRONMENT_CHANNEL, target),
  fetchSshEnvironmentDescriptor: (httpBaseUrl) =>
    ipcRenderer.invoke(IpcChannels.FETCH_SSH_ENVIRONMENT_DESCRIPTOR_CHANNEL, { httpBaseUrl }),
  bootstrapSshBearerSession: (httpBaseUrl, credential) =>
    ipcRenderer.invoke(IpcChannels.BOOTSTRAP_SSH_BEARER_SESSION_CHANNEL, {
      httpBaseUrl,
      credential,
    }),
  fetchSshSessionState: (httpBaseUrl, bearerToken) =>
    ipcRenderer.invoke(IpcChannels.FETCH_SSH_SESSION_STATE_CHANNEL, { httpBaseUrl, bearerToken }),
  onSshPasswordPrompt: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
      if (typeof request !== "object" || request === null) return;
      listener(request as Parameters<typeof listener>[0]);
    };

    ipcRenderer.on(IpcChannels.SSH_PASSWORD_PROMPT_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.SSH_PASSWORD_PROMPT_CHANNEL, wrappedListener);
    };
  },
  onSshPasswordPromptSettled: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, requestId: unknown) => {
      if (typeof requestId !== "string") return;
      listener(requestId);
    };

    ipcRenderer.on(IpcChannels.SSH_PASSWORD_PROMPT_SETTLED_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.SSH_PASSWORD_PROMPT_SETTLED_CHANNEL, wrappedListener);
    };
  },
  resolveSshPasswordPrompt: (requestId, password) =>
    ipcRenderer.invoke(IpcChannels.RESOLVE_SSH_PASSWORD_PROMPT_CHANNEL, { requestId, password }),
  getServerExposureState: () => ipcRenderer.invoke(IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL),
  setServerExposureMode: (mode) =>
    ipcRenderer.invoke(IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL, mode),
  setTailscaleServeEnabled: (input) =>
    ipcRenderer.invoke(IpcChannels.SET_TAILSCALE_SERVE_ENABLED_CHANNEL, input),
  getAdvertisedEndpoints: () => ipcRenderer.invoke(IpcChannels.GET_ADVERTISED_ENDPOINTS_CHANNEL),
  getWslState: () => ipcRenderer.invoke(IpcChannels.GET_WSL_STATE_CHANNEL),
  setWslBackendEnabled: (enabled) =>
    ipcRenderer.invoke(IpcChannels.SET_WSL_BACKEND_ENABLED_CHANNEL, enabled).finally(() => {
      invalidateCachedLocalEnvironmentBootstraps();
      window.dispatchEvent(new Event(DESKTOP_TOPOLOGY_CHANGED_EVENT));
    }),
  setWslDistro: (distro) =>
    ipcRenderer.invoke(IpcChannels.SET_WSL_DISTRO_CHANNEL, distro).finally(() => {
      invalidateCachedLocalEnvironmentBootstraps();
      window.dispatchEvent(new Event(DESKTOP_TOPOLOGY_CHANGED_EVENT));
    }),
  setWslOnly: (enabled) =>
    ipcRenderer.invoke(IpcChannels.SET_WSL_ONLY_CHANNEL, enabled).finally(() => {
      invalidateCachedLocalEnvironmentBootstraps();
      window.dispatchEvent(new Event(DESKTOP_TOPOLOGY_CHANGED_EVENT));
    }),
  pickFolder: (options) => ipcRenderer.invoke(IpcChannels.PICK_FOLDER_CHANNEL, options),
  toLocalBackendPath: (backendId, path) =>
    ipcRenderer.invoke(IpcChannels.TO_LOCAL_BACKEND_PATH_CHANNEL, { backendId, path }),
  pickProjectFavicon: (initialPath) =>
    ipcRenderer.invoke(IpcChannels.PICK_PROJECT_FAVICON_CHANNEL, initialPath),
  pickThemeFiles: () => ipcRenderer.invoke(IpcChannels.PICK_THEME_FILES_CHANNEL, undefined),
  setTheme: (theme) => ipcRenderer.invoke(IpcChannels.SET_THEME_CHANNEL, theme),
  showContextMenu: (items, position, source) =>
    ipcRenderer.invoke(IpcChannels.CONTEXT_MENU_CHANNEL, {
      items,
      ...(position === undefined ? {} : { position }),
      ...(source === undefined ? {} : { source }),
    }),
  receiveProviderAuthCallback: (url: string) =>
    ipcRenderer.invoke(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL, url),
  cancelProviderAuthCallback: (url: string) =>
    ipcRenderer.invoke(IpcChannels.CANCEL_PROVIDER_AUTH_CALLBACK_CHANNEL, url),
  startFileDrag: (input) => ipcRenderer.invoke(IpcChannels.START_FILE_DRAG_CHANNEL, input),
  openExternal: (url: string) => ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL_CHANNEL, url),
  readMedia: (url: string) => ipcRenderer.invoke(IpcChannels.READ_MEDIA_CHANNEL, url),
  writeClipboardPng: (png: Uint8Array) =>
    ipcRenderer.invoke(IpcChannels.WRITE_CLIPBOARD_PNG_CHANNEL, png),
  checkSystemPermission: (pane: string) =>
    ipcRenderer.invoke(IpcChannels.CHECK_SYSTEM_PERMISSION_CHANNEL, pane),
  appleSpeech: {
    supportedLocales: () =>
      clientPlatform !== "darwin"
        ? Promise.resolve([])
        : ipcRenderer.invoke(IpcChannels.APPLE_SPEECH_AVAILABLE_CHANNEL, undefined),
    prepare: (locale: string) =>
      ipcRenderer.invoke(IpcChannels.APPLE_SPEECH_PREPARE_CHANNEL, locale),
    transcribe: (input: { locale: string; pcm: Uint8Array }) =>
      ipcRenderer.invoke(IpcChannels.APPLE_SPEECH_TRANSCRIBE_CHANNEL, input),
  },
  openSystemSettings: (pane: string) =>
    ipcRenderer.invoke(IpcChannels.OPEN_SYSTEM_SETTINGS_CHANNEL, pane),
  probeRemoteEditors: () => ipcRenderer.invoke(IpcChannels.PROBE_REMOTE_EDITORS_CHANNEL, undefined),
  pasteAsText: () => ipcRenderer.invoke(IpcChannels.PASTE_AS_TEXT_CHANNEL, undefined),
  onMenuAction: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, action: unknown) => {
      if (typeof action !== "string") return;
      listener(action);
    };

    ipcRenderer.on(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
    };
  },
  onSnapShotEvent: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, event: unknown) => {
      if (!isSnapShotEvent(event)) return;
      listener(event);
    };

    ipcRenderer.on(IpcChannels.SNAP_SHOT_EVENT_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.SNAP_SHOT_EVENT_CHANNEL, wrappedListener);
    };
  },
  onQuitShortcut: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, hint: unknown) => {
      if (typeof hint !== "object" || hint === null || !("state" in hint)) return;
      if (hint.state === "up") {
        listener({ state: "up" });
        return;
      }
      if (
        hint.state === "down" &&
        "mode" in hint &&
        (hint.mode === "hold" || hint.mode === "double-click")
      ) {
        listener({ state: "down", mode: hint.mode });
      }
    };

    ipcRenderer.on(IpcChannels.QUIT_SHORTCUT_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.QUIT_SHORTCUT_CHANNEL, wrappedListener);
    };
  },
  getWindowFullscreenState: () => {
    if (cachedWindowFullscreenState === undefined) {
      cachedWindowFullscreenState =
        ipcRenderer.sendSync(IpcChannels.GET_WINDOW_FULLSCREEN_STATE_CHANNEL) === true;
    }
    return cachedWindowFullscreenState;
  },
  getWindowZoomFactor: () => webFrame.getZoomFactor(),
  onWindowFullscreenStateChange: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, fullscreen: unknown) => {
      if (typeof fullscreen !== "boolean") return;
      listener(fullscreen);
    };

    ipcRenderer.on(IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL, wrappedListener);
    };
  },
  getUpdateState: () => ipcRenderer.invoke(IpcChannels.UPDATE_GET_STATE_CHANNEL),
  setUpdateChannel: (channel, minimumVersion) =>
    ipcRenderer.invoke(IpcChannels.UPDATE_SET_CHANNEL_CHANNEL, { channel, minimumVersion }),
  checkForUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_CHECK_CHANNEL),
  downloadUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_DOWNLOAD_CHANNEL),
  installUpdate: (expectedVersion) =>
    ipcRenderer.invoke(IpcChannels.UPDATE_INSTALL_CHANNEL, expectedVersion),
  cliCommand: {
    getState: () => ipcRenderer.invoke(IpcChannels.CLI_COMMAND_GET_STATE_CHANNEL),
    install: () => ipcRenderer.invoke(IpcChannels.CLI_COMMAND_INSTALL_CHANNEL),
    uninstall: () => ipcRenderer.invoke(IpcChannels.CLI_COMMAND_UNINSTALL_CHANNEL),
    addToPath: () => ipcRenderer.invoke(IpcChannels.CLI_COMMAND_ADD_TO_PATH_CHANNEL),
  },
  onUpdateState: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => {
      if (typeof state !== "object" || state === null) return;
      listener(state as Parameters<typeof listener>[0]);
    };

    ipcRenderer.on(IpcChannels.UPDATE_STATE_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.UPDATE_STATE_CHANNEL, wrappedListener);
    };
  },
  webLinks: {
    setReady: (ready) => ipcRenderer.invoke(IpcChannels.WEB_LINK_READY_CHANNEL, ready),
    onOpen: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, url: unknown) => {
        if (typeof url === "string") listener(url);
      };
      ipcRenderer.on(IpcChannels.WEB_LINK_OPEN_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.WEB_LINK_OPEN_CHANNEL, wrappedListener);
      };
    },
  },
  appActivation: {
    setReady: (ready) =>
      ipcRenderer.invoke(IpcChannels.DESKTOP_APP_ACTIVATION_READY_CHANNEL, ready),
    complete: (response) =>
      ipcRenderer.invoke(IpcChannels.DESKTOP_APP_ACTIVATION_COMPLETE_CHANNEL, response),
    onRequest: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
        if (typeof request !== "object" || request === null) return;
        listener(request as Parameters<typeof listener>[0]);
      };
      ipcRenderer.on(IpcChannels.DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(
          IpcChannels.DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL,
          wrappedListener,
        );
      };
    },
  },
  preview: {
    setForwardedShortcuts: (shortcuts) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_FORWARDED_SHORTCUTS_CHANNEL, shortcuts),
    createTab: (tabId, defaults) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CREATE_TAB_CHANNEL, {
        tabId,
        zoomFactor: defaults?.zoomFactor,
        serverTab: defaults?.serverTab,
        colorScheme: defaults?.colorScheme,
      }),
    closeTab: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_CLOSE_TAB_CHANNEL, { tabId }),
    registerWebview: (tabId, webContentsId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_REGISTER_WEBVIEW_CHANNEL, { tabId, webContentsId }),
    navigate: (tabId, url) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_NAVIGATE_CHANNEL, { tabId, url }),
    goBack: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_GO_BACK_CHANNEL, { tabId }),
    goForward: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_GO_FORWARD_CHANNEL, { tabId }),
    refresh: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_REFRESH_CHANNEL, { tabId }),
    stopLoading: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_STOP_LOADING_CHANNEL, { tabId }),
    zoomIn: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_ZOOM_IN_CHANNEL, { tabId }),
    zoomOut: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_ZOOM_OUT_CHANNEL, { tabId }),
    resetZoom: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_RESET_ZOOM_CHANNEL, { tabId }),
    setZoomFactor: (tabId, zoomFactor) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_ZOOM_FACTOR_CHANNEL, { tabId, zoomFactor }),
    hardReload: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_HARD_RELOAD_CHANNEL, { tabId }),
    setColorScheme: (tabId, colorScheme) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_COLOR_SCHEME_CHANNEL, { tabId, colorScheme }),
    setAudioMuted: (tabId, audioMuted) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_AUDIO_MUTED_CHANNEL, { tabId, audioMuted }),
    findInPage: (tabId, text, { forward, newSession }) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_FIND_IN_PAGE_CHANNEL, {
        tabId,
        text,
        forward,
        newSession,
      }),
    stopFindInPage: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_STOP_FIND_IN_PAGE_CHANNEL, { tabId }),
    setShown: (tabId, shown) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_SHOWN_CHANNEL, { tabId, shown }),
    setCaptureDrawn: (tabId, drawn) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_CAPTURE_DRAWN_CHANNEL, { tabId, drawn }),
    openDevTools: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_OPEN_DEVTOOLS_CHANNEL, { tabId }),
    listBrowserImportSources: () => ipcRenderer.invoke(IpcChannels.PREVIEW_IMPORT_SOURCES_CHANNEL),
    importBrowserCookies: (input) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_IMPORT_COOKIES_CHANNEL, input),
    clearCookies: (environmentId, profileId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CLEAR_COOKIES_CHANNEL, { environmentId, profileId }),
    clearCache: (environmentId, profileId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CLEAR_CACHE_CHANNEL, { environmentId, profileId }),
    getPreviewConfig: (environmentId, profileId, tunnelLoopback) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_GET_CONFIG_CHANNEL, {
        environmentId,
        profileId,
        tunnelLoopback,
      }),
    onTunnelAccessRequest: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
        if (typeof request !== "object" || request === null) return;
        listener(request as Parameters<typeof listener>[0]);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_TUNNEL_ACCESS_REQUEST_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(
          IpcChannels.PREVIEW_TUNNEL_ACCESS_REQUEST_CHANNEL,
          wrappedListener,
        );
    },
    resolveTunnelAccess: (requestId, url) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_TUNNEL_ACCESS_RESOLVE_CHANNEL, { requestId, url }),
    forwardPort: (environmentId, remotePort) =>
      ipcRenderer.invoke(IpcChannels.PORT_FORWARD_START_CHANNEL, { environmentId, remotePort }),
    stopPortForward: (environmentId, remotePort) =>
      ipcRenderer.invoke(IpcChannels.PORT_FORWARD_STOP_CHANNEL, { environmentId, remotePort }),
    listPortForwards: () => ipcRenderer.invoke(IpcChannels.PORT_FORWARD_LIST_CHANNEL),
    sharesLoopback: (environmentId) =>
      ipcRenderer.invoke(IpcChannels.PORT_FORWARD_SHARES_LOOPBACK_CHANNEL, { environmentId }),
    onPortForwards: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, forwards: unknown) => {
        if (!Array.isArray(forwards)) return;
        listener(forwards);
      };
      ipcRenderer.on(IpcChannels.PORT_FORWARD_CHANGE_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PORT_FORWARD_CHANGE_CHANNEL, wrappedListener);
    },
    setAnnotationTheme: (theme) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_ANNOTATION_THEME_CHANNEL, { theme }),
    setAnnotationSendEnabled: (tabId, enabled) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_ANNOTATION_SEND_ENABLED_CHANNEL, {
        tabId,
        enabled,
      }),
    annotationVoice: {
      onEvent: (listener) => {
        const onEvent = (_event: Electron.IpcRendererEvent, tabId: string, value: unknown) => {
          if (typeof tabId !== "string" || typeof value !== "object" || value === null) return;
          listener(tabId, value as DesktopPreviewAnnotationVoiceEvent);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_ANNOTATION_VOICE_EVENT_CHANNEL, onEvent);
        return () => ipcRenderer.off(IpcChannels.PREVIEW_ANNOTATION_VOICE_EVENT_CHANNEL, onEvent);
      },
      update: (state) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_ANNOTATION_VOICE_STATE_CHANNEL, state),
    },
    pickElement: (tabId, voice) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_PICK_ELEMENT_CHANNEL, { tabId, voice }),
    cancelPickElement: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CANCEL_PICK_ELEMENT_CHANNEL, { tabId }),
    captureScreenshot: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CAPTURE_SCREENSHOT_CHANNEL, { tabId }),
    revealArtifact: (path) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_REVEAL_ARTIFACT_CHANNEL, { path }),
    copyArtifactToClipboard: (path) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_COPY_ARTIFACT_CHANNEL, { path }),
    readArtifact: (artifactId, maxBytes) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_READ_ARTIFACT_CHANNEL, { artifactId, maxBytes }),
    pictureInPicture: {
      open: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_PICTURE_IN_PICTURE_OPEN_CHANNEL, { tabId }),
      close: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_PICTURE_IN_PICTURE_CLOSE_CHANNEL, { tabId }),
    },
    recording: {
      onInput: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, event: unknown) => {
          if (typeof event !== "object" || event === null) return;
          listener(event as DesktopPreviewRecordingInputEvent);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_RECORDING_INPUT_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.PREVIEW_RECORDING_INPUT_CHANNEL, wrappedListener);
      },
      startScreencast: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_START_CHANNEL, { tabId }),
      stopScreencast: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_STOP_CHANNEL, { tabId }),
      save: (tabId, mimeType, data) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_SAVE_CHANNEL, {
          tabId,
          mimeType,
          data,
        }),
    },
    onStateChange: (listener) => {
      const wrappedListener = (
        _event: Electron.IpcRendererEvent,
        tabId: unknown,
        state: unknown,
      ) => {
        if (typeof tabId !== "string" || typeof state !== "object" || state === null) return;
        listener(tabId, state as DesktopPreviewTabState);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_STATE_CHANGE_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_STATE_CHANGE_CHANNEL, wrappedListener);
    },
    onPointerEvent: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, pointerEvent: unknown) => {
        if (typeof pointerEvent !== "object" || pointerEvent === null) return;
        listener(pointerEvent as DesktopPreviewPointerEvent);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_POINTER_EVENT_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_POINTER_EVENT_CHANNEL, wrappedListener);
    },
    onOpenLink: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, linkEvent: unknown) => {
        if (typeof linkEvent !== "object" || linkEvent === null) return;
        listener(linkEvent as DesktopPreviewOpenLinkEvent);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_OPEN_LINK_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_OPEN_LINK_CHANNEL, wrappedListener);
    },
    onFindResult: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, findEvent: unknown) => {
        if (typeof findEvent !== "object" || findEvent === null) return;
        listener(findEvent as DesktopPreviewFindResultEvent);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_FIND_RESULT_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_FIND_RESULT_CHANNEL, wrappedListener);
    },
  },
} satisfies DesktopBridge);
