import {
  AuthOrchestrationOperateScope,
  SPEECH_STREAM_PATH,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  SpeechStreamCommand,
  SPEECH_MAX_OPTIONS_BYTES,
  type ProviderInstanceId,
  type SpeechStreamEvent,
} from "@t3tools/contracts";
import {
  ProviderVoiceTranscriptionError,
  type ProviderVoiceTranscriptionStream,
} from "@t3tools/provider-core/server/voiceTranscription";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SpeechService from "./SpeechService.ts";

// A recording client streams audio continuously; behind a proxy a vanished
// client never closes the server side, so silence is the only sign it is gone.
const SPEECH_SOCKET_IDLE_TIMEOUT = "15 seconds";
// A frame left unanswered this many idle periods (two minutes) means the engine is stuck;
// the client gives up after the same time.
const SPEECH_SOCKET_STALLED_PERIODS = 8;

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(SpeechStreamCommand));
const isProviderVoiceError = Schema.is(ProviderVoiceTranscriptionError);

export type ProviderSpeechStarter = (input: {
  readonly providerInstanceId: ProviderInstanceId;
  readonly language: string;
}) => Effect.Effect<ProviderVoiceTranscriptionStream, ProviderVoiceTranscriptionError, Scope.Scope>;

/** Native capture is safe only when the client and provider host share this machine. */
export function isLocalProviderDictationRequest(
  request: HttpServerRequest.HttpServerRequest,
): boolean {
  // A loopback reverse proxy can carry a remote client's traffic. Forwarding headers are not
  // trusted here: a direct local client needs none of them for this opt-in microphone grant.
  if (
    request.headers["x-forwarded-for"] !== undefined ||
    request.headers["forwarded"] !== undefined ||
    request.headers["cf-ray"] !== undefined
  ) {
    return false;
  }
  const source = request.source as
    | {
        readonly remoteAddress?: string | null;
        readonly socket?: { readonly remoteAddress?: string | null };
      }
    | undefined;
  const address = source?.socket?.remoteAddress ?? source?.remoteAddress;
  if (!address) return false;
  const normalized = address
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/^::ffff:/i, "");
  return isLocalLoopbackHost(normalized);
}

/** One socket owns one stream. Audio is processed and acknowledged in arrival order. */
export const runSpeechSocket = Effect.fn("speech.runSocket")(function* (
  socket: Socket.Socket,
  speech: Pick<SpeechService.SpeechService["Service"], "startStream">,
  options: { readonly startProviderStream?: ProviderSpeechStarter | undefined } = {},
) {
  const scope = yield* Scope.Scope;
  const writer = yield* socket.writer;
  const send = (event: SpeechStreamEvent) => writer.write(JSON.stringify(event));
  let stream: SpeechService.SpeechStream | undefined;
  let providerStream: ProviderVoiceTranscriptionStream | undefined;
  let providerTranscript = "";
  let providerRevision = 0;
  let ended = false;
  const fail = Effect.fn("speech.failSocket")(function* (message: string) {
    if (ended) return;
    ended = true;
    yield* send({ type: "error", message });
    yield* writer.write(new Socket.CloseEvent(1008, "Speech stream ended"));
  });
  const forwardProviderEvents = (current: ProviderVoiceTranscriptionStream) =>
    current.events.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (ended) return;
          if (event.type === "delta") {
            providerTranscript += event.text;
            providerRevision++;
            yield* send({
              type: "update",
              revision: providerRevision,
              text: { committed: providerTranscript, tentative: "" },
            });
            return;
          }
          if (event.type === "error") return yield* fail(event.message);
          ended = true;
          yield* send({ type: "finished", text: event.text });
          yield* writer.write(new Socket.CloseEvent(1000));
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logError("provider transcription event failed", { cause }).pipe(
          Effect.andThen(fail("Live transcription failed. Please try recording again.")),
        ),
      ),
      Effect.forkScoped,
    );
  const receive = (data: string | Uint8Array) => {
    if (ended) return Effect.void;
    return Effect.gen(function* () {
      if (typeof data === "string") {
        if (Buffer.byteLength(data, "utf8") > SPEECH_MAX_OPTIONS_BYTES)
          return yield* fail("Invalid speech stream command.");
        const command = yield* decodeCommand(data);
        if (command.type === "start") {
          if (stream || providerStream) return yield* fail("Speech stream already started.");
          stream = yield* speech
            .startStream(command.options, {
              audioEncoding: command.audioEncoding,
              partialText: command.partialText,
            })
            .pipe(Scope.provide(scope));
          yield* send({ type: "ready" });
          return;
        }
        if (command.type === "providerStart") {
          if (stream || providerStream) return yield* fail("Speech stream already started.");
          const startProvider = options.startProviderStream;
          if (!startProvider)
            return yield* fail("Native provider dictation is not available for this connection.");
          providerTranscript = "";
          providerRevision = 0;
          providerStream = yield* startProvider({
            providerInstanceId: command.providerInstanceId,
            language: command.language,
          }).pipe(Scope.provide(scope));
          // Queue deltas until the client has received the ready response.
          yield* send({ type: "ready" });
          yield* forwardProviderEvents(providerStream);
          return;
        }
        if (command.type === "providerFinish") {
          if (!providerStream) return yield* fail("Start provider dictation before finishing.");
          yield* providerStream.stop;
          return;
        }
        if (providerStream) return yield* fail("Finish provider dictation with providerFinish.");
        if (!stream) return yield* fail("Start speech transcription before finishing.");
        const text = yield* stream.finish;
        ended = true;
        yield* send({ type: "finished", text });
        yield* writer.write(new Socket.CloseEvent(1000));
      } else {
        if (data.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES)
          return yield* fail("Speech audio chunk is too large.");
        if (providerStream)
          return yield* fail("Provider-native dictation does not accept T3 audio frames.");
        if (!stream) return yield* fail("Start speech transcription before sending audio.");
        const update = yield* stream.feed(data);
        yield* send({ type: "update", ...update });
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logError("live transcription operation failed", { cause }).pipe(
          Effect.andThen(
            fail(
              isProviderVoiceError(cause)
                ? cause.detail
                : "Live transcription failed. Please try recording again.",
            ),
          ),
        ),
      ),
    );
  };
  const reader = yield* socket.reader;
  // Silence only counts while every received frame has been answered. Provider-native capture
  // sends no audio frames, so its own bounded recording and socket close own the idle lifetime.
  let unanswered = 0;
  const activity = yield* Queue.sliding<void>(1);
  const idle = Effect.gen(function* () {
    let silentPeriods = 0;
    while (true) {
      const heard = yield* Queue.take(activity).pipe(
        Effect.timeoutOption(SPEECH_SOCKET_IDLE_TIMEOUT),
      );
      if (Option.isSome(heard)) {
        silentPeriods = 0;
        continue;
      }
      if (providerStream) {
        if (unanswered === 0) {
          silentPeriods = 0;
          continue;
        }
        if (++silentPeriods >= SPEECH_SOCKET_STALLED_PERIODS) return;
        continue;
      }
      if (unanswered === 0 || ++silentPeriods >= SPEECH_SOCKET_STALLED_PERIODS) return;
    }
  });
  const read = Effect.gen(function* () {
    const pending = yield* Queue.bounded<string | Uint8Array>(2);
    yield* Effect.forever(
      Queue.take(pending).pipe(
        Effect.flatMap(receive),
        Effect.andThen(() => {
          unanswered--;
          return Queue.offer(activity, undefined);
        }),
      ),
    ).pipe(Effect.forkScoped);
    while (true) {
      const frames = yield* reader.pull;
      unanswered += frames.length;
      yield* Queue.offer(activity, undefined);
      yield* Effect.forEach(frames, (frame) => Queue.offer(pending, frame), {
        discard: true,
      });
    }
  });
  yield* Effect.raceFirst(read, idle).pipe(Effect.ignore);
});

export const speechStreamRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const speech = yield* SpeechService.SpeechService;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const config = yield* ServerConfig.ServerConfig;
    return HttpRouter.add(
      "GET",
      SPEECH_STREAM_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const localClient = isLocalProviderDictationRequest(request);
        const startProviderStream: ProviderSpeechStarter = Effect.fn("speech.startProviderStream")(
          function* (input: {
            readonly providerInstanceId: ProviderInstanceId;
            readonly language: string;
          }) {
            if (!localClient) {
              return yield* new ProviderVoiceTranscriptionError({
                detail: "Native dictation requires a client on the provider's machine.",
              });
            }
            const instance = yield* instances.getInstance(input.providerInstanceId);
            if (!instance?.enabled || !instance.voiceTranscription) {
              return yield* new ProviderVoiceTranscriptionError({
                detail: "The selected provider no longer offers native dictation.",
              });
            }
            const snapshot = yield* instance.snapshot.getSnapshot;
            if (!snapshot.installed || snapshot.supportsVoiceTranscription !== true) {
              return yield* new ProviderVoiceTranscriptionError({
                detail: "The selected provider is not installed or no longer offers dictation.",
              });
            }
            return yield* instance.voiceTranscription.start({
              cwd: config.cwd,
              language: input.language,
            });
          },
        );
        const socket = yield* request.upgrade;
        yield* runSpeechSocket(socket, speech, { startProviderStream }).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
