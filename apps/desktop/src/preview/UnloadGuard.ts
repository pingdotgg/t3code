import { ipcRenderer } from "electron";

import {
  KEEPS_PAGE_LOADED_GLOBAL,
  RESTORES_PAGE_ARGUMENT,
  SESSION_STORAGE_CHANNEL,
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
  });
}

/** Runs before the page's own scripts, which may look for a login or a wizard's earlier steps. */
export function restoreSessionStorage(): void {
  if (!process.argv.includes(RESTORES_PAGE_ARGUMENT)) return;
  const saved = ipcRenderer.sendSync(SESSION_STORAGE_CHANNEL) as SavedSessionStorage | null;
  if (saved?.[0] !== location.origin) return;
  for (const [key, value] of saved[1]) sessionStorage.setItem(key, value);
}
