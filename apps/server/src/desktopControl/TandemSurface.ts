/**
 * Tandem's pill, cards and microphone where the desktop app has them instead of the desktop helper: on
 * Windows, whose helper has no windows and no sound. The app and this server talk over their own file
 * descriptors, so none of it waits for a batch the helper runs.
 */
import * as NodeNet from "node:net";

import * as NodeStream from "@effect/platform-node/NodeStream";
import { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import type { TandemSessionHelperEvent } from "@t3tools/contracts/tandemSession";
import {
  TandemSurfaceLine,
  TandemSurfaceRequest,
  type TandemSurfaceEvent,
  type TandemSurfaceOp,
  type TandemSurfaceReply,
} from "@t3tools/contracts/tandemSurface";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import type { HelperStep, MacHelper, PillEvent, StopReason } from "./DesktopControl.ts";
import * as TandemLocalHearing from "./TandemLocalHearing.ts";

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(TandemSurfaceLine));
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(TandemSurfaceRequest));

const unavailable = (reason: string) => new DesktopControlUnavailableError({ reason });

/** The app draws at once and never waits for the user, so a late reply means it is stuck. */
const REPLY_TIMEOUT = Duration.seconds(10);

interface Surface {
  readonly request: (
    op: TandemSurfaceOp,
  ) => Effect.Effect<TandemSurfaceReply, DesktopControlUnavailableError>;
  readonly events: Stream.Stream<TandemSurfaceEvent>;
}

export const fromLines = Effect.fn("TandemSurface.fromLines")(function* <E, F>(
  lines: Stream.Stream<string, E>,
  write: (line: string) => Effect.Effect<void, F>,
) {
  const events = yield* PubSub.unbounded<TandemSurfaceEvent>();
  const waiting = new Map<number, Deferred.Deferred<TandemSurfaceReply>>();
  const writing = yield* Semaphore.make(1);
  let nextId = 1;
  yield* lines.pipe(
    Stream.runForEach((line) => {
      const said = Option.getOrUndefined(decodeLine(line));
      if (said === undefined) return Effect.void;
      if ("event" in said) return PubSub.publish(events, said);
      const waiter = waiting.get(said.id);
      return waiter === undefined ? Effect.void : Deferred.succeed(waiter, said);
    }),
    Effect.ignore,
    Effect.forkScoped,
  );
  const request = Effect.fn("TandemSurface.request")(function* (op: TandemSurfaceOp) {
    const id = nextId++;
    const waiter = yield* Deferred.make<TandemSurfaceReply>();
    waiting.set(id, waiter);
    const reply = yield* encodeRequest({ id, request: op }).pipe(
      Effect.flatMap((line) => writing.withPermits(1)(write(`${line}\n`))),
      Effect.mapError(() => unavailable("The Hub's desktop app could not be reached.")),
      Effect.andThen(Deferred.await(waiter)),
      Effect.timeoutOption(REPLY_TIMEOUT),
      Effect.ensuring(Effect.sync(() => waiting.delete(id))),
    );
    if (Option.isNone(reply)) return yield* unavailable("The Hub's desktop app did not answer.");
    if (!reply.value.ok) {
      return yield* unavailable(reply.value.error ?? "The Hub's desktop app could not do that.");
    }
    return reply.value;
  });
  const surface: Surface = { request, events: Stream.fromPubSub(events) };
  return surface;
});

/** The desktop app that started this server, when it draws; undefined for any other server. */
export const attached = Effect.gen(function* () {
  const { desktopTandemFd, desktopTandemControlFd } = yield* ServerConfig.ServerConfig;
  if (desktopTandemFd === undefined || desktopTandemControlFd === undefined) return undefined;
  // A socket, because a pending filesystem read keeps Node alive after shutdown.
  const readable = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: desktopTandemFd, readable: true, writable: false })),
    (stream) => Effect.sync(() => stream.destroy()),
  );
  return yield* fromLines(
    NodeStream.fromReadable<Uint8Array, unknown>({
      evaluate: () => readable,
      closeOnDone: true,
      onError: (cause) => cause,
    }).pipe(Stream.decodeText(), Stream.splitLines),
    (line) => writeAllToFileDescriptor(desktopTandemControlFd, Buffer.from(line)),
  );
});

const pillEventOf = (event: TandemSurfaceEvent): PillEvent | undefined => {
  switch (event.event) {
    case "opened":
    case "closed":
      return { kind: event.event };
    case "listening":
      return { kind: "listening", state: event.state };
    case "prompt":
      return { kind: "prompt", text: event.text, generation: event.generation };
    case "transcript":
      return {
        kind: "transcript",
        id: event.id,
        text: event.text,
        quietMs: event.quietMs,
        otherAccount: event.otherAccount,
        call: event.call,
      };
    case "utterance":
      return {
        kind: "utterance",
        id: event.id,
        rev: event.call?.rev ?? 1,
        final: true,
        continuation: false,
        interrupt: false,
        text: event.text,
        generation: 0,
        quietMs: event.quietMs,
        otherAccount: event.otherAccount,
        call: event.call,
      };
    case "call": {
      const { event: _event, ...said } = event;
      return { kind: "call", said };
    }
    default:
      return undefined;
  }
};
const cardEventOf = (event: TandemSurfaceEvent): TandemSessionHelperEvent | undefined =>
  event.event === "card-shown" || event.event === "card-target" ? event : undefined;
const defined = <A>(value: A | undefined): value is A => value !== undefined;

const usesKeyboard = (step: HelperStep) =>
  step.kind === "type" ||
  step.kind === "press" ||
  (step.kind === "hold" && step.button === undefined);
const usesPointer = (step: HelperStep) =>
  step.kind !== "ink" && ("at" in step || "points" in step || "from" in step);

/** The helper with its pill, cards and voice in `surface` while the live session is on. */
export const drawnBy = Effect.fn("TandemSurface.drawnBy")(function* (
  helper: MacHelper["Service"],
  surface: Surface,
  ears: TandemLocalHearing.Ears,
) {
  const scope = yield* Effect.scope;
  const drawing = yield* Ref.make(false);
  const ask = (op: TandemSurfaceOp) => Effect.asVoid(surface.request(op));
  const hearing = yield* FiberHandle.make();
  const session = Effect.fnUntraced(function* (on: boolean) {
    const was = yield* Ref.getAndSet(drawing, on);
    if (on && !was) {
      // Before the app has a microphone to hear.
      yield* FiberHandle.run(
        hearing,
        TandemLocalHearing.hear(surface, ears).pipe(Effect.andThen(Effect.never), Effect.scoped),
        { startImmediately: true },
      );
    }
    if (!on) yield* FiberHandle.clear(hearing);
    if (on || was) yield* ask({ op: "voice", session: on });
  });
  /** Decided when it runs, as the live session can go on and off. */
  const choose = <A, B>(
    app: Effect.Effect<A, DesktopControlUnavailableError>,
    otherwise: Effect.Effect<B, DesktopControlUnavailableError>,
  ) =>
    Effect.flatMap(Ref.get(drawing), (on): Effect.Effect<A | B, DesktopControlUnavailableError> =>
      on ? app : otherwise,
    );
  const passing = <A, E, R>(
    op: "pointer-passthrough" | "keyboard-passthrough",
    act: Effect.Effect<A, E, R>,
  ) => {
    const pass = (on: boolean) => choose(ask({ op, on }), Effect.void).pipe(Effect.ignore);
    return Effect.acquireUseRelease(
      pass(true),
      () => act,
      () => pass(false),
    );
  };

  // The server forgets its call and cards with the helper, whoever ended it.
  yield* (helper.gone ?? helper.exits).pipe(
    Stream.runForEach(() => choose(ask({ op: "helper-gone" }), Effect.void).pipe(Effect.ignore)),
    Effect.forkScoped,
  );

  if (helper.controlKeys !== undefined) {
    yield* helper.controlKeys.pipe(
      Stream.runForEach((action) =>
        choose(ask({ op: "control-key", action }), Effect.void).pipe(Effect.ignore),
      ),
      Effect.forkScoped,
    );
  }

  const endSession = session(false).pipe(Effect.ignore);

  return {
    ...helper,
    endSession,
    // Everything here goes to the app first, as the helper answers only once its batch is over.
    stop: endSession.pipe(Effect.andThen(helper.stop)),
    stops: Stream.merge(
      helper.stops,
      surface.events.pipe(
        Stream.filter((event) => event.event === "stop"),
        Stream.map((): StopReason => "button"),
      ),
    ),
    prompts: Stream.merge(
      helper.prompts,
      surface.events.pipe(Stream.map(pillEventOf), Stream.filter(defined)),
    ),
    voice: (careful, realtime, provider, live = false, aloud = false) =>
      session(live).pipe(
        Effect.ignore,
        Effect.andThen(helper.voice(careful, realtime, provider, live, aloud)),
      ),
    // The helper follows the turn too, to give the user's pointer back when it ends.
    status: (working, text) =>
      choose(
        ask({ op: "status", working, text }).pipe(
          Effect.ensuring(
            Effect.forkIn(helper.status(working, text).pipe(Effect.ignore), scope, {
              startImmediately: true,
            }),
          ),
        ),
        helper.status(working, text),
      ),
    openLauncher: choose(ask({ op: "launcher" }), helper.openLauncher),
    reader: (input) =>
      choose(ask({ op: "reader", title: input.title, text: input.text }), helper.reader(input)),
    // The live session answers on cards, so all this does there is take away a callout nobody drew.
    answer: (text) => choose(Effect.void, helper.answer(text)),
    listening: (on, sleeping = false) =>
      choose(
        Effect.map(surface.request({ op: "listening", on, sleeping }), (reply) => reply.listening),
        helper.listening(on, sleeping),
      ),
    act: (steps, generation) => {
      const act = helper.act(steps, generation);
      const typed = steps.some(usesKeyboard) ? passing("keyboard-passthrough", act) : act;
      return steps.some(usesPointer) ? passing("pointer-passthrough", typed) : typed;
    },
    // Played by the app, so that its microphone knows Tandem's own voice.
    play: (pcm, rate, first, turn) =>
      choose(
        ask({
          op: "play",
          pcm: new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
          rate,
          first,
          ...(turn === undefined ? {} : { turn }),
        }),
        helper.play(pcm, rate, first),
      ),
    replies: {
      end: (turn, cut) => ask({ op: "reply-end", turn, cut }),
      over: surface.events.pipe(Stream.filter((event) => event.event === "reply-over")),
    },
    // The app sends nothing twice.
    ack: (id, rev, outcome) => choose(Effect.void, helper.ack(id, rev, outcome)),
    call: (line) => ask({ op: "call", line }).pipe(Effect.ignore),
    sessionPill: (mood) => ask({ op: "session-pill", ...mood }),
    cards: {
      show: (card) => ask({ op: "card", card }),
      clear: (cardId) => ask({ op: "card-clear", cardId }),
      events: surface.events.pipe(Stream.map(cardEventOf), Stream.filter(defined)),
    },
  } satisfies MacHelper["Service"];
});
