import {
  CloudSpeechError,
  CloudSpeechKeys,
  EnvironmentSpeechPostProcessingRequest,
  EnvironmentSpeechPostProcessingResult,
  EnvironmentSpeechTranscriptionResult,
} from "@t3tools/contracts";
import { route } from "@t3tools/client-runtime/testkit/Wire";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { READY_SPEECH_STATUS, SPEECH_MODEL } from "../fixtures/ServerData.ts";
import type { ServerContext } from "./Context.ts";

/** A reply the fake server refuses, which it answers as a 500. */
export class FakeUnavailable extends Schema.TaggedError<FakeUnavailable>()("FakeUnavailable", {}) {}

export interface VoiceOptions {
  /**
   * What the environment's model hears in each recording; `hello world` unless set. A cloud
   * provider's refusal answers as the server does, with the provider's reason.
   */
  readonly transcribe?: (request: {
    readonly cloudProvider: string | null;
  }) => Effect.Effect<string, FakeUnavailable | CloudSpeechError>;
  /** Each transcript's cleanup; the transcript unchanged unless set. */
  readonly cleanUp?: (
    request: EnvironmentSpeechPostProcessingRequest,
  ) => Effect.Effect<string, FakeUnavailable>;
  /** Which cloud providers hold a key on this environment; none unless set. */
  readonly cloudKeys?: CloudSpeechKeys;
  /** The environment's local model: downloaded and selected unless `missing`. */
  readonly model?: "ready" | "missing";
  /** Each model download, which installs the model once it succeeds; at once unless set. */
  readonly download?: () => Effect.Effect<void, FakeUnavailable>;
}

const encodeCloudKeys = Schema.encodeSync(Schema.toCodecJson(CloudSpeechKeys));
const encodeCloudSpeechError = Schema.encodeSync(Schema.toCodecJson(CloudSpeechError));
const encodeTranscript = Schema.encodeSync(
  Schema.toCodecJson(EnvironmentSpeechTranscriptionResult),
);
const encodeCleanUp = Schema.encodeSync(Schema.toCodecJson(EnvironmentSpeechPostProcessingResult));
const decodeCleanUp = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(EnvironmentSpeechPostProcessingRequest)),
);

/** A refused reply as the environment sends one: a 500. */
const orFailure = <A>(reply: Effect.Effect<A, FakeUnavailable>, respond: (value: A) => Response) =>
  reply.pipe(
    Effect.map(respond),
    Effect.orElseSucceed(() => new Response("unavailable", { status: 500 })),
  );

/** The environment's speech service: its local model, cloud providers, and cleanup. */
export const install = (ctx: ServerContext, options: VoiceOptions = {}) => {
  const transcribe = options.transcribe ?? (() => Effect.succeed("hello world"));
  // Each transcription as the server decodes it: its provider and the samples it heard.
  const transcriptions: Array<{
    readonly cloudProvider: string | null;
    readonly model: string | null;
    readonly samples: Float32Array;
  }> = [];
  const transcribed = (reply: Effect.Effect<string, FakeUnavailable | CloudSpeechError>) =>
    reply.pipe(
      Effect.map((text) => Response.json(encodeTranscript({ text }))),
      Effect.catchTags({
        CloudSpeechError: (error) =>
          Effect.succeed(Response.json(encodeCloudSpeechError(error), { status: 422 })),
        FakeUnavailable: () => Effect.succeed(new Response("unavailable", { status: 500 })),
      }),
    );
  const heard = (bytes: Uint8Array | null) => {
    if (bytes === null) return new Float32Array();
    const { pcm } = decodeSpeechPcmRequest(bytes);
    return pcm instanceof Float32Array
      ? pcm
      : new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
  };
  let modelInstalled = options.model !== "missing";
  const speechModels = () => ({
    models: [
      {
        ...SPEECH_MODEL,
        active: modelInstalled,
        state: modelInstalled ? "installed" : "downloadable",
      },
    ],
  });
  const cleanups: Array<EnvironmentSpeechPostProcessingRequest> = [];
  const voice = {
    statusReads: route(ctx.host, "/api/voice/status", () =>
      Effect.sync(() =>
        Response.json({
          ...READY_SPEECH_STATUS,
          state: modelInstalled ? "ready" : "missing-model",
        }),
      ),
    ),
    prepares: route(ctx.host, "/api/voice/models/prepare", () =>
      Effect.succeed(Response.json({ prepared: true })),
    ),
    modelReads: route(ctx.host, "/api/voice/models", () =>
      Effect.sync(() => Response.json(speechModels())),
    ),
    downloads: route(ctx.host, "/api/voice/models/download", () =>
      orFailure(options.download?.() ?? Effect.void, () => {
        modelInstalled = true;
        return Response.json(speechModels());
      }),
    ),
    transcriptions,
    cleanups,
    cloudKeyReads: route(ctx.host, "/api/voice/cloud/keys", () =>
      Effect.succeed(
        Response.json(encodeCloudKeys(options.cloudKeys ?? { openai: false, xai: false })),
      ),
    ),
  };
  route(ctx.host, "/api/voice/transcribe", ({ bytes }) => {
    transcriptions.push({ cloudProvider: null, model: null, samples: heard(bytes) });
    return transcribed(transcribe({ cloudProvider: null }));
  });
  ctx.host.setHttpPatternHandler(
    "cloud-transcription",
    (pathname) => /^\/api\/voice\/cloud\/[^/]+\/transcribe$/.test(pathname),
    ({ url, bytes }) => {
      const cloudProvider = url.pathname.split("/")[4] ?? null;
      transcriptions.push({
        cloudProvider,
        model: url.searchParams.get("model"),
        samples: heard(bytes),
      });
      return transcribed(transcribe({ cloudProvider }));
    },
  );
  route(ctx.host, "/api/voice/post-process", ({ body }) => {
    const request = decodeCleanUp(body ?? "");
    cleanups.push(request);
    return orFailure(options.cleanUp?.(request) ?? Effect.succeed(request.transcript), (text) =>
      Response.json(encodeCleanUp({ text })),
    );
  });
  return voice;
};

export type FakeVoice = ReturnType<typeof install>;
