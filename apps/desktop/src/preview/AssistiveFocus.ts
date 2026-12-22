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
let lastFocused: Element | null = null;
// The element that had focus when the keyboard left the page, while its focus is taken away.
let parked: HTMLElement | null = null;
let inputSinceCheck = false;
let inputInFlight = false;
let scriptOnStack = true;

const settled = (): boolean => performance.now() >= LOAD_MS;

// A page without focus fires no focus events, so nothing but a timer can see a screen reader
// enter it. The entry gives the page an activation, which a script's focus() does not, and an
// agent's input arrives as input events. While an earlier activation lasts, only the focus having
// moved shows the entry, which a script can do as well: the main process weighs that one.
const check = (): void => {
  const activated = navigator.userActivation.isActive;
  const focused = document.activeElement;
  const signal =
    !activated || inputSinceCheck
      ? null
      : !wasActivated
        ? "activation"
        : focused !== lastFocused && !document.hasFocus()
          ? "moved"
          : null;
  wasActivated = activated;
  lastFocused = focused;
  inputSinceCheck = false;
  if (signal === null || !settled()) return;
  if (focused === null || focused === document.body) return;
  ipcRenderer.send(ASSISTIVE_FOCUS_CHANNEL, signal);
};

const syncPolling = (): void => {
  const poll = watching && shown && document.visibilityState === "visible";
  if (poll === (timer !== undefined)) return;
  clearInterval(timer);
  timer = undefined;
  if (!poll) return;
  wasActivated = navigator.userActivation.isActive;
  lastFocused = document.activeElement;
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
  if (event.target !== window) return;
  markInFlight();
  const element = parked;
  parked = null;
  // After this event, so the page gets the element's focus event once.
  setTimeout(() => {
    if (element?.isConnected && (document.activeElement ?? document.body) === document.body)
      element.focus({ preventScroll: true });
  });
};
// Focusing the element that already has focus changes nothing a page can see. So while the
// keyboard is away the element gives its focus up, which a page without focus gets no event for,
// and has it back when the keyboard returns by any way other than a screen reader's entry.
const pageBlurred = (event: FocusEvent): void => {
  if (event.target !== window) return;
  const element = document.activeElement;
  if (!(element instanceof HTMLElement) || element === document.body) return;
  element.blur();
  if (document.activeElement === element) return;
  parked = element;
  lastFocused = document.activeElement;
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
