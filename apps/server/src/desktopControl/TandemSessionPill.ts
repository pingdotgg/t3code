/** Joins the pill to the live session: its words go in, and replies and bubble status come out. */
import type { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import type { TandemBoard, TandemListeningState } from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import type { PillEvent } from "./DesktopControl.ts";
import { SPOKEN_REPLY_MAX_LENGTH } from "./PillRules.ts";
import * as TandemBoardLogic from "./TandemBoard.ts";
import type { CallLine, MicrophoneLine } from "./TandemCallSource.ts";
import * as TandemSession from "./TandemSession.ts";
import type { PillThread } from "./TandemThreadPath.ts";

/** What only the server knows about the pill; what is left out stays as it is. */
export interface PillMood {
  readonly sleeping?: boolean;
  readonly asking?: boolean;
}

interface Pill {
  /** What the pill's status says; repeats are dropped. */
  readonly show: (working: boolean, text: string) => Effect.Effect<void>;
  /** `subjectChanged` clears what was said about the subject before. */
  readonly reply: (text: string, subjectChanged: boolean) => Effect.Effect<void>;
  /** Undefined when the pill can't be seen, which keeps the microphone off. */
  readonly listen: (
    on: boolean,
  ) => Effect.Effect<boolean | undefined, DesktopControlUnavailableError>;
  readonly mood: (mood: PillMood) => Effect.Effect<void, DesktopControlUnavailableError>;
  /** One line about the screen. */
  readonly screen: Effect.Effect<string | undefined>;
  /** The pill opened, so a request about the screen is coming. */
  readonly watch: Effect.Effect<void>;
  /** The words reached whoever acts on them, so batches chosen from now on are up to date. */
  readonly reached: (
    event: Extract<PillEvent, { readonly generation: number }>,
  ) => Effect.Effect<void>;
  /** Today's path: the words go to the pill's thread. */
  readonly toThread: (text: string, already?: string) => Effect.Effect<void>;
  readonly thread?: PillThread;
  /** The helper reads these lines at once, even during a batch; absent where there is no pill. */
  readonly call?:
    | {
        readonly send: (line: CallLine | MicrophoneLine) => Effect.Effect<void>;
        /** The helper ended, and its connection with it. */
        readonly gone: Stream.Stream<void>;
      }
    | undefined;
}

const wordsOf = (event: Extract<PillEvent, { readonly id: string }>) => ({
  id: event.id,
  text: event.text,
  typed: false,
  rev: event.kind === "utterance" ? event.rev : undefined,
  call: event.call,
  ...(event.quietMs === undefined ? {} : { quietMs: event.quietMs }),
});

/** The pill shows the newest of several things. */
const newest = (board: TandemBoard) =>
  board.bubbles.findLast((bubble) => TandemBoardLogic.isOwned(bubble) && bubble.state !== "landed");

export const make = Effect.fn("TandemSessionPill.make")(function* (pill: Pill) {
  const found = yield* Effect.serviceOption(TandemSession.TandemSession);
  if (Option.isNone(found)) return undefined;
  const session = found.value;
  const scope = yield* Effect.scope;
  const speaking = yield* Ref.make<string | undefined>(undefined);
  const typed = yield* Ref.make(0);

  // The helper answers one request at a time, and an act batch can hold it for a while. Whatever is
  // heard meanwhile must not wait for that.
  const aside = (request: Effect.Effect<void>) =>
    Effect.asVoid(Effect.forkIn(request, scope, { startImmediately: true }));
  const look = (utterance?: string) =>
    aside(
      Effect.flatMap(pill.screen, (summary) =>
        summary === undefined ? Effect.void : session.screen(summary, utterance),
      ),
    );
  if (pill.thread !== undefined) yield* session.joined?.(pill.thread) ?? Effect.void;
  const status = Effect.fn("TandemSessionPill.status")(function* (board: TandemBoard) {
    if (board.path === "thread" || !(yield* session.on)) return;
    const bubble = newest(board);
    yield* pill.show(bubble !== undefined, bubble?.status ?? "");
  });

  const listen = Effect.fn("TandemSessionPill.listen")(function* (state: TandemListeningState) {
    if (state === "off" && pill.call !== undefined) {
      yield* pill.call.send({ microphone: state });
      return false;
    }
    // First, so no word is taken between the microphone going on and the pill falling asleep.
    if (state !== "off") yield* pill.mood({ sleeping: state === "sleeping" });
    const listening = yield* pill.listen(state !== "off");
    if (listening === undefined) yield* session.listens("off");
    return listening;
  });

  yield* session.boards.pipe(Stream.runForEach(status), Effect.forkScoped);
  yield* session.boards.pipe(
    Stream.map((board) => board.bubbles.some(TandemBoardLogic.asksUser)),
    Stream.changes,
    Stream.runForEach((asking) =>
      Effect.flatMap(session.on, (on) =>
        on ? pill.mood({ asking }).pipe(Effect.ignore) : Effect.void,
      ),
    ),
    Effect.forkScoped,
  );
  yield* session.outputs.pipe(
    Stream.runForEach((output) => {
      switch (output.kind) {
        case "reply":
          return pill.reply(output.text.slice(0, SPOKEN_REPLY_MAX_LENGTH), output.subjectChanged);
        case "listen":
          return Effect.void;
        case "decided":
          return Effect.flatMap(session.board, status);
        case "last-resort":
          return pill.toThread(output.text, output.already);
      }
    }),
    Effect.forkScoped,
  );

  // On its own, as a reply waits for a batch and the microphone must not.
  yield* session.outputs.pipe(
    Stream.runForEach((output) =>
      output.kind === "listen" && pill.call !== undefined
        ? pill.call.send({ microphone: output.state })
        : Effect.void,
    ),
    Effect.forkScoped,
  );

  const call = pill.call === undefined ? undefined : session.call;
  if (call !== undefined && pill.call !== undefined) {
    yield* call.lines.pipe(Stream.runForEach(pill.call.send), Effect.forkScoped);
    yield* pill.call.gone.pipe(
      Stream.runForEach(() => call.gone),
      Effect.forkScoped,
    );
  }

  return {
    session,
    listen,
    /** An event the session left: what was said since Stop, and what bubbles did from its words. */
    passOn: Effect.fn("TandemSessionPill.passOn")(function* (event: PillEvent) {
      if (event.kind !== "utterance" || !(yield* session.on)) return event;
      const already = yield* session.already?.(event.id) ?? Effect.undefined;
      const text = yield* session.sinceStop?.(event.id, event.text) ?? Effect.succeed(event.text);
      return { ...event, text, ...(already === undefined ? {} : { already }) };
    }),
    /** Whether the session took the event; what it leaves goes on as today. */
    take: Effect.fn("TandemSessionPill.take")(function* (event: PillEvent) {
      if (!(yield* session.on)) return false;
      switch (event.kind) {
        case "listening":
          yield* session.listens(event.state);
          return true;
        case "opened":
          yield* session.opened;
          yield* look();
          yield* aside(pill.watch);
          return true;
        case "transcript":
          if ((yield* Ref.getAndSet(speaking, event.id)) !== event.id) yield* look(event.id);
          yield* session.hear({ ...wordsOf(event), final: false });
          return true;
        case "call":
          if (call !== undefined) yield* call.take(event.said);
          return true;
        case "utterance": {
          const taken = yield* session.hear({
            ...wordsOf(event),
            final: event.final,
            draft: !event.final,
          });
          if (taken) yield* aside(pill.reached(event));
          return taken;
        }
        case "prompt": {
          if (event.liveCallId !== undefined) return false;
          // Each is sent once and whole. Its generation says only which batches it ends.
          const id = `typed:${yield* Ref.updateAndGet(typed, (count) => count + 1)}`;
          yield* look(id);
          const taken = yield* session.hear({
            id,
            text: event.text,
            final: true,
            typed: true,
          });
          if (!taken) return false;
          yield* aside(pill.reached(event));
          yield* aside(pill.show(true, newest(yield* session.board)?.status ?? "Thinking"));
          return true;
        }
        case "closed":
        case "heard":
          return false;
      }
    }),
  };
});
