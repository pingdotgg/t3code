/** The pill's own thread, which takes the user's words while no model can decide on them. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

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

interface Line {
  /** `since` is what the user said to the session after that. */
  readonly by: "user" | "tandem" | "since";
  readonly text: string;
  readonly at: number;
  /** From before the TruSphere account changed, so the next call is not told. */
  readonly otherAccount?: boolean | undefined;
}

/** What was said between the user and the thread, and since. */
export interface ThreadLine extends Pick<Line, "by" | "text"> {
  readonly secondsAgo: number;
}

interface Talk {
  readonly lines: ReadonlyArray<Line>;
  /** By utterance, as a later version replaces an earlier one. */
  readonly since: ReadonlyArray<Line & { readonly id: string }>;
  /** How many lines there ever were, how many the last question held, and an answer has read. */
  readonly count: number;
  readonly shown: number;
  readonly read: number;
}

const linesOf = ({ lines, since }: Talk, now: number, open: ReadonlySet<string>) =>
  [...lines, ...since.filter(({ id }) => !open.has(id))]
    .toSorted((a, b) => a.at - b.at)
    .map(({ by, text, at }) => ({ by, text, secondsAgo: Math.round((now - at) / 1000) }));

const add = (talk: Talk, line: Line): Talk => ({
  ...talk,
  lines: [...talk.lines.slice(-KEPT), line],
  count: talk.count + 1,
});

/** What was said of an utterance since Stop, as the helper doesn't end one there. */
const after = (cut: { readonly id: string; readonly words: number }, id: string, text: string) =>
  cut.id === id ? split(text).slice(cut.words).join(" ") : text;

export const make = Effect.gen(function* () {
  const given = yield* Ref.make<ReadonlyArray<string>>([]);
  const retries = yield* Ref.make(false);
  const pill = yield* Ref.make<PillThread>({
    isFree: Effect.succeed(true),
    id: Effect.undefined,
  });
  const requests = yield* Ref.make<ReadonlyArray<string>>([]);
  const talk = yield* Ref.make<Talk>({ lines: [], since: [], count: 0, shown: 0, read: 0 });
  /** The utterance heard last, by its number of words, and the one that Stop came in the middle of. */
  const speaking = yield* Ref.make({ id: "", words: 0 });
  const cut = yield* Ref.make({ id: "", words: 0 });

  return {
    /** Whether the thread was given any version of this utterance, so the rest is for it too. */
    has: (id: string) => Effect.map(Ref.get(given), (ids) => ids.includes(id)),
    give: (id: string) => Ref.update(given, (ids) => [...ids.slice(-KEPT), id]),
    isFree: Effect.flatMap(Ref.get(pill), ({ isFree }) => isFree),
    joined: (thread: PillThread) => Ref.set(pill, thread),
    /** The user's whole request went to the thread, which the helper can send more than once. */
    asked: Effect.fnUntraced(function* (request: {
      readonly id: string;
      readonly text: string;
      readonly otherAccount?: boolean | undefined;
    }) {
      const { id, text, otherAccount } = request;
      const key = `${id}\n${text}`;
      const again = yield* Ref.modify(requests, (all) =>
        all.includes(key) ? [true, all] : [false, [...all.slice(-KEPT), key]],
      );
      if (again) return;
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(talk, (now) => add(now, { by: "user", text, at, otherAccount }));
    }),
    /** Some thread told the user this. Without a request it was from before Stop. */
    answered: Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
      if ((yield* (yield* Ref.get(pill)).id) !== threadId) return;
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(talk, (now) =>
        now.lines.length === 0
          ? now
          : add(now, { by: "tandem", text, at, otherAccount: now.lines.at(-1)?.otherAccount }),
      );
    }),
    /** The user said this to the session, which can be the answer to what the thread asked. */
    said: Effect.fnUntraced(function* (id: string, text: string) {
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(talk, (now) =>
        now.lines.length === 0
          ? now
          : {
              ...now,
              since: [
                ...now.since.filter((one) => one.id !== id).slice(-KEPT),
                { id, by: "since" as const, text, at },
              ],
            },
      );
    }),
    /**
     * For the session's next question: all of it if some is new, or if the model's chat is. Words of
     * the utterances in `open` are in that question themselves.
     */
    talk: Effect.fnUntraced(function* (fresh: boolean, open: ReadonlySet<string>) {
      const at = yield* Clock.currentTimeMillis;
      const now = yield* Ref.updateAndGet(talk, (now) => ({ ...now, shown: now.count }));
      return now.lines.length > 0 && (fresh || now.read < now.count) ? linesOf(now, at, open) : [];
    }),
    talkRead: Ref.update(talk, (now) => ({ ...now, read: now.shown })),
    /**
     * For a call, which knows nothing yet. The fallback still has to read what it has not. `others`
     * are the utterances from under another account.
     */
    talkForCall: Effect.fnUntraced(function* (
      open: ReadonlySet<string>,
      others: ReadonlySet<string>,
    ) {
      const now = yield* Ref.get(talk);
      const lines = now.lines.filter(({ otherAccount }) => !otherAccount);
      const since = now.since.filter(({ id, otherAccount }) => !otherAccount && !others.has(id));
      const at = yield* Clock.currentTimeMillis;
      return lines.length === 0 ? [] : linesOf({ ...now, lines, since }, at, open);
    }),
    /**
     * Another version of an utterance, of which it gives what was said since Stop: `late`, that is
     * nothing. The helper doesn't end an utterance at Stop.
     */
    heard: Effect.fnUntraced(function* (id: string, text: string, late: boolean) {
      const now = { id, words: split(text).length };
      yield* Ref.set(speaking, now);
      if (late) yield* Ref.set(cut, now);
      return after(yield* Ref.get(cut), id, text);
    }),
    sinceStop: (id: string, text: string) =>
      Effect.map(Ref.get(cut), (before) => after(before, id, text)),
    /** For the thread. What was said longer ago than what is being said now says so, and comes last. */
    requestText: Effect.fnUntraced(function* (requests: ReadonlyArray<Said>) {
      const before = yield* Ref.get(cut);
      const now = yield* Clock.currentTimeMillis;
      const recent: Array<string> = [];
      const late: Array<string> = [];
      for (const { id, text, at = now } of requests) {
        const rest = after(before, id, text);
        if (rest === "") continue;
        if (at > now - WINDOW_MS) recent.push(rest);
        else late.push(lateRequest(rest, Math.round((now - at) / 1000)));
      }
      return [...recent, ...late].join("\n\n");
    }),
    /** Nothing said before it can be approved after it. */
    stopped: Effect.gen(function* () {
      yield* Ref.set(cut, yield* Ref.get(speaking));
      yield* Ref.update(talk, (now) => ({ ...now, lines: [], since: [] }));
    }),
    accountChanged: Ref.update(talk, (now) => ({
      ...now,
      lines: now.lines.map((line) => ({ ...line, otherAccount: true })),
      since: now.since.map((line) => ({ ...line, otherAccount: true })),
    })),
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
