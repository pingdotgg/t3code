import { focusedThreadPopout, workingThreadPopout } from "../threadPopoutStore";

// Screen readers skip a live region that appears already filled, and moving focus cuts off
// whatever they were saying. So the regions exist before the first message lands, and
// messages wait until focus has stayed put for a moment, then are spoken together.
const FOCUS_SETTLE_MS = 250;

// NVDA reads a polite region's leftover text again when focus returns from a
// dialog, so an announcement is cleared once it has had time to be spoken.
// Clearing doesn't cut off speech that already started.
export const CLEAR_SPOKEN_AFTER_MS = 7_000;

const regionsByDocument = new WeakMap<Document, readonly [HTMLElement, HTMLElement]>();
let spokenRegion: HTMLElement | undefined;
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
  if (spokenRegion) spokenRegion.textContent = "";
  spokenRegion = undefined;
}

/** The document of the window the user is in: a screen reader may skip one in the background. */
function activeDocument() {
  return (focusedThreadPopout() ?? workingThreadPopout())?.window.document ?? document;
}

function ensureRegions(target: Document) {
  if (regionsByDocument.has(target)) return;
  regionsByDocument.set(target, [createRegion(target), createRegion(target)]);
  target.addEventListener("focusin", () => {
    if (pending.length > 0) scheduleFlush();
  });
}

function flush() {
  if (pending.length === 0) return;
  // The user can switch windows, or close the pop-out, while a message waits.
  const activeDoc = activeDocument();
  const regions = regionsByDocument.get(activeDoc);
  if (!regions) {
    ensureRegions(activeDoc);
    scheduleFlush();
    return;
  }
  clearSpoken();
  // Alternating between two regions lets the same message be spoken twice in a row.
  const [target, other] = regions;
  regionsByDocument.set(activeDoc, [other, target]);
  spokenRegion = target;
  target.textContent = pending.map((entry) => entry.message).join(". ");
  spokenSources = pending.map((entry) => entry.source);
  pending = [];
  clearTimer = setTimeout(clearSpoken, CLEAR_SPOKEN_AFTER_MS);
}

function createRegion(target: Document) {
  const region = target.createElement("div");
  region.className = "sr-only";
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  target.body.append(region);
  return region;
}

/**
 * Tells screen reader users what an action did when focus alone doesn't show it. A message
 * replaces one still waiting from the same `source`, so a superseded status isn't read out.
 */
export function announce(message: string, source?: string) {
  // Stores announce without a mounted owner, so they also run where no DOM exists (unit tests).
  if (typeof document === "undefined") return;
  ensureRegions(activeDocument());
  if (source !== undefined) pending = pending.filter((entry) => entry.source !== source);
  if (pending.at(-1)?.message !== message) pending.push({ message, source });
  scheduleFlush();
}

/** Drops a message from `source`, waiting or already spoken, once it no longer applies. */
export function cancelAnnouncement(source: string) {
  pending = pending.filter((entry) => entry.source !== source);
  if (spokenSources.includes(source)) clearSpoken();
}
