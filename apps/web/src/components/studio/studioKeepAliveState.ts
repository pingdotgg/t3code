import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

/**
 * Studio apps run in iframes, and moving an iframe in the DOM reloads it, so each tab's app lives
 * in one window-level layer for the window's life and is positioned over whichever thread panel
 * shows the tab (docs/internals/21_studio.md, "Keep-alive layer"). This module is that layer's
 * state: which tabs have started, and which slot, if any, shows each one.
 */
interface StudioKeepAliveState {
  /** Scopes whose apps have started in this window: shown once, or opened by an agent. */
  readonly started: Readonly<Record<string, true>>;
  /** Agent calls in progress per scope; while any is, an unshown tab's frame keeps drawing. */
  readonly working: Readonly<Record<string, number>>;
  readonly start: (scope: string) => void;
}

export const useStudioKeepAliveStore = create<StudioKeepAliveState>()((set) => ({
  started: {},
  working: {},
  start: (scope) =>
    set((state) =>
      state.started[scope] ? state : { started: { ...state.started, [scope]: true } },
    ),
}));

/** Starts a tab's app in this window, whether or not any panel shows it. */
export const startStudioTab = (scope: string): void =>
  useStudioKeepAliveStore.getState().start(scope);

/** A place in a thread's panel that shows a tab; the layer's frame is laid over its box. */
export interface StudioSlot {
  readonly element: HTMLElement;
  /** The thread whose panel this slot is in. */
  readonly viewer: ScopedThreadRef;
  /** Lays the tab's frame over the slot again. */
  readonly update: () => void;
}

interface ScopeEntry {
  /** Slots claiming the tab, latest last; the latest shows it. */
  slots: StudioSlot[];
  frame: HTMLElement | null;
  listeners: Set<() => void>;
}

const scopes = new Map<string, ScopeEntry>();

const entryOf = (scope: string): ScopeEntry => {
  let entry = scopes.get(scope);
  if (!entry) {
    entry = { slots: [], frame: null, listeners: new Set() };
    scopes.set(scope, entry);
  }
  return entry;
};

const notify = (entry: ScopeEntry) => {
  for (const listener of entry.listeners) listener();
};

/** The slot showing `scope` now, if any. */
export const activeStudioSlot = (scope: string): StudioSlot | null =>
  scopes.get(scope)?.slots.at(-1) ?? null;

/** The layer's element for `scope`, which slots position. */
export const studioKeepAliveFrame = (scope: string): HTMLElement | null =>
  scopes.get(scope)?.frame ?? null;

/** DOM id of a tab's layer element, so a slot in a modal sheet can claim it with aria-owns. */
export const studioKeepAliveElementId = (scope: string): string =>
  `studio-keep-alive-${encodeURIComponent(scope)}`;

/** Claims `scope` for a slot until the returned cleanup runs. */
export function claimStudioSlot(scope: string, slot: StudioSlot): () => void {
  const entry = entryOf(scope);
  entry.slots.push(slot);
  notify(entry);
  slot.update();
  return () => {
    entry.slots = entry.slots.filter((candidate) => candidate !== slot);
    notify(entry);
    entry.slots.at(-1)?.update();
  };
}

/** Registers the layer's element for `scope` until the returned cleanup runs. */
export function registerStudioKeepAliveFrame(scope: string, frame: HTMLElement): () => void {
  const entry = entryOf(scope);
  entry.frame = frame;
  entry.slots.at(-1)?.update();
  return () => {
    if (entry.frame === frame) entry.frame = null;
  };
}

/** Subscribes to the slots claiming `scope`. */
export function subscribeStudioSlot(scope: string, listener: () => void): () => void {
  const entry = entryOf(scope);
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

const addWork = (scope: string, delta: number) =>
  useStudioKeepAliveStore.setState((state) => {
    const count = (state.working[scope] ?? 0) + delta;
    const { [scope]: _, ...rest } = state.working;
    return { working: count > 0 ? { ...rest, [scope]: count } : rest };
  });

let windowWork = 0;

/**
 * Keeps `scope`'s app answering while an agent call needs it, until the returned release runs.
 * Most apps answer their page API only from `requestAnimationFrame`, which Chromium stops for a
 * hidden frame and for a covered or minimized desktop window; so the layer keeps the tab's frame
 * drawing, and desktop keeps the window unthrottled, only while a call is in progress.
 */
export function holdStudioAgentWork(scope: string): () => void {
  // A box left outside the viewport, or barely in it, is throttled too. A slot that shows the tab
  // lays it out again, so moving an unshown frame is never seen.
  const frame = studioKeepAliveFrame(scope);
  if (frame && activeStudioSlot(scope) === null) frame.style.transform = "translate(0px, 0px)";
  addWork(scope, 1);
  // An older desktop shell has no such method.
  if (windowWork++ === 0) void window.desktopBridge?.setStudioAgentWorking?.(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    addWork(scope, -1);
    if (--windowWork === 0) void window.desktopBridge?.setStudioAgentWorking?.(false);
  };
}
