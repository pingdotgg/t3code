import type { KinMessage, KinPresence } from "@t3tools/contracts";

import { kinFailedTurnNotice } from "./kinChatFeed.ts";

// People: initials

/**
 * Two letters for a person's circle: the first and last words' first letters, one for a single
 * word. Never empty: a name with no letter or digit gives its first character, no name gives "?".
 */
export function kinInitials(name: string | null | undefined): string {
  const words = (name ?? "")
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== "");
  const lead = (word: string) => {
    const found = /[\p{L}\p{N}]\p{M}*/u.exec(word);
    return found === null ? null : found[0].toLocaleUpperCase();
  };
  const letters = words.flatMap((word) => {
    const letter = lead(word);
    return letter === null ? [] : [letter];
  });
  const [first] = letters;
  if (first === undefined) return Array.from(words[0] ?? "")[0] ?? "?";
  // Han, Kana and Hangul names read as one block: their first character alone is the convention.
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(first))
    return first;
  const last = letters.length > 1 ? letters[letters.length - 1] : undefined;
  return last === undefined ? first : `${first}${last}`;
}

/**
 * The fills an initials circle takes, white letters on each. All clear 4.5:1 against white, so
 * the letters read the same on a light or a dark page.
 */
export const KIN_INITIALS_TONES = [
  "#1d4ed8",
  "#047857",
  "#b45309",
  "#be123c",
  "#0e7490",
  "#6d28d9",
  "#c2410c",
  "#0f766e",
] as const;

/** A person's fill, from their stable id (an avatar seed), so a rename keeps the colour. */
export function kinInitialsTone(id: string): (typeof KIN_INITIALS_TONES)[number] {
  // FNV-1a over UTF-16 units: the same number on web and phone.
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index++) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return KIN_INITIALS_TONES[hash % KIN_INITIALS_TONES.length]!;
}

// Agents: a face for what the turn is doing

/**
 * What an agent's face shows. `done` is the short happy moment after a turn ends; `waiting` is a
 * turn that is held (paused, out of budget, no output).
 */
export type KinFaceState =
  | "idle"
  | "thinking"
  | "reading"
  | "writing"
  | "waiting"
  | "failed"
  | "done";

/** How long the happy moment lasts once a turn ends. */
export const KIN_FACE_DONE_MS = 1400;
/** A direct chat with nothing new for this long: the face dozes, and its beats grow rare. */
export const KIN_FACE_DOZE_AFTER_MS = 3 * 60_000;

const BUSY: ReadonlySet<KinFaceState> = new Set(["thinking", "reading", "writing"]);
const kinFaceBusy = (state: KinFaceState) => BUSY.has(state);

// The presence label comes from the host's fixed table ("Checking my notes", "Making a doc").
const READS = /^(?:checking|reading|looking|searching|catching up|reviewing)\b/iu;
const REFUSED = /^couldn['’]t\b/iu;

/**
 * The face for one agent's presence line, the one the chat already shows. `failed` is whether the
 * chat's newest message is the host's notice that a turn ended without its reply.
 */
export function kinAgentFaceState(
  presence: Pick<KinPresence, "state" | "label"> | undefined,
  failed: boolean,
): KinFaceState {
  const label = presence?.label?.trim() ?? "";
  if (REFUSED.test(label)) return "failed";
  switch (presence?.state) {
    case undefined:
    case "seen":
      return failed ? "failed" : "idle";
    case "starting":
    case "thinking":
      return "thinking";
    case "writing":
      return "writing";
    case "working":
      if (READS.test(label)) return "reading";
      return label === "" || /^working\b/iu.test(label) ? "thinking" : "writing";
    case "paused":
    case "deferred":
    case "stalled":
      return "waiting";
  }
}

/** Whether a chat's newest message says its last turn failed. Progress updates don't count. */
export function kinLastTurnFailed(
  messages: ReadonlyArray<Pick<KinMessage, "messageId" | "status" | "progress">>,
): boolean {
  const last = messages.findLast(
    (message) => message.status === "posted" && message.progress !== true,
  );
  return last !== undefined && kinFailedTurnNotice(last);
}

/** The state a face moves to: a turn that just ended without failing shows `done` first. */
export const kinFaceAfter = (previous: KinFaceState, next: KinFaceState): KinFaceState =>
  next === "idle" && (kinFaceBusy(previous) || previous === "done") ? "done" : next;

/**
 * Agents whose working line just went away after real work, for the done moment where it stood.
 * A turn someone stopped, or one only held, ends without it.
 */
export function kinEndedTurns(
  previous: ReadonlyArray<Pick<KinPresence, "agentId" | "wakeupId" | "state" | "label">>,
  next: ReadonlyArray<Pick<KinPresence, "agentId" | "state">>,
  stopped: (wakeupId: string) => boolean,
): ReadonlyArray<string> {
  const still = new Set(next.filter((one) => one.state !== "seen").map((one) => one.agentId));
  return previous
    .filter(
      (one) =>
        !still.has(one.agentId) &&
        kinFaceBusy(kinAgentFaceState(one, false)) &&
        (one.wakeupId === null || !stopped(one.wakeupId)),
    )
    .map((one) => one.agentId);
}

// The idle rhythm: single beats with stillness between, never a loop

export type KinFaceBeat = "blink" | "tilt" | "breath";

const AWAKE: ReadonlyArray<readonly [KinFaceBeat, number]> = [
  ["blink", 4200],
  ["blink", 3600],
  ["tilt", 5200],
  ["blink", 4800],
  ["breath", 3900],
  ["blink", 5600],
  ["blink", 3300],
  ["breath", 6100],
];
const DOZING: ReadonlyArray<readonly [KinFaceBeat, number]> = [
  ["breath", 14_000],
  ["breath", 17_000],
  ["breath", 21_000],
];

/**
 * The `index`th beat of a resting face and how long to wait before it. Awake, a beat every few
 * seconds; after `KIN_FACE_DOZE_AFTER_MS` of quiet, eyes shut and a slow breath now and then.
 */
export function kinFaceBeat(
  index: number,
  quietMs: number,
): { readonly beat: KinFaceBeat; readonly waitMs: number } {
  const beats = kinFaceDozing(quietMs) ? DOZING : AWAKE;
  const [beat, waitMs] = beats[Math.abs(Math.trunc(index)) % beats.length]!;
  return { beat, waitMs };
}

const kinFaceDozing = (quietMs: number) => quietMs >= KIN_FACE_DOZE_AFTER_MS;

// Which faces live

/** At most this many faces move on one screen. */
const KIN_LIVE_FACES_MAX = 2;

/**
 * Which faces on an open chat move. A direct chat with an agent: its header always, then working
 * lines. A group: only working lines (and their done moment). Every other face is still.
 */
export function kinLiveFaces(input: {
  /** The chat is a direct chat with an agent. */
  readonly direct: boolean;
  /** Agents with a working line or a done moment on screen, in the order they show. */
  readonly lines: ReadonlyArray<string>;
}): { readonly header: boolean; readonly lines: ReadonlySet<string> } {
  const header = input.direct;
  const room = KIN_LIVE_FACES_MAX - (header ? 1 : 0);
  return { header, lines: new Set(input.lines.slice(0, Math.max(0, room))) };
}
