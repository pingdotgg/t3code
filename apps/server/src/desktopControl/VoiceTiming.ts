/**
 * The Tandem pill's timing log: one `tandem.voice` line per request, ids and times only, never
 * what was said. `scripts/tandem-voice-metrics.ts` reads the lines back.
 */
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** When a pill request was spoken and sent, on the helper's monotonic clock in seconds. */
export interface PromptTiming {
  readonly utteranceId?: string;
  readonly rev?: number;
  readonly final?: boolean;
  readonly voiceStart?: number;
  readonly voiceEnd?: number;
  readonly sentAt?: number;
  /** Server wall clock in ms when the request was read from the helper. */
  readonly receivedAt: number;
}

export interface VoiceRequest {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly revises: boolean;
  /** Server wall clock in ms. */
  readonly dispatchedAt: number;
  readonly timing: PromptTiming;
}

interface Pending extends VoiceRequest {
  readonly firstPostedAt?: number;
  readonly frameAgeSeconds?: number;
}

const LOG_AFTER = Duration.seconds(30);
const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

// Every time is on the helper's clock except `serverReceivedAt` (epoch seconds). The pipe between
// them takes next to no time, so `serverReceivedAt - sentAt` is the offset between the clocks.
const fields = ({ timing, ...request }: Pending) => ({
  messageId: request.messageId,
  threadId: request.threadId,
  revises: request.revises,
  ...(timing.utteranceId === undefined ? {} : { utteranceId: timing.utteranceId }),
  ...(timing.rev === undefined ? {} : { rev: timing.rev }),
  ...(timing.final === undefined ? {} : { final: timing.final }),
  serverReceivedAt: timing.receivedAt / 1000,
  ...(timing.voiceStart === undefined ? {} : { voiceStart: timing.voiceStart }),
  ...(timing.voiceEnd === undefined ? {} : { voiceEnd: timing.voiceEnd }),
  ...(timing.sentAt === undefined
    ? {}
    : {
        sentAt: timing.sentAt,
        dispatchedAt: round(timing.sentAt + (request.dispatchedAt - timing.receivedAt) / 1000),
      }),
  ...(request.firstPostedAt === undefined ? {} : { firstPostedAt: request.firstPostedAt }),
  ...(request.frameAgeSeconds === undefined ? {} : { frameAgeSeconds: request.frameAgeSeconds }),
});

const write = Effect.fn("DesktopControl.voiceTiming")(function* (request: Pending | undefined) {
  if (request === undefined) return;
  yield* Effect.logInfo("tandem.voice").pipe(Effect.annotateLogs(fields(request)));
});

export const make = Effect.fn("VoiceTiming.make")(function* () {
  const scope = yield* Effect.scope;
  const pending = yield* Ref.make<Pending | undefined>(undefined);
  // When the screen looked like the frame each thread was last shown, on the helper's clock.
  const frames = yield* Ref.make(new Map<ThreadId, number>());

  const flush = Ref.getAndSet(pending, undefined).pipe(Effect.flatMap(write));

  const flushThread = (threadId: ThreadId) =>
    Ref.modify(pending, (current) =>
      current?.threadId === threadId ? [current, undefined] : [undefined, current],
    ).pipe(Effect.flatMap(write));

  /** A request reached its thread: the one before is written out, and this one in 30 s at most. */
  const dispatched = Effect.fn("VoiceTiming.dispatched")(function* (request: VoiceRequest) {
    yield* write(yield* Ref.getAndSet(pending, request));
    yield* Effect.sleep(LOG_AFTER).pipe(
      Effect.andThen(
        Ref.modify(pending, (current) =>
          current?.messageId === request.messageId ? [current, undefined] : [undefined, current],
        ),
      ),
      Effect.flatMap(write),
      Effect.forkIn(scope),
    );
  });

  const observed = (threadId: ThreadId, capturedAt: number) =>
    Ref.update(frames, (all) => new Map(all).set(threadId, capturedAt));

  /** An `act` batch of the thread posted input; only the first after the request counts. */
  const acted = Effect.fn("VoiceTiming.acted")(function* (
    threadId: ThreadId,
    postedAt: number,
    usesFrame: boolean,
  ) {
    const capturedAt = usesFrame ? (yield* Ref.get(frames)).get(threadId) : undefined;
    yield* Ref.update(pending, (current) => {
      const sentAt = current?.timing.sentAt;
      if (
        current === undefined ||
        current.threadId !== threadId ||
        current.firstPostedAt !== undefined ||
        sentAt === undefined ||
        postedAt < sentAt
      ) {
        return current;
      }
      return {
        ...current,
        firstPostedAt: postedAt,
        ...(capturedAt === undefined ? {} : { frameAgeSeconds: round(postedAt - capturedAt) }),
      };
    });
  });

  return { dispatched, observed, acted, flush, flushThread };
});
