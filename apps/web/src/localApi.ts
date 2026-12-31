import type {
  ConfirmDialogOptions,
  ContextMenuItem,
  ContextMenuSource,
  LocalApi,
} from "@t3tools/contracts/ipc";
import { getMessages, msg } from "gt-react";

import { isWebUrl } from "@t3tools/shared/url";
import { requestConfirmDialog } from "./confirmDialog";
import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";
import { readBrowserClientSettings, writeBrowserClientSettings } from "./clientPersistenceStorage";

let cachedApi: LocalApi | undefined;

export interface PendingWebExternalOpen {
  readonly navigate: (url: string) => void;
  readonly cancel: () => void;
}

export function beginWebExternalOpen(failureMessage: string): PendingWebExternalOpen {
  // `noopener` makes open() return null even on success, so open a blank tab to detect a
  // blocked pop-up, then navigate it through a `noreferrer` link to keep our origin private.
  const opened = window.open("", "_blank");
  if (!opened) throw new Error(failureMessage);
  opened.opener = null;
  return {
    navigate: (url) => {
      if (opened.closed) return;
      if (!isWebUrl(url)) {
        opened.close();
        throw new Error(failureMessage);
      }
      const link = opened.document.createElement("a");
      link.href = url;
      link.rel = "noreferrer";
      opened.document.body.append(link);
      link.click();
    },
    cancel: () => {
      if (!opened.closed) {
        opened.close();
      }
    },
  };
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
        const m = await getMessages();
        const failureMessage = m(msg("Unable to open link."));
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(url);
          if (!opened) {
            throw new Error(failureMessage);
          }
          return;
        }

        if (!isWebUrl(url)) throw new Error(failureMessage);
        beginWebExternalOpen(failureMessage).navigate(url);
      },
      openSystemSettings: async (pane) => {
        const m = await getMessages();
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
        options?: { minWidth: number },
      ): Promise<T | null> => {
        const m = await getMessages();
        return showContextMenuFallback(items, position, source, m, options?.minWidth);
      },
      close: async () => {
        dismissContextMenu();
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
        writeBrowserClientSettings(settings);
      },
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
