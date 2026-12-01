import {
  SlackError,
  type SlackErrorReason,
  type SlackNotConnectedReason,
  type SlackTeamId,
  type SlackUserId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  SlackEventSource,
  SlackGateway,
  type SlackSseFrame,
  type SlackStreamCursor,
  SlackStreamSnapshot,
  SlackTrigger,
} from "./SlackGateway.ts";

export type SlackLiveSignal =
  | {
      readonly _tag: "Connected";
      readonly userId: SlackUserId;
      readonly teamId: SlackTeamId | undefined;
    }
  | { readonly _tag: "Trigger"; readonly trigger: SlackTrigger }
  | { readonly _tag: "CatchUp"; /** Epoch milliseconds. */ readonly since: number }
  | {
      readonly _tag: "Reconnecting";
      /** Epoch milliseconds. */
      readonly retryAt: number;
      readonly error: SlackError | undefined;
    }
  | {
      readonly _tag: "Stopped";
      readonly reason: SlackNotConnectedReason;
      readonly error: SlackError;
    }
  | { readonly _tag: "Cursor"; readonly cursor: SlackStreamCursor };

const SLACK_CATCH_UP_GAP_MS = 3_600_000;
const SLACK_CATCH_UP_MAX_WINDOW_MS = 259_200_000;

const DEFAULT_RETRY_MS = 2_000;
const MAX_BACKOFF_MS = 300_000;
const MAX_JITTER = 0.2;
const DEDUPE_LIMIT = 1_000;
const CURSOR_INTERVAL_MS = 60_000;

const STOP_REASONS: Partial<Record<SlackErrorReason, SlackNotConnectedReason>> = {
  "missing-tool": "missing-tool",
  unauthenticated: "unauthenticated",
  "not-found": "no-slack",
};

const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(SlackStreamSnapshot));
const decodeTrigger = Schema.decodeUnknownOption(Schema.fromJsonString(SlackTrigger));

type Attempt =
  | { readonly _tag: "Stop"; readonly reason: SlackNotConnectedReason; readonly error: SlackError }
  | { readonly _tag: "Retry"; readonly error: SlackError; readonly floorMs: number }
  | {
      readonly _tag: "Open";
      readonly frames: Stream.Stream<SlackSseFrame, SlackError>;
    };

const unexpected = (cause: unknown) =>
  new SlackError({ reason: "failed", message: "The Slack event stream failed.", cause });

const errorOf = (cause: Cause.Cause<SlackError>) =>
  Option.getOrElse(Cause.findErrorOption(cause), () => unexpected(Cause.squash(cause)));

export const run = (
  initialCursor: SlackStreamCursor | undefined,
  options: { readonly catchUpOnFirstConnect?: boolean } = {},
): Stream.Stream<SlackLiveSignal, never, SlackGateway | SlackEventSource> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const gateway = yield* SlackGateway;
      const source = yield* SlackEventSource;
      let cursor = initialCursor;
      let retryMillis: number | undefined;
      let failures = 0;
      let lastCursorAt: number | undefined;
      let pendingCatchUpSince: number | undefined;
      let catchUpOnConnect = options.catchUpOnFirstConnect === true;
      let lastWarned: string | undefined;
      const seenEventIds = new Set<string>();

      const connect = Effect.fn("SlackLiveEvents.connect")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const catchUp =
          catchUpOnConnect ||
          cursor === undefined ||
          now - cursor.lastFrameAt > SLACK_CATCH_UP_GAP_MS;
        const response = yield* gateway.call("slack_stream_ticket", {}).pipe(
          Effect.result,
          Effect.catchDefect((defect) => Effect.succeed(Result.fail(unexpected(defect)))),
        );
        if (Result.isFailure(response)) {
          const error = response.failure;
          const stop = STOP_REASONS[error.reason];
          const attempt: Attempt =
            stop === undefined
              ? {
                  _tag: "Retry",
                  error,
                  floorMs: Math.min((error.retryAfterSeconds ?? 0) * 1_000, MAX_BACKOFF_MS),
                }
              : { _tag: "Stop", reason: stop, error };
          return attempt;
        }
        const ticket = Redacted.make(response.success.ticket);
        catchUpOnConnect = false;
        if (catchUp && cursor !== undefined) cursor = { ...cursor, lastEventId: undefined };
        if (catchUp && pendingCatchUpSince === undefined) {
          pendingCatchUpSince = Math.max(
            cursor?.lastFrameAt ?? 0,
            now - SLACK_CATCH_UP_MAX_WINDOW_MS,
          );
        }
        const attempt: Attempt = {
          _tag: "Open",
          frames: source.connect({
            streamUrl: response.success.stream_url,
            ticket,
            lastEventId: cursor?.lastEventId,
          }),
        };
        return attempt;
      });

      const onFrame = (connection: { reachedSnapshot: boolean }) =>
        Effect.fnUntraced(function* (frame: SlackSseFrame) {
          const now = yield* Clock.currentTimeMillis;
          const signals: Array<SlackLiveSignal> = [];
          if (pendingCatchUpSince !== undefined) {
            signals.push({ _tag: "CatchUp", since: pendingCatchUpSince });
            pendingCatchUpSince = undefined;
          }
          const previousId = cursor?.lastEventId;
          let lastEventId = previousId;
          if (frame._tag === "Retry") retryMillis = frame.millis;
          if (frame._tag === "Id") lastEventId = frame.id === "" ? undefined : frame.id;
          if (frame._tag === "Event" && frame.id !== undefined) lastEventId = frame.id;
          cursor = { lastEventId, lastFrameAt: now };

          if (frame._tag === "Event" && frame.event === "snapshot") {
            const snapshot = decodeSnapshot(frame.data);
            if (Option.isSome(snapshot)) {
              connection.reachedSnapshot = true;
              lastWarned = undefined;
              signals.push({
                _tag: "Connected",
                userId: snapshot.value.user_id,
                teamId: snapshot.value.team_id,
              });
            } else {
              yield* Effect.logDebug("Skipped a Slack snapshot this build cannot decode.");
            }
          } else if (frame._tag === "Event") {
            const trigger = decodeTrigger(frame.data);
            if (Option.isNone(trigger)) {
              yield* Effect.logDebug("Skipped a Slack event this build cannot decode.", {
                event: frame.event.slice(0, 80),
              });
            } else if (!seenEventIds.has(trigger.value.state.event_id)) {
              seenEventIds.add(trigger.value.state.event_id);
              if (seenEventIds.size > DEDUPE_LIMIT) {
                seenEventIds.delete(seenEventIds.values().next().value as string);
              }
              signals.push({ _tag: "Trigger", trigger: trigger.value });
            }
          }

          if (
            lastEventId !== previousId ||
            lastCursorAt === undefined ||
            now - lastCursorAt >= CURSOR_INTERVAL_MS
          ) {
            lastCursorAt = now;
            signals.push({ _tag: "Cursor", cursor });
          }
          return signals;
        });

      const reconnect = (
        error: SlackError | undefined,
        floorMs: number,
        stage: "ticket" | "connect" | "stream",
      ) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const backoff =
              failures === 0 ? 0 : Math.min(DEFAULT_RETRY_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
            const base = Math.max(retryMillis ?? DEFAULT_RETRY_MS, backoff, floorMs);
            const delay = Math.round(base * (1 + MAX_JITTER * (yield* Random.next)));
            const now = yield* Clock.currentTimeMillis;
            const failure = error === undefined ? undefined : `${stage}:${error.reason}`;
            if (failure !== undefined && failure !== lastWarned) {
              lastWarned = failure;
              yield* Effect.logWarning("Slack live events failed; reconnecting.", {
                stage,
                reason: error?.reason,
                retryAfterSeconds: error?.retryAfterSeconds,
                delayMs: delay,
              });
            } else {
              yield* Effect.logDebug("Reconnecting to Slack live events.", {
                reason: error?.reason,
                delayMs: delay,
              });
            }
            return Stream.succeed<SlackLiveSignal>({
              _tag: "Reconnecting",
              retryAt: now + delay,
              error,
            }).pipe(Stream.concat(Stream.fromEffectDrain(Effect.sleep(delay))));
          }),
        );

      const attempt: Stream.Stream<SlackLiveSignal> = Stream.unwrap(
        Effect.map(connect(), (attempt): Stream.Stream<SlackLiveSignal> => {
          switch (attempt._tag) {
            case "Stop":
              return Stream.succeed({
                _tag: "Stopped",
                reason: attempt.reason,
                error: attempt.error,
              });
            case "Retry":
              failures++;
              return reconnect(attempt.error, attempt.floorMs, "ticket");
            case "Open": {
              const connection = { reachedSnapshot: false };
              let ended: SlackError | undefined;
              return attempt.frames.pipe(
                Stream.mapEffect(onFrame(connection)),
                Stream.flattenIterable,
                Stream.catchCause((cause) => {
                  if (Cause.hasInterruptsOnly(cause)) return Stream.failCause(Cause.interrupt());
                  ended = errorOf(cause);
                  return Stream.empty;
                }),
                Stream.concat(
                  Stream.suspend(() => {
                    failures = connection.reachedSnapshot ? 0 : failures + 1;
                    return reconnect(ended, 0, connection.reachedSnapshot ? "stream" : "connect");
                  }),
                ),
              );
            }
          }
        }),
      );

      return Stream.forever(attempt).pipe(Stream.takeUntil((signal) => signal._tag === "Stopped"));
    }),
  );
