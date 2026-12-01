// @effect-diagnostics globalDate:off globalTimers:off - A face's one-shot timers run in React, outside an Effect runtime.
import type { KinMessage, KinPresence } from "@t3tools/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";

import { createKinFaceDoze } from "../kinFaceBeats.ts";
import { createKinLabelHold, type KinLabelHoldSnapshot } from "../kinLive.ts";
import {
  KIN_FACE_DONE_MS,
  KIN_FACE_NOTICE_MS,
  KIN_FACE_REST,
  kinEndedTurns,
  kinFaceStep,
  kinLastPersonMessage,
  kinLineSlots,
  kinTurnLanded,
  type KinFaceState,
  type KinFaceTurn,
} from "../kinFaces.ts";

/** How long a finished line waits for its reply to land before it gives up on the hop. */
const LANDING_GRACE_MS = 3_000;

const sameTurn = (a: KinFaceTurn | null, b: KinFaceTurn | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.agentId === b.agentId &&
    a.wakeupId === b.wakeupId &&
    a.startedAt === b.startedAt);

/**
 * The state a face shows: its own, with a short celebration once a turn it watched has landed a
 * reply, and a start when the person writes. `turn` is its working line's turn while there is
 * one; a stop or a failure just rests.
 */
export function useKinShownFace(
  state: KinFaceState,
  turn: KinFaceTurn | null,
  messages: ReadonlyArray<KinMessage>,
): KinFaceState {
  const [memory, setMemory] = useState(KIN_FACE_REST);
  const [hopping, setHopping] = useState(false);
  const step = kinFaceStep(memory, { state, turn, messages });
  if (!sameTurn(step.memory.turn, memory.turn) || step.memory.celebrated !== memory.celebrated) {
    setMemory(step.memory);
    if (step.done) setHopping(true);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the done moment on a timer
  useEffect(() => {
    if (!hopping) return;
    const timer = setTimeout(() => setHopping(false), KIN_FACE_DONE_MS);
    return () => clearTimeout(timer);
  }, [hopping]);
  const person = kinLastPersonMessage(messages);
  const [seen, setSeen] = useState(person);
  const [noticing, setNoticing] = useState(false);
  if (person !== seen) {
    setSeen(person);
    if (person !== null) setNoticing(true);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the noticed moment on a timer
  useEffect(() => {
    if (!noticing) return;
    const timer = setTimeout(() => setNoticing(false), KIN_FACE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [noticing]);
  if (state !== "idle") return state;
  return hopping ? "done" : noticing ? "noticed" : "idle";
}

/**
 * True once a resting face has been quiet for `KIN_FACE_DOZE_AFTER_MS`. While it can move, one
 * timer to that moment; paused, no timer: the quiet is read when it pauses, resumes or changes.
 */
export function useKinFaceDozing(
  resting: boolean,
  quietSince: string | null,
  moving: boolean,
): boolean {
  const [shownAt] = useState(() => Date.now());
  const since = quietSince === null ? shownAt : Date.parse(quietSince);
  const key = `${resting}:${since}`;
  const [dozingAt, setDozingAt] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms the one doze timer only while the face can move
  useEffect(() => {
    const doze = createKinFaceDoze(() => setDozingAt(key));
    doze.update({ resting, moving, quietSince: since });
    return doze.dispose;
  }, [key, resting, moving, since]);
  return resting && dozingAt === key;
}

/** The rows a chat's working lines and done moments sit in; see `kinLineSlots`. */
export function useKinLineSlots(shown: ReadonlyArray<string>): ReadonlyArray<string> {
  const [slots, setSlots] = useState<ReadonlyArray<string>>(shown);
  const next = kinLineSlots(slots, shown);
  const same = next.length === slots.length && next.every((agentId, i) => agentId === slots[i]);
  if (!same) setSlots(next);
  return same ? slots : next;
}

/**
 * Agents whose working line ended and whose reply has landed, each held for the done moment so
 * its face can take the reply in where the line stood. A line waits briefly for its reply; a
 * turn that was stopped, failed or posted nothing never hops.
 */
export function useKinDoneFaces(
  presence: ReadonlyArray<KinPresence>,
  messages: ReadonlyArray<KinMessage>,
): ReadonlyArray<string> {
  const [last, setLast] = useState(presence);
  const [ended, setEnded] = useState<ReadonlyArray<KinFaceTurn>>([]);
  const [done, setDone] = useState<ReadonlyArray<string>>([]);
  let waiting = ended;
  if (last !== presence) {
    setLast(presence);
    const active = new Set<string>(presence.map((one) => one.agentId));
    waiting = [
      ...ended.filter((one) => !active.has(one.agentId)),
      ...kinEndedTurns(last, presence),
    ];
    setEnded(waiting);
  }
  const landed = waiting.filter((one) => kinTurnLanded(messages, one));
  if (landed.length > 0) {
    setEnded(waiting.filter((one) => !landed.includes(one)));
    setDone([
      ...done.filter((agentId) => !landed.some((one) => one.agentId === agentId)),
      ...landed.map((one) => one.agentId),
    ]);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives up on a reply that hasn't landed
  useEffect(() => {
    if (ended.length === 0) return;
    const timer = setTimeout(() => setEnded([]), LANDING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [ended]);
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
