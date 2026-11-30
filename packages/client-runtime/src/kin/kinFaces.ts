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
 * The letters' size in a circle of `size`: two letters take 40% of it, one glyph (a single
 * initial, a Han or Hangul character) half, so it doesn't sit cramped in the middle.
 */
export function kinInitialsFontSize(initials: string, size: number): number {
  const single = /^\P{M}\p{M}*$/u.test(initials);
  return single ? Math.max(8, Math.round(size * 0.5)) : Math.max(7, Math.round(size * 0.4));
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
  "#a21caf",
  "#475569",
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

// The line's words come from the host's fixed table ("Checking my notes", "Making a doc").
const READS = /^(?:checking|reading|looking|searching|catching up|reviewing)\b/iu;
const GENERIC = /^(?:thinking|working|starting)\b/iu;
const REFUSED = /^couldn['’]t\b/iu;

/** A working line as the person sees it: its turn's state and the words the line shows. */
export interface KinShownLine {
  readonly presence: Pick<KinPresence, "state">;
  readonly line: { readonly text: string };
}

/**
 * The face for one agent's working line. A busy face follows only the words the line shows, so
 * churn under a held label changes nothing; empty or generic words read as thinking. `failed` is
 * whether the chat's newest message is the host's notice that a turn ended without its reply.
 */
export function kinAgentFaceState(shown: KinShownLine | undefined, failed: boolean): KinFaceState {
  if (shown === undefined || shown.presence.state === "seen") return failed ? "failed" : "idle";
  const text = shown.line.text.trim();
  if (REFUSED.test(text)) return "failed";
  switch (shown.presence.state) {
    case "paused":
    case "deferred":
    case "stalled":
      return "waiting";
  }
  if (text === "" || GENERIC.test(text)) return "thinking";
  return READS.test(text) ? "reading" : "writing";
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

/** One agent turn, as its working line started it. */
export interface KinFaceTurn {
  readonly agentId: string;
  readonly wakeupId: string | null;
  readonly startedAt: string;
}

/** The turn a working line shows. */
export const kinFaceTurn = (row: {
  readonly presence: Pick<KinPresence, "agentId" | "wakeupId" | "startedAt">;
}): KinFaceTurn => ({
  agentId: row.presence.agentId,
  wakeupId: row.presence.wakeupId,
  startedAt: row.presence.startedAt,
});

type TurnMessage = Pick<KinMessage, "messageId" | "status" | "author" | "createdAt"> & {
  readonly progress?: KinMessage["progress"];
};

/**
 * A turn landed when its agent posted something since it began, not a progress update, and the
 * host neither stopped it nor gave up on it. Only that earns the happy moment.
 */
export function kinTurnLanded(messages: ReadonlyArray<TurnMessage>, turn: KinFaceTurn): boolean {
  const about = (message: TurnMessage) =>
    turn.wakeupId !== null && message.messageId.endsWith(`:${turn.wakeupId}`);
  let replied = false;
  for (const message of messages) {
    if (message.status !== "posted") continue;
    if (
      about(message) &&
      (message.messageId.startsWith("kin-stopped:") || kinFailedTurnNotice(message))
    )
      return false;
    if (
      message.author._tag === "agent" &&
      message.author.agentId === turn.agentId &&
      message.progress !== true &&
      message.createdAt >= turn.startedAt
    )
      replied = true;
  }
  return replied;
}

/** What a face remembers between renders: the last turn it saw, and the one it last hopped for. */
export interface KinFaceMemory {
  readonly turn: KinFaceTurn | null;
  readonly celebrated: string | null;
}
export const KIN_FACE_REST: KinFaceMemory = { turn: null, celebrated: null };

const turnKey = (turn: KinFaceTurn) => `${turn.wakeupId}:${turn.startedAt}`;

/**
 * One render of a face: `turn` is its working line's turn while there is one. It hops once, when
 * a turn it watched has ended at rest and has landed, whichever of the two came last.
 */
export function kinFaceStep(
  memory: KinFaceMemory,
  input: {
    readonly state: KinFaceState;
    readonly turn: KinFaceTurn | null;
    readonly messages: ReadonlyArray<TurnMessage>;
  },
): { readonly memory: KinFaceMemory; readonly done: boolean } {
  const turn = input.turn ?? memory.turn;
  const done =
    input.turn === null &&
    input.state === "idle" &&
    turn !== null &&
    memory.celebrated !== turnKey(turn) &&
    kinTurnLanded(input.messages, turn);
  return {
    memory: { turn, celebrated: done && turn !== null ? turnKey(turn) : memory.celebrated },
    done,
  };
}

/** The turns whose working line just went away; each hops only if it lands. */
export function kinEndedTurns(
  previous: ReadonlyArray<Pick<KinPresence, "agentId" | "wakeupId" | "state" | "startedAt">>,
  next: ReadonlyArray<Pick<KinPresence, "agentId" | "state">>,
): ReadonlyArray<KinFaceTurn> {
  const still = new Set(next.filter((one) => one.state !== "seen").map((one) => one.agentId));
  return previous
    .filter((one) => one.state !== "seen" && !still.has(one.agentId))
    .map((one) => ({ agentId: one.agentId, wakeupId: one.wakeupId, startedAt: one.startedAt }));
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

/** Where a face plays: each client weighs its beats by what a frame of motion costs there. */
export type KinFaceClient = "web" | "phone";

/**
 * On the phone every animated frame is a full layout commit, so its costly beats (tilt, breath)
 * come one in this many awake beats, alternating; the rest are blinks, a cheap cross-fade.
 */
const PHONE_COSTLY_EVERY = 8;

/**
 * The `index`th beat of a resting face and how long to wait before it. Awake, a beat every few
 * seconds; after `KIN_FACE_DOZE_AFTER_MS` of quiet, eyes shut and a slow breath now and then.
 */
export function kinFaceBeat(
  index: number,
  quietMs: number,
  client: KinFaceClient,
): { readonly beat: KinFaceBeat; readonly waitMs: number } {
  const at = Math.abs(Math.trunc(index));
  const dozing = kinFaceDozing(quietMs);
  const beats = dozing ? DOZING : AWAKE;
  const [beat, waitMs] = beats[at % beats.length]!;
  if (client === "web" || dozing) return { beat, waitMs };
  if (at % PHONE_COSTLY_EVERY !== PHONE_COSTLY_EVERY - 1) return { beat: "blink", waitMs };
  return { beat: Math.trunc(at / PHONE_COSTLY_EVERY) % 2 === 0 ? "tilt" : "breath", waitMs };
}

const kinFaceDozing = (quietMs: number) => quietMs >= KIN_FACE_DOZE_AFTER_MS;

// Which faces live

/**
 * The rows a chat's working lines and done moments sit in. A face keeps its row for as long as it
 * shows, so a finished face hops where its line stood; a newcomer takes the next row.
 */
export function kinLineSlots(
  previous: ReadonlyArray<string>,
  shown: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const kept = previous.filter((agentId) => shown.includes(agentId));
  return [...kept, ...shown.filter((agentId) => !kept.includes(agentId))];
}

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
