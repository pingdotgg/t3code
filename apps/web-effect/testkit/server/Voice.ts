import {
  CloudSpeechError,
  CloudSpeechKeys,
  EnvironmentSpeechPostProcessingRequest,
  EnvironmentSpeechPostProcessingResult,
  EnvironmentSpeechTranscriptionResult,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  SpeechSynthesisCatalog,
} from "@t3tools/contracts";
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
  /** Models the catalog offers to download beside the base one; none unless set. */
  readonly moreModels?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** Read-aloud's models by synthesis provider; none unless set. */
  readonly synthesis?: Readonly<Record<string, SpeechSynthesisCatalog>>;
  /** Read-aloud model changes are refused as the engine is busy with another. */
  readonly synthesisBusy?: boolean;
  /** Each model download, which installs the model once it succeeds; at once unless set. */
  readonly download?: () => Effect.Effect<void, FakeUnavailable>;
}

const encodeSynthesisCatalog = Schema.encodeSync(Schema.toCodecJson(SpeechSynthesisCatalog));
const decodeModelRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ modelId: Schema.String })),
);
const decodeKeyWrite = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ key: Schema.NullOr(Schema.Unknown) })),
);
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
  const catalog = [
    SPEECH_MODEL,
    ...(options.moreModels ?? []).map((model) => ({ ...SPEECH_MODEL, ...model })),
  ];
  const installed = new Set(options.model === "missing" ? [] : [SPEECH_MODEL.id]);
  let activeId: string | null = options.model === "missing" ? null : SPEECH_MODEL.id;
  let loadState: "loaded" | "unloaded" = "loaded";
  const speechModels = () => ({
    models: catalog.map((model) => ({
      ...model,
      active: model.id === activeId,
      state: installed.has(model.id) ? "installed" : "downloadable",
    })),
  });
  const modelIdOf = (body: string | null) => decodeModelRequest(body ?? "").modelId;
  const cleanups: Array<EnvironmentSpeechPostProcessingRequest> = [];
  let cloudKeys: CloudSpeechKeys = options.cloudKeys ?? { openai: false, xai: false };
  const voice = {
    statusReads: ctx.route("/api/voice/status", () =>
      Effect.sync(() =>
        Response.json({
          ...READY_SPEECH_STATUS,
          ...(activeId === null
            ? { state: "missing-model" }
            : { modelId: activeId, model: catalog.find((m) => m.id === activeId)?.name }),
          modelLoadState: loadState,
        }),
      ),
    ),
    prepares: ctx.route("/api/voice/models/prepare", () =>
      Effect.succeed(Response.json({ prepared: true })),
    ),
    modelReads: ctx.route("/api/voice/models", () =>
      Effect.sync(() => Response.json(speechModels())),
    ),
    downloads: ctx.route("/api/voice/models/download", ({ body }) =>
      orFailure(options.download?.() ?? Effect.void, () => {
        const modelId = modelIdOf(body);
        installed.add(modelId);
        // The first model installed is the one in use, as the server picks it.
        activeId = activeId ?? modelId;
        return Response.json(speechModels());
      }),
    ),
    selections: ctx.route("/api/voice/models/select", ({ body }) =>
      Effect.sync(() => {
        activeId = modelIdOf(body);
        return new Response(null, { status: 204 });
      }),
    ),
    unloads: ctx.route("/api/voice/models/unload", () =>
      Effect.sync(() => {
        loadState = "unloaded";
        return new Response(null, { status: 204 });
      }),
    ),
    transcriptions,
    cleanups,
    cloudKeyReads: ctx.route("/api/voice/cloud/keys", () =>
      Effect.succeed(Response.json(encodeCloudKeys(cloudKeys))),
    ),
    // A key saved or cleared for a provider, which the keys read then reports.
    cloudKeyWrites: ctx.route("/api/voice/cloud/:provider/key", ({ body, params }) => {
      const { key } = decodeKeyWrite(body ?? "");
      cloudKeys = { ...cloudKeys, [params.provider ?? ""]: key !== null };
      return Effect.succeed(new Response(null, { status: 204 }));
    }),
  };
  let synthesis = options.synthesis ?? {};
  const catalogOf = (provider: string) => synthesis[provider] ?? EMPTY_SPEECH_SYNTHESIS_CATALOG;
  ctx.route("/api/voice/synthesis/:provider/models", ({ params }) =>
    Effect.succeed(Response.json(encodeSynthesisCatalog(catalogOf(params.provider ?? "")))),
  );
  const synthesisDownloads = ctx.route("/api/voice/synthesis/local/models/download", ({ body }) => {
    if (options.synthesisBusy === true) {
      return Effect.succeed(
        Response.json(
          {
            _tag: "EnvironmentRequestInvalidError",
            code: "invalid_request",
            reason: "speech_busy",
            traceId: "trace-busy",
          },
          { status: 400 },
        ),
      );
    }
    const modelId = modelIdOf(body);
    const local = catalogOf("local");
    synthesis = {
      ...synthesis,
      local: {
        ...local,
        models: local.models.map((model) => {
          const install = model.install;
          return model.id === modelId && install !== undefined
            ? { ...model, install: { ...install, state: "installed" as const } }
            : model;
        }),
      },
    };
    return Effect.succeed(Response.json(encodeSynthesisCatalog(synthesis.local!)));
  });
  // OpenRouter's transcription models, which its picker lists.
  ctx.route("/api/voice/cloud/openrouter/models", () =>
    Effect.succeed(Response.json({ models: [{ id: "openai/whisper-1", name: "Whisper" }] })),
  );
  ctx.route("/api/voice/transcribe", ({ bytes }) => {
    transcriptions.push({ cloudProvider: null, model: null, samples: heard(bytes) });
    return transcribed(transcribe({ cloudProvider: null }));
  });
  ctx.route(
    "/api/voice/cloud/:provider/transcribe",
    ({ url, bytes, params: { provider = "" } }) => {
      transcriptions.push({
        cloudProvider: provider,
        model: url.searchParams.get("model"),
        samples: heard(bytes),
      });
      return transcribed(transcribe({ cloudProvider: provider }));
    },
  );
  ctx.route("/api/voice/post-process", ({ body }) => {
    const request = decodeCleanUp(body ?? "");
    cleanups.push(request);
    return orFailure(options.cleanUp?.(request) ?? Effect.succeed(request.transcript), (text) =>
      Response.json(encodeCleanUp({ text })),
    );
  });
  return { ...voice, synthesisDownloads };
};

export type FakeVoice = ReturnType<typeof install>;
