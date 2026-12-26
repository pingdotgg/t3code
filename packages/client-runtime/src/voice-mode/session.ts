import { mSource, msg, type M } from "gt-i18n";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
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
  resolveMessage: M = mSource,
): VoiceModePlatform["openSession"] {
  return ({ environmentId, threadId, offerSdp }, handlers) => {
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
            if (!Cause.hasInterruptsOnly(cause))
              handlers.onError(failureMessage(cause, resolveMessage));
          },
          onSuccess: () => handlers.onEnd(),
        }),
      ),
    );
    return () => fiber.interruptUnsafe();
  };
}

/** Refreshes the bound provider session before requesting microphone access. */
export function makeVoiceSessionValidator(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
  resolveMessage: M = mSource,
): NonNullable<VoiceModePlatform["validateTarget"]> {
  return ({ environmentId, threadId }) =>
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
          const providerThread = projection.providerThreads.find(
            (thread) => thread.id === projection.thread.activeProviderThreadId,
          );
          const session = projection.providerSessions.find(
            (session) => session.id === providerThread?.providerSessionId,
          );
          if (!session || !["ready", "running", "waiting"].includes(session.status)) {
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
