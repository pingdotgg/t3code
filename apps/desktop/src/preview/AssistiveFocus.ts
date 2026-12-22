// oxlint-disable effecttsgo/global-timers -- This isolated Electron preload does not run inside an Effect runtime.
/**
 * A screen reader enters a field by focusing it through the accessibility tree. That moves the
 * page's DOM focus and activates the page, but a guest cannot take the keyboard from the app by
 * itself, so typing would stay in the app. This tells the main process, which hands it over.
 */
import { ipcRenderer } from "electron";

import {
  ASSISTIVE_FOCUS_CHANNEL,
  ASSISTIVE_FOCUS_SHOWN_CHANNEL,
  ASSISTIVE_FOCUS_WATCH_CHANNEL,
} from "./GuestProtocol.ts";

const POLL_MS = 100;
// Screen readers focus each new document themselves, which activates it as its scripts autofocus.
const LOAD_MS = 1_000;

let watching = false;
// Background tabs stay mounted and report themselves visible, so the app says which one is shown.
let shown = false;
let timer: ReturnType<typeof setInterval> | undefined;
let wasActivated = false;
let inputSinceCheck = false;
let inputInFlight = false;
let scriptOnStack = true;

const settled = (): boolean => performance.now() >= LOAD_MS;

// A page without focus fires no focus events, and focusing the focused element again fires none
// anywhere, so only a new activation shows those. A script's focus() gives none, and an agent's
// input arrives as input events. Nothing but a timer can see an activation begin.
const check = (): void => {
  const activated = navigator.userActivation.isActive;
  const entered = activated && !wasActivated && !inputSinceCheck;
  wasActivated = activated;
  inputSinceCheck = false;
  if (!entered || !settled()) return;
  const focused = document.activeElement;
  if (focused === null || focused === document.body) return;
  ipcRenderer.send(ASSISTIVE_FOCUS_CHANNEL, false);
};

const syncPolling = (): void => {
  const poll = watching && shown && document.visibilityState === "visible";
  if (poll === (timer !== undefined)) return;
  clearInterval(timer);
  timer = undefined;
  if (!poll) return;
  wasActivated = navigator.userActivation.isActive;
  inputSinceCheck = false;
  timer = setInterval(check, POLL_MS);
};

const markInFlight = (): void => {
  inputInFlight = true;
  setTimeout(() => (inputInFlight = false));
};
const markInput = (event: Event): void => {
  if (!event.isTrusted) return;
  inputSinceCheck = true;
  markInFlight();
};
// The page gaining focus as a whole repeats the focus events of its focused element.
const pageFocused = (event: FocusEvent): void => {
  if (event.target === window) markInFlight();
};
// Microtasks run between two listeners only when no page script is on the stack.
const markScript = (): void => {
  scriptOnStack = true;
  queueMicrotask(() => (scriptOnStack = false));
};
// A page with focus, real or emulated for an agent's session, does fire focus events. Focus that
// came from neither a script nor an input event came from a screen reader, even while an earlier
// activation lasts. The screen reader's own activation follows its focus event in the same task.
const reportFocus = (): void => {
  if (scriptOnStack || inputInFlight) return;
  setTimeout(() => {
    if (navigator.userActivation.isActive && settled())
      ipcRenderer.send(ASSISTIVE_FOCUS_CHANNEL, true);
  });
};

const WINDOW_LISTENERS = [
  ["pointerdown", markInput],
  ["mousedown", markInput],
  ["click", markInput],
  ["keydown", markInput],
  ["focus", pageFocused],
  ["focusin", markScript],
  ["focusin", reportFocus],
] as const;

ipcRenderer.on(ASSISTIVE_FOCUS_WATCH_CHANNEL, (_event, enabled: unknown) => {
  if (watching === (enabled === true)) return;
  watching = enabled === true;
  for (const [type, listener] of WINDOW_LISTENERS) {
    if (watching) window.addEventListener(type, listener as EventListener, true);
    else window.removeEventListener(type, listener as EventListener, true);
  }
  if (watching) document.addEventListener("visibilitychange", syncPolling);
  else document.removeEventListener("visibilitychange", syncPolling);
  if (watching) ipcRenderer.sendToHost(ASSISTIVE_FOCUS_SHOWN_CHANNEL);
  syncPolling();
});
ipcRenderer.on(ASSISTIVE_FOCUS_SHOWN_CHANNEL, (_event, isShown: unknown) => {
  shown = isShown === true;
  syncPolling();
});
// Each new document asks, because only the main process knows whether a screen reader is running.
ipcRenderer.send(ASSISTIVE_FOCUS_WATCH_CHANNEL);
