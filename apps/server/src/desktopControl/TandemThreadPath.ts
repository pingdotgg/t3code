/** The pill's own thread, which takes the user's words while no model can decide on them. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { type Counted, counted, type Words } from "./TandemReading.ts";
import { lateRequest } from "./TandemRules.ts";
import { split, WINDOW_MS } from "./TandemTranscript.ts";
import type { Said } from "./TandemUnread.ts";

/** The helper sends an utterance again for a few seconds, so older ones are done with. */
const KEPT = 50;

/** The pill's thread, as only the pill knows it. */
export interface PillThread {
  /** It has no turn at work and asks the user nothing, so new words are not about its work. */
  readonly isFree: Effect.Effect<boolean>;
  readonly id: Effect.Effect<ThreadId | undefined>;
}

/** What the user said, by its utterances, of which a later version replaces an earlier one. */
interface Spoken {
  readonly ids: ReadonlyArray<string>;
  readonly text: string;
  /** When it was said, if not now. */
  readonly at?: number | undefined;
  /** Some of it was said before the TruSphere account changed, so the next call is not told. */
  readonly otherAccount?: boolean | undefined;
  /** What had been heard of it as the user pressed Stop. */
  readonly cut?: string | undefined;
}

interface Line extends Spoken {
  /** `since` is what the user said to the session after the thread had the pill. */
  readonly by: "user" | "tandem" | "since";
  /** When its first version was said. */
  readonly at: number;
  /** When the first one came that was for the thread, if this is. */
  readonly began: number;
  /** What had been heard of it as the thread gave its next answer. */
  readonly before?: string | undefined;
}

/** It went on after the thread's next answer, and wasn't only written differently. */
const wentOn = ({ before, text }: Line) =>
  before !== undefined && split(text).length > split(before).length;

/** What was said between the user and the thread, and since. */
export interface ThreadLine extends Pick<Line, "text" | "cut" | "before"> {
  /** `heard` is what the question holds itself, but said before the last of these lines. */
  readonly by: Line["by"] | "heard";
  readonly secondsAgo: number;
}

/** How many words of each utterance a question holds itself. */
type Shown = ReadonlyMap<string, number>;

const isShown = ({ by, ids, text }: Line, shown: Shown) =>
  by === "since" && ids.every((id) => (shown.get(id) ?? 0) >= split(text).length);
/** Without what the question holds itself, unless the thread asked something after it. */
const toTell = (lines: ReadonlyArray<Line>, shown: Shown) => {
  const last = lines.findLastIndex(({ by }) => by === "tandem");
  return lines.filter((line, index) => index < last || !isShown(line, shown));
};
const keyOf = ({ ids, text, at }: Line) => `${at}\n${ids.join()}\n${text}`;

/** The lines a question doesn't hold itself. What was said since matters only to the thread's. */
const linesOf = (
  lines: ReadonlyArray<Line>,
  shown: Shown,
  now: number,
): ReadonlyArray<ThreadLine> =>
  lines.every(({ by }) => by === "since")
    ? []
    : toTell(lines, shown).map((line) => ({
        by: isShown(line, shown) ? ("heard" as const) : line.by,
        text: line.text,
        secondsAgo: Math.round((now - line.at) / 1000),
        ...(line.cut === undefined ? {} : { cut: line.cut }),
        ...(wentOn(line) ? { before: line.before } : {}),
      }));

export const make = Effect.gen(function* () {
  /** The newest version it was given of each utterance. */
  const given = yield* Ref.make<ReadonlyMap<string, Counted>>(new Map());
  const retries = yield* Ref.make(false);
  const pill = yield* Ref.make<PillThread>({
    isFree: Effect.succeed(true),
    id: Effect.undefined,
  });
  /** All that was said since the last Stop, in order. Only the oldest ever go, questions first. */
  const log = yield* Ref.make<ReadonlyArray<Line>>([]);
  /** The lines the fallback's last question held, and those that an answer of its chat has read. */
  const held = yield* Ref.make<ReadonlyArray<string>>([]);
  const read = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** The thread wasn't told of the last Stop yet, or was with these utterances. */
  const stop = yield* Ref.make<"untold" | ReadonlyArray<string>>([]);
  const stoppedAt = yield* Ref.make(-Infinity);

  const say = Effect.fnUntraced(function* (by: "user" | "since", spoken: Spoken) {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(log, (all) => {
      const older = all.filter(({ ids }) => ids.some((id) => spoken.ids.includes(id)));
      if (older.some((line) => line.by === by && line.text === spoken.text)) return all;
      const otherAccount = spoken.otherAccount || older.some((line) => line.otherAccount);
      const began = older.find((line) => line.by === by)?.began ?? now;
      const [first] = older;
      const at = first?.at ?? spoken.at ?? now;
      const line = { ...spoken, by, at, began, otherAccount, before: first?.before };
      if (first === undefined) return [...all.slice(-KEPT), line];
      // It keeps its place, or a yes would answer what was asked after it.
      return all.flatMap((one) => (one === first ? [line] : older.includes(one) ? [] : [one]));
    });
  });

  return {
    /** Whether the thread was given any version of this utterance, so the rest is for it too. */
    has: (id: string) => Effect.map(Ref.get(given), (all) => all.has(id)),
    /** Whether that is no older than what it has: the helper can send an old draft again. */
    give: (words: Pick<Words, "id" | "rev" | "call">) =>
      Ref.modify(given, (all) => {
        const [is, newest] = counted(all.get(words.id), words);
        if (is === "older") return [false, all];
        const others = [...all].filter(([one]) => one !== words.id);
        return [true, new Map([...others.slice(-KEPT), [words.id, newest]])];
      }),
    isFree: Effect.flatMap(Ref.get(pill), ({ isFree }) => isFree),
    joined: (thread: PillThread) => Ref.set(pill, thread),
    /** The user's request went to the thread. The helper can send it more than once. */
    asked: (request: Spoken) => say("user", request),
    /**
     * Some thread told the user this, in a turn that `requestedAt` began. It is about a request that
     * is no newer than that, and without one from before Stop.
     */
    answered: Effect.fnUntraced(function* (threadId: ThreadId, text: string, requestedAt?: number) {
      if ((yield* (yield* Ref.get(pill)).id) !== threadId) return;
      const at = yield* Clock.currentTimeMillis;
      // It has asked something new since, which a yes can be for.
      if (requestedAt !== undefined && requestedAt > (yield* Ref.get(stoppedAt))) {
        yield* Ref.set(stop, []);
      }
      yield* Ref.update(log, (all) => {
        const asked = all.filter(({ by }) => by === "user");
        const starts = asked.map(({ began }) => began).filter((one) => one <= (requestedAt ?? at));
        if (starts.length === 0) return all;
        // Later requests can have joined the turn.
        const from = Math.max(...starts);
        const otherAccount = asked.some((line) => line.began >= from && line.otherAccount);
        const line = { ids: [], by: "tandem" as const, text, at, began: at, otherAccount };
        const heard = all.map((one) =>
          one.by === "tandem" || wentOn(one) ? one : { ...one, before: one.text },
        );
        return [...heard.slice(-KEPT), line];
      });
    }),
    /** The user said this to the session, which can be the answer to what the thread asked. */
    said: Effect.fnUntraced(function* (words: Spoken) {
      if ((yield* Ref.get(log)).length > 0) yield* say("since", words);
    }),
    /** For the session's next question: all of it if its chat has not read some, or is new. */
    talk: Effect.fnUntraced(function* (fresh: boolean, shown: Shown) {
      const lines = yield* Ref.get(log);
      const known = fresh ? new Set<string>() : yield* Ref.get(read);
      yield* Ref.set(read, known);
      yield* Ref.set(held, lines.map(keyOf));
      return toTell(lines, shown).every((line) => known.has(keyOf(line)))
        ? []
        : linesOf(lines, shown, yield* Clock.currentTimeMillis);
    }),
    talkRead: Effect.flatMap(Ref.get(held), (keys) => Ref.set(read, new Set(keys))),
    /** For a call, which knows nothing yet. The fallback still has to read what it has not. */
    talkForCall: Effect.fnUntraced(function* (shown: Shown) {
      const lines = (yield* Ref.get(log)).filter(({ otherAccount }) => !otherAccount);
      return linesOf(lines, shown, yield* Clock.currentTimeMillis);
    }),
    /** For the thread. What was said longer ago than what is being said now says so, and comes last. */
    requestText: Effect.fnUntraced(function* (requests: ReadonlyArray<Said>) {
      const now = yield* Clock.currentTimeMillis;
      const isLate = ({ at = now }: Said) => at <= now - WINDOW_MS;
      return [
        ...requests.filter((one) => !isLate(one)).map(({ text }) => text),
        ...requests
          .filter(isLate)
          .map(({ text, at = now }) => lateRequest(text, Math.round((now - at) / 1000))),
      ].join("\n\n");
    }),
    /** Nothing said before it can be approved after it. */
    stopped: Effect.gen(function* () {
      yield* Ref.set(log, []);
      yield* Ref.set(stoppedAt, yield* Clock.currentTimeMillis);
      if ((yield* (yield* Ref.get(pill)).id) !== undefined) yield* Ref.set(stop, "untold");
    }),
    /** Whether the thread learns of the last Stop with these words, in every version of them. */
    stopNote: (ids: ReadonlyArray<string>) =>
      Ref.modify(stop, (told) =>
        told === "untold" ? [true, ids] : [ids.some((id) => told.includes(id)), told],
      ),
    accountChanged: Ref.update(log, (all) => all.map((line) => ({ ...line, otherAccount: true }))),
    /** The pill opened, so the session tries again whatever its model failed on. */
    tryAgain: Ref.set(retries, true),
    /** Whether the pill leaves the thread now. "Yes" or "also add" are for work it still has. */
    leaves: Effect.fnUntraced(function* (recovered: Effect.Effect<boolean>) {
      if (!(yield* Ref.get(retries)) && !(yield* recovered)) return false;
      if (!(yield* (yield* Ref.get(pill)).isFree)) return false;
      yield* Ref.set(retries, false);
      return true;
    }),
  };
});
