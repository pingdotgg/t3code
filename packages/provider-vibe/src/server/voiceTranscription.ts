import {
  ProviderVoiceTranscriptionError,
  type ProviderVoiceTranscription,
  type ProviderVoiceTranscriptionEvent,
} from "@t3tools/provider-core/server/voiceTranscription";
import * as VibeAppServer from "@t3tools/vibe-app-server/client";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { VibeSettings } from "../settings.ts";
import { spawnVibeAppServer } from "./appServerSupport.ts";

const isVoiceError = Schema.is(ProviderVoiceTranscriptionError);
const decodeDelta = Schema.decodeUnknownEffect(VibeAppServer.VoiceTranscriptionDelta);

const voiceError = (detail: string, cause?: unknown) =>
  new ProviderVoiceTranscriptionError({ detail, ...(cause === undefined ? {} : { cause }) });

const mapVoiceError = (cause: unknown) =>
  isVoiceError(cause)
    ? cause
    : voiceError("Vibe dictation failed. Check the Vibe app server and try again.", cause);

export function makeVibeVoiceTranscription(input: {
  readonly settings: VibeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}): ProviderVoiceTranscription {
  const start = Effect.fn("VibeVoiceTranscription.start")(
    function* ({ cwd, language }: { readonly cwd: string; readonly language: string }) {
      const { client } = yield* spawnVibeAppServer({
        settings: input.settings,
        cwd,
        environment: {
          ...input.environment,
          VIBE_ENABLE_MCP: "false",
          VIBE_ENABLE_CONNECTORS: "false",
        },
        clientName: "t3-code-dictation",
        capabilities: { callbackKinds: [] },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner));
      const events = yield* Queue.unbounded<ProviderVoiceTranscriptionEvent>();
      yield* Effect.addFinalizer(() => Queue.shutdown(events).pipe(Effect.asVoid));
      let transcript = "";
      let failure: string | undefined;

      yield* client.handleUnknownServerNotification((method, params) => {
        if (method !== "voice/transcriptionDelta") return Effect.void;
        return decodeDelta(params).pipe(
          Effect.flatMap((delta) => {
            if (delta.error) {
              const message = delta.error;
              return Effect.sync(() => {
                failure ??= message;
              }).pipe(
                Effect.andThen(Queue.offer(events, { type: "error", message })),
                Effect.asVoid,
              );
            }
            const text = delta.text ?? "";
            if (!text) return Effect.void;
            return Effect.sync(() => {
              transcript += text;
            }).pipe(Effect.andThen(Queue.offer(events, { type: "delta", text })), Effect.asVoid);
          }),
          Effect.catch(() =>
            Queue.offer(events, {
              type: "error",
              message: "Vibe sent an invalid transcription update.",
            }).pipe(Effect.asVoid),
          ),
        );
      });

      const started = yield* client.sessionStart({
        kind: "ephemeral",
        agentConfig: {
          cwd,
          headless: true,
          agent: "ask",
          autoApprove: false,
          disabledTools: ["*"],
          trustWorkspace: false,
        },
        sessionOnly: true,
      });
      const sessionId = started.state.session.id;
      yield* Effect.addFinalizer(() =>
        client
          .voiceTranscribeCancel({ sessionId })
          .pipe(
            Effect.ignore,
            Effect.andThen(client.sessionDelete(sessionId).pipe(Effect.ignore)),
            Effect.timeoutOption("2 seconds"),
            Effect.ignore,
          ),
      );

      const response = yield* client.voiceTranscribeStart({ sessionId, language });
      if (!response.ok) {
        return yield* voiceError(
          response.error || "Vibe could not start dictation. Check microphone access and sign-in.",
        );
      }

      const stop = Effect.suspend(() => {
        if (failure) return Effect.fail(voiceError(failure));
        return client.voiceTranscribeStop({ sessionId }).pipe(
          Effect.flatMap((stopped) => {
            if (!stopped.ok) {
              return Effect.fail(voiceError(stopped.error || "Vibe could not finish dictation."));
            }
            if (failure) return Effect.fail(voiceError(failure));
            return Queue.offer(events, {
              type: "finished",
              text: stopped.text || transcript,
            }).pipe(Effect.asVoid);
          }),
        );
      }).pipe(Effect.mapError(mapVoiceError));

      return { events: Stream.fromQueue(events), stop };
    },
    (effect) => effect.pipe(Effect.mapError(mapVoiceError)),
  );

  return { start };
}
