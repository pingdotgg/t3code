import { useAtomValue } from "@effect/atom-react";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { shortcutLabelForCommand } from "../keybindings";
import { useShortcutHintsStore } from "../shortcutHintsStore";
import { primaryServerKeybindingsAtom } from "../state/server";

const BADGE_HEIGHT_PX = 16;
const BADGE_GAP_PX = 2;
// Badges tuck slightly under the host's bottom edge so they read as attached to it.
const HOST_OVERLAP_PX = 4;

const anchors = new Map<HTMLElement, KeybindingCommand>();
const listeners = new Set<() => void>();

function notifyAnchors() {
  for (const listener of listeners) listener();
}

function subscribeAnchors(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function ShortcutHintAnchor(props: { command: KeybindingCommand }) {
  const ref = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers the host element with the shared hint layer, which positions every badge together so neighbors do not collide.
  useLayoutEffect(() => {
    const host = ref.current?.parentElement;
    if (!host) return;
    anchors.set(host, props.command);
    notifyAnchors();
    return () => {
      anchors.delete(host);
      notifyAnchors();
    };
  }, [props.command]);
  return <span ref={ref} hidden />;
}

/** Marks its parent element as the host for the command's shortcut badge while hints are on. */
export function ShortcutHint(props: { command: KeybindingCommand }) {
  const visible = useShortcutHintsStore((state) => state.visible);
  return visible ? <ShortcutHintAnchor command={props.command} /> : null;
}

interface PlacedBadge {
  readonly id: number;
  readonly label: string;
  readonly left: number;
  readonly top: number;
}

function estimateBadgeWidth(label: string): number {
  return Math.max(BADGE_HEIGHT_PX, label.length * 7 + 6);
}

function overlaps(
  a: { left: number; top: number; width: number },
  b: { left: number; top: number; width: number },
): boolean {
  return (
    a.left < b.left + b.width + BADGE_GAP_PX &&
    b.left < a.left + a.width + BADGE_GAP_PX &&
    Math.abs(a.top - b.top) < BADGE_HEIGHT_PX + BADGE_GAP_PX
  );
}

function placeBadges(
  entries: ReadonlyArray<{ readonly rect: DOMRect; readonly label: string }>,
): ReadonlyArray<PlacedBadge> {
  const placed: Array<PlacedBadge & { readonly width: number }> = [];
  const sorted = entries.toSorted((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  for (const [id, { rect, label }] of sorted.entries()) {
    const width = estimateBadgeWidth(label);
    const left = Math.max(BADGE_GAP_PX, rect.left + rect.width / 2 - width / 2);
    const fitsBelow = rect.bottom + BADGE_HEIGHT_PX * 2 <= window.innerHeight;
    // Colliding badges stack away from the host instead of sliding sideways, so each stays under its own control.
    const step = (fitsBelow ? 1 : -1) * (BADGE_HEIGHT_PX + BADGE_GAP_PX);
    let top = fitsBelow
      ? rect.bottom - HOST_OVERLAP_PX
      : rect.top + HOST_OVERLAP_PX - BADGE_HEIGHT_PX;
    while (placed.some((other) => overlaps(other, { left, top, width }))) top += step;
    placed.push({ id, label, left, top, width });
  }
  return placed;
}

// A host covered by a dialog, popover or panel loses its badge, so only reachable controls are hinted.
function isUncovered(host: HTMLElement, rect: DOMRect): boolean {
  if (rect.width === 0 || rect.height === 0) return false;
  const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  return top !== null && host.contains(top);
}

function ShortcutHintBadges() {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [badges, setBadges] = useState<ReadonlyArray<PlacedBadge>>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Badge positions come from the hosts' layout, which only the DOM knows, and must follow scrolling and resizing.
  useLayoutEffect(() => {
    const measure = () => {
      const entries = [...anchors].flatMap(([host, command]) => {
        const label = shortcutLabelForCommand(keybindings, command);
        if (label === null) return [];
        const rect = host.getBoundingClientRect();
        return isUncovered(host, rect) ? [{ rect, label }] : [];
      });
      setBadges(placeBadges(entries));
    };
    measure();
    const unsubscribe = subscribeAnchors(measure);
    // Dialogs and popovers portal into body; re-check coverage when they open or close.
    const portals = new MutationObserver(measure);
    portals.observe(document.body, { childList: true });
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      unsubscribe();
      portals.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [keybindings]);

  return createPortal(
    badges.map((badge) => (
      <span
        key={badge.id}
        aria-hidden
        className="pointer-events-none fixed z-[100] flex select-none items-center justify-center rounded-sm bg-popover px-1 font-medium font-sans text-3xs text-popover-foreground shadow-md ring-1 ring-border"
        style={{ left: badge.left, top: badge.top, height: BADGE_HEIGHT_PX }}
      >
        {badge.label}
      </span>
    )),
    document.body,
  );
}

/** Draws every registered shortcut badge in one layer; mount once near the root. */
export function ShortcutHintLayer() {
  const visible = useShortcutHintsStore((state) => state.visible);
  return visible ? <ShortcutHintBadges /> : null;
}
