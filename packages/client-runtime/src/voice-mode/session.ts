import { msg, type M } from "gt-i18n";
import {
  EnvironmentId,
  type OrchestrationV2ThreadProjection,
  ThreadId,
  WS_METHODS,
  ORCHESTRATION_V2_WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { request, runStream } from "../rpc/client.ts";
import type { VoiceModePlatform } from "./controller.ts";

class VoiceSessionUnavailable extends Schema.TaggedError<VoiceSessionUnavailable>()(
  "VoiceSessionUnavailable",
  { message: Schema.String },
) {}

function failureMessage(cause: Cause.Cause<unknown>, resolveMessage: M): string {
  const error = Cause.squash(cause);
  if (error && typeof error === "object") {
    if ("detail" in error && typeof error.detail === "string") return error.detail;
    if ("message" in error && typeof error.message === "string" && error.message) {
      return error.message;
    }
  }
  return resolveMessage(msg`Voice conversation failed.`);
}

/**
 * Builds `VoiceModePlatform.openSession` on an app runtime that provides the
 * environment registry. Interrupting the returned fiber ends the conversation
 * server-side.
 */
export function makeVoiceSessionOpener(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
): VoiceModePlatform["openSession"] {
  return ({ environmentId, threadId, offerSdp }, handlers, resolveMessage) => {
    let cancelled = false;
    const fiber = runFork(
      EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry
            .runStream(
              EnvironmentId.make(environmentId),
              runStream(WS_METHODS.providerVoiceSession, {
                threadId: ThreadId.make(threadId),
                offerSdp,
              }),
            )
            .pipe(Stream.runForEach((event) => Effect.sync(() => handlers.onEvent(event)))),
        ),
        Effect.matchCause({
          onFailure: (cause) => {
            if (!cancelled) handlers.onError(failureMessage(cause, resolveMessage));
          },
          onSuccess: () => handlers.onEnd(),
        }),
      ),
    );
    // The owning runtime can stop before the stream's own error handler runs.
    fiber.addObserver((exit) => {
      if (!cancelled && Exit.isFailure(exit))
        handlers.onError(failureMessage(exit.cause, resolveMessage));
    });
    return () => {
      cancelled = true;
      fiber.interruptUnsafe();
    };
  };
}

export function hasLiveVoiceSession(
  projection:
    | (Pick<OrchestrationV2ThreadProjection, "providerThreads" | "providerSessions"> & {
        readonly thread: Pick<
          OrchestrationV2ThreadProjection["thread"],
          "activeProviderThreadId" | "providerInstanceId"
        >;
      })
    | null
    | undefined,
): boolean {
  if (!projection?.thread.activeProviderThreadId) return false;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  return (
    providerThread?.providerSessionId != null &&
    projection.providerSessions.some(
      (session) =>
        session.id === providerThread.providerSessionId &&
        session.providerInstanceId === projection.thread.providerInstanceId &&
        ["ready", "running", "waiting"].includes(session.status),
    )
  );
}

/** Refreshes the bound provider session before requesting microphone access. */
export function makeVoiceSessionValidator(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
): NonNullable<VoiceModePlatform["validateTarget"]> {
  return ({ environmentId, threadId }, resolveMessage) =>
    new Promise((resolve, reject) => {
      runFork(
        Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry;
          const projection = yield* registry.run(
            EnvironmentId.make(environmentId),
            request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
              threadId: ThreadId.make(threadId),
            }),
          );
          if (!hasLiveVoiceSession(projection)) {
            return yield* new VoiceSessionUnavailable({
              message: resolveMessage(
                msg`The provider session is no longer running. Send a message first.`,
              ),
            });
          }
        }).pipe(
          Effect.matchCause({
            onSuccess: () => resolve(),
            onFailure: (cause) => reject(new Error(failureMessage(cause, resolveMessage))),
          }),
        ),
      );
    });
}
