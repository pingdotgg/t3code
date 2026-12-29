import { useThreadPopoutStore } from "../threadPopoutStore";

// Screen readers skip a live region that appears already filled, and moving focus cuts off
// whatever they were saying. So the regions exist before the first message lands, and
// messages wait until focus has stayed put for a moment, then are spoken together.
const FOCUS_SETTLE_MS = 250;

// NVDA reads a polite region's leftover text again when focus returns from a
// dialog, so an announcement is cleared once it has had time to be spoken.
// Clearing doesn't cut off speech that already started.
export const CLEAR_SPOKEN_AFTER_MS = 7_000;

interface DocumentRegions {
  regions: readonly [HTMLElement, HTMLElement];
  spokenSources: (string | undefined)[];
  clearTimer: ReturnType<typeof setTimeout> | undefined;
  readonly abort: AbortController;
}

const targets = new Map<Document, DocumentRegions>();
const closedDocuments = new WeakSet<Document>();
let pending: { message: string; source: string | undefined }[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleFlush() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, FOCUS_SETTLE_MS);
}

function clearSpoken(target: DocumentRegions) {
  clearTimeout(target.clearTimer);
  target.spokenSources = [];
  for (const region of target.regions) region.textContent = "";
}

function isLive(doc: Document) {
  return !closedDocuments.has(doc) && !!doc.defaultView && !doc.defaultView.closed && !!doc.body;
}

function resolveDocument() {
  if (typeof document === "undefined") return null;
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  const live = popouts.filter((p) => !p.window.closed && isLive(p.window.document));
  return (
    live.find((p) => p.window.document.hasFocus())?.window.document ??
    live.find((p) => p.key === workingKey)?.window.document ??
    (isLive(document) ? document : null)
  );
}

function removeTarget(doc: Document) {
  const target = targets.get(doc);
  if (!target) return;
  clearTimeout(target.clearTimer);
  target.abort.abort();
  for (const region of target.regions) region.remove();
  targets.delete(doc);
}

function ensureTarget(doc: Document) {
  const existing = targets.get(doc);
  if (existing && existing.regions[0].isConnected && existing.regions[1].isConnected) {
    return { target: existing, created: false };
  }
  removeTarget(doc);
  const abort = new AbortController();
  const target: DocumentRegions = {
    regions: [createRegion(doc), createRegion(doc)],
    spokenSources: [],
    clearTimer: undefined,
    abort,
  };
  const opts = { signal: abort.signal };
  doc.addEventListener("focusin", () => pending.length > 0 && scheduleFlush(), opts);
  const onClose = (event: Event) => {
    if (doc !== document && !("persisted" in event && event.persisted)) closedDocuments.add(doc);
    removeTarget(doc);
    if (pending.length === 0) return;
    const fallback = doc === document ? null : resolveDocument();
    if (!fallback) {
      clearTimeout(flushTimer);
      pending = [];
      return;
    }
    ensureTarget(fallback);
    scheduleFlush();
  };
  doc.defaultView?.addEventListener("pagehide", onClose, opts);
  doc.defaultView?.addEventListener("unload", onClose, opts);
  targets.set(doc, target);
  return { target, created: true };
}

function flush() {
  for (const doc of targets.keys()) if (!isLive(doc)) removeTarget(doc);
  if (pending.length === 0) return;
  const targetDoc = resolveDocument();
  if (!targetDoc) {
    pending = [];
    return;
  }
  const { target, created } = ensureTarget(targetDoc);
  if (created) return scheduleFlush();
  for (const [doc, other] of targets) {
    if (
      doc === targetDoc ||
      pending.some((e) => e.source !== undefined && other.spokenSources.includes(e.source))
    ) {
      clearSpoken(other);
    }
  }
  // Alternating between two regions lets the same message be spoken twice in a row.
  const [active, other] = target.regions;
  target.regions = [other, active];
  active.textContent = pending.map((entry) => entry.message).join(". ");
  target.spokenSources = pending.map((entry) => entry.source);
  pending = [];
  target.clearTimer = setTimeout(() => clearSpoken(target), CLEAR_SPOKEN_AFTER_MS);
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
  for (const [doc, target] of targets) {
    if (!isLive(doc)) removeTarget(doc);
    else if (target.spokenSources.includes(source)) clearSpoken(target);
  }
}
