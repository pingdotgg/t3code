/**
 * Records what a live session does, for Tandem's telemetry (docs/internals/27_tandem-telemetry.md).
 * It wraps the session and watches its state, so the session itself knows nothing of it. Nothing
 * here can fail or hold up the session, and no word reaches an event: `tandemEvents.ts` has no field
 * for one.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../serverSettings.ts";
import { TandemTelemetry } from "../telemetry/TandemTelemetry.ts";
import * as Records from "./TandemApprovalRecords.ts";
import { isOwned, type SessionState } from "./TandemBoard.ts";
import type * as TandemReading from "./TandemReading.ts";
import type { TandemSession } from "./TandemSession.ts";

/** From the microphone opening to it closing. A sleeping Tandem still has it open. */
interface Open {
  readonly id: string;
  readonly since: number;
  /** When each utterance was first and last heard. */
  readonly utterances: Map<string, { readonly from: number; readonly to: number }>;
  corrections: number;
  /** Those the thread took, by utterance, as the helper can send one again. */
  readonly handedOver: Set<string>;
  lastResorts: number;
}

interface Bubble {
  /** The session it began in, which it can outlive. */
  readonly session: string | undefined;
  goal: string;
  /** When it began to work, or went on after it had finished. */
  since: number;
  /** The last voice before it began. */
  heardAt: number | undefined;
  launchMs: number | undefined;
  firstStepMs: number | undefined;
  corrections: number;
  asked: number;
  over: boolean;
}

interface Approval {
  readonly bubble: string;
  readonly action: Records.Step["action"];
  askedAt: number | undefined;
  given: boolean;
}

type Outcome = "done" | "failed" | "stopped" | "popped" | "merged" | "promoted" | "not-started";

/** The same session, whose doings are recorded where the server has Tandem telemetry. */
export const observe = Effect.fn("TandemObserver.observe")(function* (
  session: TandemSession["Service"],
) {
  const found = yield* Effect.serviceOption(TandemTelemetry);
  if (Option.isNone(found) || session.states === undefined) return session;
  const { record, beginSession, endSession } = found.value;
  const settings = yield* ServerSettingsService;

  let open: Open | undefined;
  let { path, listening } = yield* session.board;
  /** The last voice the microphone heard; undefined once something was typed after it. */
  let voiceAt: number | undefined;
  const bubbles = new Map<string, Bubble>();
  /** Those whose thread exists. */
  const launched = new Set<string>();
  const approvals = new Map<string, Approval>();

  const quietly = <A>(recording: Effect.Effect<A>) =>
    recording.pipe(
      Effect.catchCause((cause) => Effect.logDebug("Tandem's session was not recorded", { cause })),
      Effect.asVoid,
    );

  const begin = Effect.gen(function* () {
    if (open !== undefined || !(yield* session.on)) return;
    open = {
      id: yield* beginSession,
      since: yield* Clock.currentTimeMillis,
      utterances: new Map(),
      corrections: 0,
      handedOver: new Set(),
      lastResorts: 0,
    };
    yield* record("tandem.session.started", { path });
  }).pipe(quietly);

  const close = Effect.fn("TandemObserver.close")(function* (
    reason: "closed" | "helper-exited" | "turned-off" | "shutdown",
  ) {
    if (open === undefined) return;
    const was = open;
    open = undefined;
    const isOff = reason !== "shutdown" && !(yield* session.on);
    const spoken = [...was.utterances.values()];
    const count = yield* endSession;
    yield* record("tandem.session.ended", {
      session: was.id,
      path,
      reason: isOff ? "turned-off" : reason,
      durationMs: (yield* Clock.currentTimeMillis) - was.since,
      utterances: spoken.length,
      speechMs: spoken.reduce((sum, { from, to }) => sum + (to - from), 0),
      asks: count("tandem.decision"),
      decisions: count("tandem.decision", "decided"),
      undecided: count("tandem.decision", "undecided"),
      bubbles: count("tandem.bubble.started"),
      corrections: was.corrections,
      popped: count("tandem.bubble.ended", "popped"),
      stops: count("tandem.stop"),
      handedToThread: was.handedOver.size + was.lastResorts,
      pathChanges: count("tandem.path.changed"),
    });
  }, quietly);

  // Untraced: it runs for every version of every utterance.
  const heard = Effect.fnUntraced(function* (words: TandemReading.Words) {
    if (words.typed) {
      voiceAt = undefined;
      return;
    }
    if (listening === "sleeping") return;
    const at = (yield* Clock.currentTimeMillis) - (words.quietMs ?? 0);
    voiceAt = Math.max(voiceAt ?? at, at);
    const before = open?.utterances.get(words.id);
    open?.utterances.set(words.id, {
      from: Math.min(before?.from ?? at, at),
      to: Math.max(before?.to ?? at, at),
    });
  }, quietly);

  const ended = Effect.fnUntraced(function* (
    id: string,
    bubble: Bubble,
    outcome: Outcome,
    at: number,
  ) {
    bubble.over = true;
    yield* record("tandem.bubble.ended", {
      session: bubble.session,
      bubble: id,
      outcome,
      durationMs: at - bubble.since,
      launchMs: bubble.launchMs,
      firstStepMs: bubble.firstStepMs,
      corrections: bubble.corrections,
      asked: bubble.asked,
    });
  });

  const onBubbles = Effect.fnUntraced(function* ({ board }: SessionState, at: number) {
    for (const now of board.bubbles) {
      // A task that is on the board only as a link was never a bubble.
      if (!bubbles.has(now.id) && !isOwned(now)) continue;
      const bubble: Bubble = bubbles.get(now.id) ?? {
        session: open?.id,
        goal: now.goal,
        since: at,
        heardAt: voiceAt,
        launchMs: undefined,
        firstStepMs: undefined,
        corrections: 0,
        asked: 0,
        over: false,
      };
      if (!bubbles.has(now.id)) {
        bubbles.set(now.id, bubble);
        yield* record("tandem.bubble.started", {
          session: bubble.session,
          bubble: now.id,
          path: board.path,
          sinceSpeechMs: voiceAt === undefined ? undefined : at - voiceAt,
        });
      }
      if (bubble.over && isOwned(now) && now.state !== "landed") {
        Object.assign(bubble, {
          since: at,
          heardAt: undefined,
          launchMs: undefined,
          firstStepMs: undefined,
          corrections: 0,
          asked: 0,
          over: false,
        });
      }
      if (now.goal !== bubble.goal) {
        bubble.goal = now.goal;
        bubble.corrections += 1;
        if (open !== undefined) open.corrections += 1;
      }
      if (now.threadId !== null && !launched.has(now.id)) {
        launched.add(now.id);
        bubble.launchMs = at - bubble.since;
      }
      if (now.state === "driving" && bubble.heardAt !== undefined) {
        bubble.firstStepMs ??= at - bubble.heardAt;
      }
    }
  });
  const onApprovals = Effect.fnUntraced(function* ({ work }: SessionState, at: number) {
    const left = new Set<string>();
    for (const [bubbleId, { approvals: records }] of work) {
      const shown = Records.asking(records);
      for (const one of records) {
        const { id, action, approved } = one.approval;
        left.add(id);
        const known: Approval = approvals.get(id) ?? {
          bubble: bubbleId,
          action,
          askedAt: undefined,
          given: false,
        };
        approvals.set(id, known);
        if (one === shown && known.askedAt === undefined) {
          known.askedAt = at;
          const bubble = bubbles.get(bubbleId);
          if (bubble !== undefined) bubble.asked += 1;
          yield* record("tandem.approval", { bubble: bubbleId, action, outcome: "asked" });
        }
        if (approved !== undefined && !known.given) {
          known.given = true;
          yield* record("tandem.approval", {
            bubble: bubbleId,
            action,
            outcome: "given",
            via: approved.via,
            waitMs: known.askedAt === undefined ? undefined : at - known.askedAt,
          });
        }
      }
    }
    for (const [id, { bubble, action, askedAt, given }] of approvals) {
      if (left.has(id)) continue;
      approvals.delete(id);
      if (given || askedAt === undefined) continue;
      const waitMs = at - askedAt;
      yield* record("tandem.approval", { bubble, action, outcome: "withdrawn", waitMs });
    }
  });

  const onEnds = Effect.fnUntraced(function* ({ board, merged }: SessionState, at: number) {
    for (const [id, bubble] of bubbles) {
      const now = board.bubbles.find((one) => one.id === id);
      if (now === undefined) {
        bubbles.delete(id);
        launched.delete(id);
        if (!bubble.over) yield* ended(id, bubble, merged.has(id) ? "merged" : "popped", at);
      } else if (bubble.over) {
        continue;
      } else if (!isOwned(now)) {
        yield* ended(id, bubble, "promoted", at);
      } else if (now.state === "landed") {
        const failed = now.threadId === null ? "not-started" : "failed";
        const outcome =
          now.status === "Failed" ? failed : now.status === "Stopped" ? "stopped" : "done";
        yield* ended(id, bubble, outcome, at);
      }
    }
  });

  const onState = Effect.fnUntraced(function* (state: SessionState) {
    const at = yield* Clock.currentTimeMillis;
    const from = path;
    ({ path, listening } = state.board);
    if (path !== from && open !== undefined) {
      yield* record("tandem.path.changed", { from, to: path });
    }
    yield* onBubbles(state, at);
    yield* onApprovals(state, at);
    yield* onEnds(state, at);
  });

  yield* session.states.pipe(
    Stream.runForEach((state) => quietly(onState(state))),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* session.outputs.pipe(
    Stream.runForEach(({ kind }) =>
      Effect.sync(() => {
        if (kind === "last-resort" && open !== undefined) open.lastResorts += 1;
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  // Turned off, the pill asks the session nothing more, so nobody says that the microphone closed.
  yield* settings.streamChanges.pipe(
    Stream.filter((now) => !(now.enableDesktopControl && now.tandemLiveSession)),
    Stream.runForEach(() => close("turned-off")),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* Effect.addFinalizer(() => close("shutdown"));

  const { call } = session;
  return {
    ...session,
    hear: Effect.fnUntraced(function* (words: TandemReading.Words) {
      yield* heard(words);
      const taken = yield* session.hear(words);
      if (!taken && words.final) open?.handedOver.add(words.id);
      return taken;
    }),
    listens: (state) =>
      Effect.andThen(state === "off" ? close("closed") : begin, session.listens(state)),
    ...(call === undefined
      ? {}
      : { call: { ...call, gone: Effect.andThen(close("helper-exited"), call.gone) } }),
  } satisfies TandemSession["Service"];
});
