import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type ClientSettingsPatch,
  type ConfirmDialogOptions,
  type ContextMenuItem,
  type ContextMenuSource,
  type LocalApi,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { isWebUrl } from "./browser/webUrl";
import { requestConfirmDialog } from "./confirmDialog";
import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";
import { readBrowserClientSettings, writeBrowserClientSettings } from "./clientPersistenceStorage";
import { m } from "./i18n/messages";

let cachedApi: LocalApi | undefined;

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepJsonEqual(value, right[index]));
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  if (leftKeys.length !== Object.keys(rightObj).length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(rightObj, key) && deepJsonEqual(leftObj[key], rightObj[key]),
  );
}

function expectedClientSettingsMatch(
  current: ClientSettings,
  expected: ClientSettingsPatch,
): boolean {
  return Object.entries(expected).every(([key, value]) =>
    deepJsonEqual(current[key as keyof ClientSettings], value),
  );
}

const BROWSER_CLIENT_SETTINGS_LOCK_NAME = "t3code:client-settings";

function withBrowserClientSettingsLock<A>(work: () => A): Promise<A> {
  if (typeof navigator !== "undefined" && typeof navigator.locks?.request === "function") {
    return navigator.locks.request(BROWSER_CLIENT_SETTINGS_LOCK_NAME, () => work());
  }
  return Promise.resolve(work());
}

export function createLocalApi(): LocalApi {
  return {
    dialogs: {
      pickFolder: async (options) => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder(options);
      },
      confirm: async (message, options?: ConfirmDialogOptions) => {
        return requestConfirmDialog(message, options) ?? false;
      },
    },
    shell: {
      openExternal: async (url) => {
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(url);
          if (!opened) {
            throw new Error(m(msg("Unable to open link.")));
          }
          return;
        }

        if (!isWebUrl(url)) throw new Error(m(msg("Unable to open link.")));
        window.open(url, "_blank", "noopener,noreferrer");
      },
      openSystemSettings: async (pane) => {
        if (!window.desktopBridge) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
        const opened = await window.desktopBridge.openSystemSettings(pane);
        if (!opened) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
      },
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
        source?: ContextMenuSource,
      ): Promise<T | null> => {
        if (window.desktopBridge) {
          return window.desktopBridge.showContextMenu(items, position, source) as Promise<T | null>;
        }
        return showContextMenuFallback(items, position, source);
      },
      // Unlike native menus, the DOM fallback needs dismissal when underlying state disappears.
      close: async () => {
        if (!window.desktopBridge) {
          dismissContextMenu();
        }
      },
    },
    persistence: {
      getClientSettings: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getClientSettings();
        }
        return readBrowserClientSettings();
      },
      setClientSettings: async (settings) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setClientSettings(settings);
        }
        await withBrowserClientSettingsLock(() => {
          writeBrowserClientSettings(settings);
        });
      },
      ...(window.desktopBridge && !window.desktopBridge.patchClientSettings
        ? {}
        : {
            patchClientSettings: async (patch, expected) => {
              if (window.desktopBridge?.patchClientSettings) {
                return window.desktopBridge.patchClientSettings(patch, expected);
              }
              return withBrowserClientSettingsLock(() => {
                const latest: ClientSettings = {
                  ...DEFAULT_CLIENT_SETTINGS,
                  ...readBrowserClientSettings(),
                };
                if (expected !== undefined && !expectedClientSettingsMatch(latest, expected)) {
                  return { applied: false, settings: latest };
                }
                const merged = { ...latest, ...patch };
                writeBrowserClientSettings(merged);
                return { applied: true, settings: merged };
              });
            },
          }),
    },
  };
}

export function readLocalApi(): LocalApi | undefined {
  if (typeof window === "undefined") return undefined;
  if (cachedApi) return cachedApi;

  cachedApi = createLocalApi();
  return cachedApi;
}

export function ensureLocalApi(): LocalApi {
  const api = readLocalApi();
  if (!api) {
    throw new Error("Local API not found");
  }
  return api;
}
