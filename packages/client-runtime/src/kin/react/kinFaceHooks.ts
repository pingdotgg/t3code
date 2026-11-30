// @effect-diagnostics globalDate:off globalTimers:off - A face's one-shot timers run in React, outside an Effect runtime.
import type { KinPresence } from "@t3tools/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";

import { createKinLabelHold, type KinLabelHoldSnapshot } from "../kinLive.ts";
import {
  KIN_FACE_DONE_MS,
  KIN_FACE_DOZE_AFTER_MS,
  kinEndedTurns,
  kinFaceAfter,
  type KinFaceState,
} from "../kinFaces.ts";

/** The state a face shows: its own, with a short happy moment when a turn ends well. */
export function useKinShownFace(state: KinFaceState): KinFaceState {
  const [last, setLast] = useState(state);
  const [shown, setShown] = useState(state);
  if (last !== state) {
    setLast(state);
    setShown(kinFaceAfter(shown, state));
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the done moment on a timer
  useEffect(() => {
    if (shown !== "done") return;
    const timer = setTimeout(
      () => setShown((now) => (now === "done" ? "idle" : now)),
      KIN_FACE_DONE_MS,
    );
    return () => clearTimeout(timer);
  }, [shown]);
  return shown;
}

/** True once a resting face has been quiet for `KIN_FACE_DOZE_AFTER_MS`: one timer, no polling. */
export function useKinFaceDozing(resting: boolean, quietSince: string | null): boolean {
  const key = `${resting}:${quietSince}`;
  const [dozingAt, setDozingAt] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one timer to the moment the quiet turns into dozing
  useEffect(() => {
    if (!resting) return;
    const since = quietSince === null ? Date.now() : Date.parse(quietSince);
    const timer = setTimeout(
      () => setDozingAt(key),
      Math.max(0, since + KIN_FACE_DOZE_AFTER_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [key, resting, quietSince]);
  return resting && dozingAt === key;
}

/**
 * Agents whose working line just went away after real work, each held for the done moment so
 * its face can take the reply in where the line stood.
 */
export function useKinDoneFaces(
  presence: ReadonlyArray<KinPresence>,
  stopped: (wakeupId: string) => boolean,
): ReadonlyArray<string> {
  const [last, setLast] = useState(presence);
  const [done, setDone] = useState<ReadonlyArray<string>>([]);
  if (last !== presence) {
    setLast(presence);
    const ended = kinEndedTurns(last, presence, stopped);
    if (ended.length > 0) setDone([...done.filter((id) => !ended.includes(id)), ...ended]);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the done moment on a timer
  useEffect(() => {
    if (done.length === 0) return;
    const timer = setTimeout(() => setDone([]), KIN_FACE_DONE_MS);
    return () => clearTimeout(timer);
  }, [done]);
  return done;
}

/**
 * A chat's label hold: brief tool labels stay readable before "Thinking" replaces them. One per
 * chat, so its header face and its working lines read the same words.
 */
export function useKinLabelHold(presence: ReadonlyArray<KinPresence>): KinLabelHoldSnapshot {
  const [hold] = useState(createKinLabelHold);
  const held = useSyncExternalStore(hold.subscribe, hold.snapshot, hold.snapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms or cancels a single expiry timer per working line so brief tool labels stay readable
  useEffect(() => {
    hold.sync(presence);
  }, [hold, presence]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels any pending label-hold timers on unmount
  useEffect(() => () => hold.dispose(), [hold]);
  return held;
}
