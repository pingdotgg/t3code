import type { ScopedThreadRef } from "@t3tools/contracts/environment";

/** `onAdvance` runs just before the app leaves the thread for the next one or a new draft. */
type AdvanceOptions = { readonly onAdvance?: (() => void) | undefined };
type SettleAndAdvance = (threadRef: ScopedThreadRef, opts?: AdvanceOptions) => void;

let registeredSettleAndAdvance: SettleAndAdvance | null = null;

export function registerSettleAndAdvance(handler: SettleAndAdvance): () => void {
  registeredSettleAndAdvance = handler;
  return () => {
    if (registeredSettleAndAdvance === handler) registeredSettleAndAdvance = null;
  };
}

/** False means no sidebar is mounted; settle in place. */
export function settleAndAdvance(threadRef: ScopedThreadRef, opts?: AdvanceOptions): boolean {
  if (!registeredSettleAndAdvance) return false;
  registeredSettleAndAdvance(threadRef, opts);
  return true;
}

type SnoozeChoice = { readonly snoozedUntil: string };
type SnoozeAndAdvance = (
  threadRef: ScopedThreadRef,
  choice: SnoozeChoice,
  opts?: AdvanceOptions,
) => void;

let registeredSnoozeAndAdvance: SnoozeAndAdvance | null = null;

export function registerSnoozeAndAdvance(handler: SnoozeAndAdvance): () => void {
  registeredSnoozeAndAdvance = handler;
  return () => {
    if (registeredSnoozeAndAdvance === handler) registeredSnoozeAndAdvance = null;
  };
}

/** False means no sidebar is mounted; snooze in place. */
export function snoozeAndAdvance(
  threadRef: ScopedThreadRef,
  choice: SnoozeChoice,
  opts?: AdvanceOptions,
): boolean {
  if (!registeredSnoozeAndAdvance) return false;
  registeredSnoozeAndAdvance(threadRef, choice, opts);
  return true;
}
