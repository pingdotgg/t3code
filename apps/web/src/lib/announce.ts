import { useThreadPopoutStore } from "../threadPopoutStore";

// Screen readers skip a live region that appears already filled, and moving focus cuts off
// whatever they were saying. So the regions exist before the first message lands, and
// messages wait until focus has stayed put for a moment, then are spoken together.
const FOCUS_SETTLE_MS = 250;

// NVDA reads a polite region's leftover text again when focus returns from a
// dialog, so an announcement is cleared once it has had time to be spoken.
// Clearing doesn't cut off speech that already started.
export const CLEAR_SPOKEN_AFTER_MS = 7_000;

const states = new WeakMap<Document, ReturnType<typeof createLiveRegionState>>();
const activeDocuments = new Set<Document>();

function resolveDocument(doc?: Document): Document | null {
  if (!doc && typeof document === "undefined") return null;
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  const target =
    doc ??
    popouts.find((p) => !p.window.closed && p.window.document.hasFocus())?.window.document ??
    popouts.find((p) => p.key === workingKey && !p.window.closed)?.window.document ??
    document;
  return target.defaultView && !target.defaultView.closed && target.body ? target : null;
}

function createLiveRegionState(doc: Document) {
  let regions: readonly [HTMLElement, HTMLElement] | null = [createRegion(doc), createRegion(doc)];
  let pending: { message: string; source: string | undefined }[] = [];
  let spokenSources: (string | undefined)[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;

  function scheduleFlush() {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, FOCUS_SETTLE_MS);
  }

  function clearSpoken() {
    clearTimeout(clearTimer);
    spokenSources = [];
    for (const region of regions ?? []) region.textContent = "";
  }

  function flush() {
    if (!doc.defaultView || doc.defaultView.closed) return cleanup();
    if (!regions || pending.length === 0) return;
    clearSpoken();
    // Alternating between two regions lets the same message be spoken twice in a row.
    const [target, other] = regions;
    regions = [other, target];
    target.textContent = pending.map((entry) => entry.message).join(". ");
    spokenSources = pending.map((entry) => entry.source);
    pending = [];
    clearTimer = setTimeout(clearSpoken, CLEAR_SPOKEN_AFTER_MS);
  }

  const abort = new AbortController();
  function cleanup() {
    if (states.get(doc) !== state) return;
    clearTimeout(flushTimer);
    clearTimeout(clearTimer);
    abort.abort();
    for (const region of regions ?? []) region.remove();
    states.delete(doc);
    activeDocuments.delete(doc);
  }

  const state = {
    isConnected: () => regions !== null && regions[0].isConnected && regions[1].isConnected,
    enqueue(message: string, source: string | undefined) {
      if (pending.at(-1)?.message !== message) pending.push({ message, source });
      scheduleFlush();
    },
    drop(source: string, clearIfSpoken: boolean) {
      pending = pending.filter((entry) => entry.source !== source);
      if (pending.length === 0) clearTimeout(flushTimer);
      if (clearIfSpoken && spokenSources.includes(source)) clearSpoken();
    },
    cleanup,
  };

  const opts = { signal: abort.signal };
  doc.addEventListener("focusin", () => pending.length > 0 && scheduleFlush(), opts);
  doc.defaultView?.addEventListener("pagehide", cleanup, opts);
  doc.defaultView?.addEventListener("unload", cleanup, opts);
  states.set(doc, state);
  activeDocuments.add(doc);
  return state;
}

function createRegion(doc: Document) {
  const region = doc.createElement("div");
  region.className = "sr-only";
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  doc.body.append(region);
  return region;
}

function clearSource(source: string, clearIfSpoken: boolean) {
  for (const doc of activeDocuments) {
    const state = states.get(doc);
    if (!state || !doc.defaultView || doc.defaultView.closed) {
      state?.cleanup();
      activeDocuments.delete(doc);
    } else state.drop(source, clearIfSpoken);
  }
}

/**
 * Tells screen reader users what an action did when focus alone doesn't show it. A message
 * replaces one still waiting from the same `source`, so a superseded status isn't read out.
 */
export function announce(message: string, source?: string, doc?: Document) {
  // Stores announce without a mounted owner, so they also run where no DOM exists (unit tests).
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return;
  let state = states.get(targetDoc);
  if (!state?.isConnected()) {
    state?.cleanup();
    state = createLiveRegionState(targetDoc);
  }
  if (source !== undefined) clearSource(source, false);
  state.enqueue(message, source);
}

/** Drops a message from `source`, waiting or already spoken, once it no longer applies. */
export function cancelAnnouncement(source: string) {
  clearSource(source, true);
}
