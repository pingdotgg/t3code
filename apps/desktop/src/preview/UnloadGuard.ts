import { ipcRenderer } from "electron";

import {
  KEEPS_PAGE_LOADED_GLOBAL,
  PREPARE_UNLOAD_GLOBAL,
  RESTORE_SESSION_STORAGE_CHANNEL,
  RESTORES_PAGE_ARGUMENT,
  SAVE_SESSION_STORAGE_CHANNEL,
  TEXT_FIELD_SELECTOR,
  type SavedSessionStorage,
} from "./GuestProtocol.ts";

const holdsText = (field: HTMLElement) =>
  field.isConnected &&
  (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
    ? field.value
    : (field.textContent ?? "")
  ).trim() !== "";

/** Audio can pause between tracks, when Chromium no longer calls the page audible. */
const playsMedia = () =>
  [...document.querySelectorAll<HTMLMediaElement>("video, audio")].some(
    (media) => !media.paused && !media.muted,
  );

/** Asks the page's own unsaved-changes guard. Chromium destroys a webview's page even when it objects. */
const guardsUnload = () => {
  const event = document.createEvent("BeforeUnloadEvent") as BeforeUnloadEvent;
  event.initEvent("beforeunload", false, true);
  window.dispatchEvent(event);
  return event.defaultPrevented || event.returnValue !== "";
};

const saveSessionStorage = () => {
  if (sessionStorage.length === 0) return;
  const saved: SavedSessionStorage = [location.origin, Object.entries(sessionStorage)];
  ipcRenderer.sendSync(SAVE_SESSION_STORAGE_CHANNEL, saved);
};

/** Reports whether unloading a page someone used would lose what its saved history cannot bring back. */
export function installUnloadGuard(): void {
  const edited = new Set<HTMLElement>();
  window.addEventListener(
    "input",
    (event) => {
      const field = event.composedPath()[0];
      if (!event.isTrusted || !(field instanceof HTMLElement)) return;
      for (const other of edited) if (!holdsText(other)) edited.delete(other);
      if (field.isContentEditable || field.matches(TEXT_FIELD_SELECTOR)) edited.add(field);
    },
    true,
  );
  Object.assign(globalThis, {
    [KEEPS_PAGE_LOADED_GLOBAL]: () => [...edited].some(holdsText) || playsMedia() || guardsUnload(),
    // Added this late, even again, it runs after the page's own handlers, where sites save drafts.
    [PREPARE_UNLOAD_GLOBAL]: () => {
      window.removeEventListener("pagehide", saveSessionStorage);
      window.addEventListener("pagehide", saveSessionStorage);
    },
  });
}

/** Runs before the page's own scripts, which may look for a login or a wizard's earlier steps. */
export function restoreSessionStorage(): void {
  if (!process.argv.includes(RESTORES_PAGE_ARGUMENT)) return;
  const entries: SavedSessionStorage[1] =
    ipcRenderer.sendSync(RESTORE_SESSION_STORAGE_CHANNEL) ?? [];
  try {
    for (const [key, value] of entries) sessionStorage.setItem(key, value);
  } catch {
    // Blocked or over quota. The page starts without it, and the rest of the preload must still run.
  }
}
