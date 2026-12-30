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
import type { CallLine } from "./TandemCallSource.ts";
import * as TandemSession from "./TandemSession.ts";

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
  /** The words reached whoever acts on them, so batches chosen from now on are up to date. */
  readonly reached: (
    event: Extract<PillEvent, { readonly generation: number }>,
  ) => Effect.Effect<void>;
  /** Today's path: the words go to the pill's thread. */
  readonly toThread: (text: string) => Effect.Effect<void>;
  /** For the cluster call the helper holds; absent where it can't hold one. */
  readonly call?:
    | {
        readonly send: (line: CallLine) => Effect.Effect<void>;
        /** The helper ended, and its connection with it. */
        readonly gone: Stream.Stream<void>;
      }
    | undefined;
}

const wordsOf = (event: Extract<PillEvent, { readonly id: string }>) => ({
  id: event.id,
  text: event.text,
  typed: false,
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

  // Forked: the helper answers one request at a time, and an act batch can hold it for a while.
  const look = pill.screen.pipe(
    Effect.flatMap((summary) => (summary === undefined ? Effect.void : session.screen(summary))),
    Effect.forkIn(scope),
    Effect.asVoid,
  );
  const status = Effect.fn("TandemSessionPill.status")(function* (board: TandemBoard) {
    if (board.path === "thread" || !(yield* session.on)) return;
    const bubble = newest(board);
    yield* pill.show(bubble !== undefined, bubble?.status ?? "");
  });

  const listen = Effect.fn("TandemSessionPill.listen")(function* (state: TandemListeningState) {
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
          return listen(output.state).pipe(Effect.ignore);
        case "decided":
          return Effect.flatMap(session.board, status);
        case "last-resort":
          return pill.toThread(output.text);
      }
    }),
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
    /** Whether the session took the event; what it leaves goes on as today. */
    take: Effect.fn("TandemSessionPill.take")(function* (event: PillEvent) {
      if (!(yield* session.on)) return false;
      switch (event.kind) {
        case "listening":
          yield* session.listens(event.state);
          return true;
        case "opened":
          yield* session.opened;
          if (call !== undefined) yield* call.warm;
          yield* look;
          return false;
        case "transcript":
          if ((yield* Ref.getAndSet(speaking, event.id)) !== event.id) yield* look;
          yield* session.hear({ ...wordsOf(event), final: false });
          return true;
        case "call":
          if (call !== undefined) yield* call.take(event.said);
          return true;
        case "utterance": {
          // A draft is an early part of the transcript, which the session already has.
          const taken = event.final
            ? yield* session.hear({ ...wordsOf(event), final: true })
            : (yield* session.board).path !== "thread" ||
              (yield* session.hear({ ...wordsOf(event), final: false }));
          if (taken) yield* pill.reached(event);
          return taken;
        }
        case "prompt": {
          if (event.liveCallId !== undefined) return false;
          yield* look;
          const taken = yield* session.hear({
            id: `typed:${event.generation}`,
            text: event.text,
            final: true,
            typed: true,
          });
          if (!taken) return false;
          yield* pill.reached(event);
          yield* pill.show(true, newest(yield* session.board)?.status ?? "Thinking");
          return true;
        }
        case "closed":
        case "heard":
          return false;
      }
    }),
  };
});
