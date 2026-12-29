import { useThreadPopoutStore } from "../threadPopoutStore";

// Screen readers skip a live region that appears already filled, and moving focus cuts off
// whatever they were saying. So the regions exist before the first message lands, and
// messages wait until focus has stayed put for a moment, then are spoken together.
const FOCUS_SETTLE_MS = 250;

// NVDA reads a polite region's leftover text again when focus returns from a
// dialog, so an announcement is cleared once it has had time to be spoken.
// Clearing doesn't cut off speech that already started.
export const CLEAR_SPOKEN_AFTER_MS = 7_000;

const targets = new Map<Document, ReturnType<typeof createTarget>>();
const closedDocs = new WeakSet<Document>();
let pending: { message: string; source: string | undefined }[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;

const isLive = (d: Document) => !closedDocs.has(d) && d.defaultView?.closed === false && !!d.body;

function scheduleFlush() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, FOCUS_SETTLE_MS);
}

function clearPending() {
  clearTimeout(flushTimer);
  pending = [];
}

function resolveDocument() {
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  const live = popouts.filter((p) => !p.window.closed && isLive(p.window.document));
  const popout =
    live.find((p) => p.window.document.hasFocus()) ?? live.find((p) => p.key === workingKey);
  return popout?.window.document ?? (isLive(document) ? document : null);
}

function createTarget(doc: Document) {
  let regions: readonly [HTMLElement, HTMLElement] = [createRegion(doc), createRegion(doc)];
  let spokenSources: (string | undefined)[] = [];
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const opts = { signal: abort.signal };
  function clearSpoken() {
    clearTimeout(clearTimer);
    spokenSources = [];
    for (const region of regions) region.textContent = "";
  }

  function speak() {
    clearSpoken();
    // Alternating between two regions lets the same message be spoken twice in a row.
    const [target, other] = regions;
    regions = [other, target];
    target.textContent = pending.map((entry) => entry.message).join(". ");
    spokenSources = pending.map((entry) => entry.source);
    pending = [];
    clearTimer = setTimeout(clearSpoken, CLEAR_SPOKEN_AFTER_MS);
  }
  function remove(): void {
    if (!targets.delete(doc)) return;
    clearTimeout(clearTimer);
    abort.abort();
    for (const region of regions) region.remove();
  }
  doc.addEventListener("focusin", () => pending.length > 0 && scheduleFlush(), opts);
  if (doc !== document) {
    const onClose = (event: Event) => {
      if (!("persisted" in event && event.persisted)) closedDocs.add(doc);
      remove();
      const fallback = pending.length > 0 ? resolveDocument() : null;
      if (!fallback) return clearPending();
      ensureTarget(fallback);
      scheduleFlush();
    };
    for (const ev of ["pagehide", "unload"]) doc.defaultView?.addEventListener(ev, onClose, opts);
  }
  const hasSource = (s: string | undefined) => s !== undefined && spokenSources.includes(s);
  return { regions, hasSource, clearSpoken, speak, remove };
}

function ensureTarget(doc: Document) {
  const existing = targets.get(doc);
  if (existing?.regions.every((r) => r.isConnected)) return existing;
  existing?.remove();
  const target = createTarget(doc);
  targets.set(doc, target);
  return target;
}

function pruneAndClear(sources: readonly (string | undefined)[]) {
  for (const [doc, target] of targets) {
    if (!isLive(doc)) target.remove();
    else if (sources.some(target.hasSource)) target.clearSpoken();
  }
}

function flush() {
  const doc = pending.length > 0 ? resolveDocument() : null;
  if (!doc) return clearPending();
  const existing = targets.get(doc);
  if (ensureTarget(doc) !== existing || !existing) return scheduleFlush();
  pruneAndClear(pending.map((entry) => entry.source));
  existing.speak();
}

function createRegion(doc: Document) {
  const region = doc.createElement("div");
  region.className = "sr-only";
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  doc.body.append(region);
  return region;
}

/**
 * Tells screen reader users what an action did when focus alone doesn't show it. A message
 * replaces one still waiting from the same `source`, so a superseded status isn't read out.
 */
export function announce(message: string, source?: string) {
  // Stores announce without a mounted owner, so they also run where no DOM exists (unit tests).
  if (typeof document === "undefined") return;
  const targetDoc = resolveDocument();
  if (!targetDoc) return;
  ensureTarget(targetDoc);
  // Pre-mount the main document's regions so a pop-out closing mid-settle never writes into new ones.
  if (targetDoc !== document && isLive(document)) ensureTarget(document);
  if (source !== undefined) pending = pending.filter((entry) => entry.source !== source);
  if (pending.at(-1)?.message !== message) pending.push({ message, source });
  scheduleFlush();
}

/** Drops a message from `source`, waiting or already spoken, once it no longer applies. */
export function cancelAnnouncement(source: string) {
  pending = pending.filter((entry) => entry.source !== source);
  if (pending.length === 0) clearTimeout(flushTimer);
  pruneAndClear([source]);
}
