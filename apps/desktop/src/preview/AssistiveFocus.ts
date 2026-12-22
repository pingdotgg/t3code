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
// How long Chromium keeps a page activated after the input that activated it.
const ACTIVATION_MS = 5_000;

let watching = false;
// Background tabs stay mounted and report themselves visible, so the app says which one is shown.
let shown = false;
let timer: ReturnType<typeof setInterval> | undefined;
let wasActivated = false;
// Until then an activation may be one the person's own input left behind.
let staleUntil = 0;
let inputSinceCheck = false;
let inputInFlight = false;
let scriptOnStack = true;

const settled = (): boolean => performance.now() >= LOAD_MS;

const focusedElement = (): boolean => (document.activeElement ?? document.body) !== document.body;

// A page without focus fires no focus events. A screen reader's entry still gives it an
// activation, which a script's focus() does not, and an agent's input arrives as input events.
// Entering a text field also moves the selection, which says so at once.
const reportSelection = (): void => {
  if (document.hasFocus() || !navigator.userActivation.isActive) return;
  const now = performance.now();
  if (now < staleUntil || !settled() || !focusedElement()) return;
  staleUntil = now + ACTIVATION_MS;
  ipcRenderer.send(ASSISTIVE_FOCUS_CHANNEL, "activation");
};
// The field that already has focus, a list or a button moves no selection and fires nothing, so
// nothing but a timer can see the activation begin there.
const check = (): void => {
  const activated = navigator.userActivation.isActive;
  const entered = activated && !wasActivated && !inputSinceCheck;
  wasActivated = activated;
  inputSinceCheck = false;
  if (entered && settled() && focusedElement())
    ipcRenderer.send(ASSISTIVE_FOCUS_CHANNEL, "activation");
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
  staleUntil = performance.now() + ACTIVATION_MS;
  inputSinceCheck = true;
  markInFlight();
};
// The page gaining focus as a whole repeats the focus events of its focused element.
const pageFocused = (event: FocusEvent): void => {
  if (event.target === window) markInFlight();
};
// Input inside a frame activates the page without an event here.
const pageBlurred = (event: FocusEvent): void => {
  if (event.target === window && navigator.userActivation.isActive)
    staleUntil = performance.now() + ACTIVATION_MS;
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
      ipcRenderer.send(ASSISTIVE_FOCUS_CHANNEL, "focus");
  });
};

const WINDOW_LISTENERS = [
  ["pointerdown", markInput],
  ["mousedown", markInput],
  ["click", markInput],
  ["keydown", markInput],
  ["focus", pageFocused],
  ["blur", pageBlurred],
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
  for (const [type, listener] of [
    ["visibilitychange", syncPolling],
    ["selectionchange", reportSelection],
  ] as const) {
    if (watching) document.addEventListener(type, listener);
    else document.removeEventListener(type, listener);
  }
  if (watching && navigator.userActivation.isActive) staleUntil = performance.now() + ACTIVATION_MS;
  if (watching) ipcRenderer.sendToHost(ASSISTIVE_FOCUS_SHOWN_CHANNEL);
  syncPolling();
});
ipcRenderer.on(ASSISTIVE_FOCUS_SHOWN_CHANNEL, (_event, isShown: unknown) => {
  shown = isShown === true;
  syncPolling();
});
// Each new document asks, because only the main process knows whether a screen reader is running.
ipcRenderer.send(ASSISTIVE_FOCUS_WATCH_CHANNEL);
