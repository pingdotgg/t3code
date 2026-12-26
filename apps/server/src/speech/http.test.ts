import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
// oxlint-disable effecttsgo/global-fetch-in-effect, effecttsgo/node-builtin-import -- real HTTP streaming boundary test.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentInternalError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentVoiceHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  SpeechSynthesisError,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  SPEECH_SYNTHESIS_MAX_TEXT,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import {
  CloudSpeechError,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type EnvironmentSpeechModel,
} from "@t3tools/contracts/speech";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as NetAddress from "effect/net/NetAddress";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SpeechCleanupTagger from "./cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import * as SpeechUploads from "./SpeechUploads.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { speechHttpApiLayer } from "./http.ts";
import * as MathSpeech from "./MathSpeech.ts";
import * as OpenRouterSignIn from "./OpenRouterSignIn.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);
const decodeInternalError = Schema.decodeUnknownEffect(EnvironmentInternalError);

const principalWith = (scopes: ReadonlySet<AuthEnvironmentScope>) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: decodeSessionId("voice-test"),
        subject: "test",
        method: "bearer-access-token",
        scopes,
      }),
    ),
  );
const principal = (...scopes: AuthEnvironmentScope[]) => principalWith(new Set(scopes));

const makeCloudSpeech = (overrides: Partial<CloudSpeech.CloudSpeech["Service"]> = {}) =>
  Layer.succeed(
    CloudSpeech.CloudSpeech,
    CloudSpeech.CloudSpeech.of({
      synthesisModels: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      stream: () => Stream.empty,
      configured: () =>
        Effect.succeed({
          openai: false,
          xai: false,
          openrouter: false,
          elevenlabs: false,
        }),
      models: Effect.succeed([]),
      setKey: () => Effect.void,
      transcribe: () => Effect.succeed(""),
      ...overrides,
    }),
  );

const makeLocalSpeechSynthesis = (
  overrides: Partial<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]> = {},
) =>
  Layer.succeed(
    LocalSpeechSynthesis.LocalSpeechSynthesis,
    LocalSpeechSynthesis.LocalSpeechSynthesis.of({
      catalog: Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      download: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      cancel: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      prepare: () => Effect.void,
      link: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      remove: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      stream: () => Stream.empty,
      wordTiming: Effect.undefined,
      align: () => Effect.succeed([]),
      ...overrides,
    }),
  );

const makeSpeechSynthesisStreams = (
  overrides: Partial<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]> = {},
) =>
  Layer.succeed(
    SpeechSynthesisStreams.SpeechSynthesisStreams,
    SpeechSynthesisStreams.SpeechSynthesisStreams.of({
      start: () => Effect.succeed("stream-token"),
      read: () => Effect.undefined,
      timings: () => Effect.succeed({ words: [], done: true }),
      ...overrides,
    }),
  );

const makeSpeechService = (overrides: Partial<SpeechService.SpeechService["Service"]> = {}) =>
  Layer.succeed(
    SpeechService.SpeechService,
    SpeechService.SpeechService.of({
      status: Effect.succeed({ supported: false as const, reason: "test" }),
      prepareModel: Effect.void,
      unloadModel: () => Effect.void,
      models: () => Effect.succeed({ models: [] }),
      downloadModel: () => Effect.succeed({ models: [], cancelled: false }),
      linkModels: () => Effect.succeed({ models: [] }),
      selectModel: () => Effect.succeed({ models: [] }),
      cancelDownload: () => Effect.succeed({ models: [] }),
      updateAcceleration: () => Effect.succeed({ supported: false as const, reason: "test" }),
      updateModelUnloadTimeout: () => Effect.succeed({ supported: false as const, reason: "test" }),
      transcribe: () => Effect.succeed(""),
      startStream: () => Effect.die("not used"),
      removeModel: () => Effect.succeed({ models: [] }),
      ...overrides,
    }),
  );

const serverConfigLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-speech-http-" });
const serverSettingsLayer = ServerSettings.ServerSettingsService.layerTest();
const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const sourceControlRegistryLayer = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders([]),
).pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(TestSourceControlHost.layer()),
  Layer.provide(serverSettingsLayer),
  Layer.provide(serverConfigLayer),
  Layer.provide(nodeLayer),
);
const baseDependencies = Layer.mergeAll(
  ProviderRegistry.layerEmpty,
  serverSettingsLayer,
  MathSpeech.layer,
  ServerEnvironment.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(serverSettingsLayer),
    Layer.provide(serverConfigLayer),
    Layer.provide(nodeLayer),
  ),
  TextGeneration.layer.pipe(
    Layer.provide(ProviderInstanceRegistry.layerEmpty),
    Layer.provide(sourceControlRegistryLayer),
    Layer.provide(ProviderInstallationGate.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(serverSettingsLayer),
    Layer.provide(nodeLayer),
  ),
);

const makeVoiceRoutes = (options: {
  readonly auth: Layer.Layer<EnvironmentAuthenticatedAuth>;
  readonly cloud?: Partial<CloudSpeech.CloudSpeech["Service"]>;
  readonly local?: Partial<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]>;
  readonly streams?: Partial<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]>;
  readonly speech?: Partial<SpeechService.SpeechService["Service"]>;
  readonly speechLayer?: Layer.Layer<SpeechService.SpeechService>;
  readonly uploads?: Layer.Layer<SpeechUploads.SpeechUploads>;
}) => {
  const cloudLayer = makeCloudSpeech(options.cloud);
  return HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
    Layer.provide(speechHttpApiLayer),
    Layer.provide(
      OpenRouterSignIn.layer.pipe(
        Layer.provide(cloudLayer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    Layer.provide(cloudLayer),
    Layer.provide(makeLocalSpeechSynthesis(options.local)),
    Layer.provide(makeSpeechSynthesisStreams(options.streams)),
    Layer.provide(options.speechLayer ?? makeSpeechService(options.speech)),
    Layer.provide(options.uploads ?? SpeechUploads.layer),
    Layer.provide(options.auth),
    Layer.provide(baseDependencies),
  );
};

effectIt.effect.each([false, true])(
  "guards speech generation and model discovery with operate scope (%s)",
  (allowed) =>
    Effect.gen(function* () {
      const start = vi.fn<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]["start"]>(() =>
        Effect.succeed("stream-token"),
      );
      const synthesisModels = vi.fn(() => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG));
      const local = {
        download: vi.fn(() => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG)),
        wordTiming: Effect.succeed({ state: "downloadable" as const, size: 205 }),
      };
      const { handler, dispose } = HttpRouter.toWebHandler(
        makeVoiceRoutes({
          auth: principal(allowed ? AuthOrchestrationOperateScope : AuthSettingsWriteScope),
          cloud: { synthesisModels },
          local,
          streams: { start },
        }).pipe(Layer.provide(HttpServer.layerServices), Layer.provide(NodeServices.layer)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const payload = {
        text: "Hello.",
        model: "speech",
        voice: "reader",
        speed: 1,
        language: "auto",
      };
      const call = (text: string, provider = "xai") =>
        Effect.promise(() =>
          handler(
            new Request(`http://localhost/api/voice/synthesis/${provider}/stream`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...payload, text }),
            }),
            context,
          ),
        );
      const response = yield* call(payload.text);
      const catalog = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/synthesis/xai/models"), context),
      );
      expect(response.status).toBe(allowed ? 200 : 403);
      expect(catalog.status).toBe(allowed ? 200 : 403);
      // A provider without word timings offers the model that times them.
      if (allowed)
        expect(
          (yield* Effect.promise(() => catalog.json() as Promise<SpeechSynthesisCatalog>))
            .wordTimingModel,
        ).toEqual({
          state: "downloadable",
          size: 205,
        });
      // Installing a local model downloads hundreds of megabytes, so it needs settings access.
      const install = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/synthesis/local/models/download", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: "supertonic-3" }),
          }),
          context,
        ),
      );
      expect(install.status).toBe(allowed ? 403 : 200);
      expect(local.download).toHaveBeenCalledTimes(allowed ? 0 : 1);
      expect((yield* call(payload.text, "local")).status).toBe(allowed ? 200 : 403);
      expect(start).toHaveBeenCalledTimes(allowed ? 2 : 0);
      if (allowed) {
        expect(yield* Effect.promise(() => response.json())).toEqual({ token: "stream-token" });
        expect(start).toHaveBeenCalledWith("xai", payload);
        expect(start).toHaveBeenCalledWith("local", payload);
        expect((yield* call("a".repeat(SPEECH_SYNTHESIS_MAX_TEXT + 1))).status).toBe(400);
        expect(start).toHaveBeenCalledTimes(2);
        start.mockReturnValueOnce(
          Effect.fail(
            new SpeechSynthesisError({
              provider: "xai",
              reason: "unavailable",
              cause: new Error("private provider diagnostic"),
            }),
          ),
        );
        const failure = yield* call(payload.text);
        expect(failure.status).toBe(422);
        const body = yield* Effect.promise(() => failure.json());
        expect(body).toMatchObject({ provider: "xai", reason: "unavailable" });
        expect(body).not.toHaveProperty("cause");
        expect(JSON.stringify(body)).not.toContain("private provider diagnostic");
      } else {
        expect(synthesisModels).not.toHaveBeenCalled();
      }
    }).pipe(Effect.scoped),
);

effectIt.live("reports how much of a named upload has arrived while it is still being sent", () =>
  Effect.gen(function* () {
    const transcribe = vi.fn(() => Effect.succeed("transcript"));
    const uploads = yield* SpeechUploads.make;
    const routes = makeVoiceRoutes({
      auth: principal(AuthOrchestrationOperateScope),
      speech: { transcribe },
      uploads: Layer.succeed(SpeechUploads.SpeechUploads, uploads),
    });
    yield* Effect.gen(function* () {
      yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const address = (yield* HttpServer.HttpServer).address as NetAddress.InetAddress;
      const audio = new Uint8Array(400_000).map((_, index) => index % 251);
      const body = encodeSpeechPcmRequest({ s16le: audio }, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      const halfArrived = yield* Deferred.make<void>();
      const shares: number[] = [];
      // Follows before the upload exists, as a client does.
      const follow = yield* uploads.progress("upload-1").pipe(
        Stream.runForEach((share) => {
          shares.push(share);
          return share === 0.5 ? Deferred.succeed(halfArrived, undefined) : Effect.void;
        }),
        Effect.forkScoped({ startImmediately: true }),
      );
      const request = NodeHttp.request({
        host: "127.0.0.1",
        port: address.port,
        path: "/api/voice/transcribe?uploadId=upload-1",
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": body.byteLength,
        },
      });
      const answered = yield* Effect.callback<number>((resume) => {
        request.once("response", (response) => {
          response.resume();
          resume(Effect.succeed(response.statusCode ?? 0));
        });
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      const half = Math.ceil(body.byteLength / 2);
      request.write(body.subarray(0, half));
      yield* Deferred.await(halfArrived);
      expect(transcribe).not.toHaveBeenCalled();
      request.end(body.subarray(half));
      const status = yield* Fiber.join(answered);
      yield* Fiber.join(follow);
      expect(status).toBe(200);
      expect(shares.at(-1)).toBe(1);
      expect(shares.length).toBeLessThanOrEqual(21);
      expect(transcribe).toHaveBeenCalledWith(audio, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, "pcm16");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
  }),
);

effectIt.live("transcribes chunked audio longer than five minutes", () =>
  Effect.gen(function* () {
    const transcribe = vi.fn(() => Effect.succeed("transcript"));
    const routes = makeVoiceRoutes({
      auth: principal(AuthOrchestrationOperateScope),
      speech: {
        unloadModel: () => Effect.die("Settings write scope is required"),
        transcribe,
      },
    });
    yield* Effect.gen(function* () {
      yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
      const url = `http://${host}:${address.port}/api/voice/transcribe`;
      const select = yield* Effect.promise(() =>
        fetch(new URL("models/select", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: "test" }),
        }),
      );
      expect(select.status).toBe(403);
      const unload = yield* Effect.promise(() =>
        fetch(new URL("models/unload", url), { method: "POST" }),
      );
      expect(unload.status).toBe(403);
      const changeKey = yield* Effect.promise(() =>
        fetch(new URL("cloud/xai/key", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "fixture" }),
        }),
      );
      expect(changeKey.status).toBe(403);
      const pcm = new Uint8Array(new Float32Array(16_000 * 6 * 60).buffer);
      const body = encodeSpeechPcmRequest(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      const response = yield* Effect.promise(() =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(body.subarray(0, body.length / 2));
              controller.enqueue(body.subarray(body.length / 2));
              controller.close();
            },
          }),
          duplex: "half",
        }),
      );
      expect(response.status).toBe(200);
      expect(transcribe).toHaveBeenCalledWith(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, "float32");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
  }),
);

effectIt.effect(
  "keeps keys write-only and returns provider failures without an auth challenge",
  () =>
    Effect.gen(function* () {
      let stored = false;
      const reference = { provider: "work", reference: "op://Work/Voice/key" };
      const scopes = new Set<AuthEnvironmentScope>([
        AuthOrchestrationOperateScope,
        AuthSettingsWriteScope,
      ]);
      const configured = vi.fn();
      const save = vi.fn();
      const transcribe = vi.fn();
      const linkSynthesis = vi.fn();
      const linkedModel: EnvironmentSpeechModel = {
        id: "fixture/model",
        name: "Fixture",
        description: "",
        size: 1,
        languages: ["en"],
        accuracy: 0,
        speed: 0,
        recommended: false,
        supportsStreaming: false,
        supportsLanguageDetection: false,
        supportsTranslation: false,
        active: true,
        state: "installed",
        linkedFrom: "/home/someone/models/fixture.gguf",
      };
      const { handler, dispose } = HttpRouter.toWebHandler(
        makeVoiceRoutes({
          auth: principalWith(scopes),
          cloud: {
            configured: (warm) =>
              Effect.sync(() => {
                configured(warm);
                return { openai: stored, xai: false };
              }),
            models: Effect.succeed([{ id: "acme/transcribe-1", name: "Acme Transcribe" }]),
            setKey: (provider, key) =>
              Effect.sync(() => {
                save(provider, key);
                stored =
                  provider === "openai" &&
                  Redacted.isRedacted(key) &&
                  Redacted.value(key) === "fixture";
              }),
            transcribe: (provider, bytes, _options, model, encoding) => {
              transcribe(provider, model, encoding, bytes);
              return Effect.fail(
                new CloudSpeechError({
                  provider,
                  reason: "rejected-key",
                  cause: new Error("Provider diagnostic containing a fixture credential"),
                }),
              );
            },
          },
          local: {
            catalog: Effect.succeed({
              ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
              models: [
                {
                  id: "fixture-voice",
                  name: "Fixture voice",
                  voices: [],
                  install: {
                    state: "installed",
                    size: 1,
                    linkedFrom: "/home/someone/models/voice.gguf",
                  },
                },
              ],
            }),
            link: (source) => {
              linkSynthesis(source);
              return Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG);
            },
          },
          speech: {
            models: () => Effect.succeed({ models: [linkedModel] }),
            downloadModel: () => Effect.succeed({ models: [linkedModel], cancelled: true }),
          },
        }).pipe(Layer.provide(HttpServer.layerServices), Layer.provide(NodeServices.layer)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const call = (path: string, init?: RequestInit) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost/api/voice/cloud/${path}`, init), context),
        );
      const saved = yield* call("openai/key", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "fixture" }),
      });
      expect(saved.status).toBe(204);
      expect(yield* Effect.promise(() => saved.text())).toBe("");
      const keys = yield* call("keys");
      expect(yield* Effect.promise(() => keys.json())).toEqual({
        openai: true,
        xai: false,
      });
      expect(configured).toHaveBeenLastCalledWith(undefined);
      const warmKeys = yield* call("keys?warm=openrouter");
      expect(warmKeys.status).toBe(200);
      expect(configured).toHaveBeenLastCalledWith("openrouter");
      const setReference = (key: unknown) =>
        call("xai/key", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key }),
        });
      // A reference needs the scope that saving it through settings would.
      const refused = yield* setReference(reference);
      expect(refused.status).toBe(403);
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
      expect(save).toHaveBeenCalledTimes(1);
      scopes.add(AuthProvidersManageScope);
      expect((yield* setReference(reference)).status).toBe(204);
      expect(save).toHaveBeenLastCalledWith("xai", reference);
      expect((yield* setReference(reference.reference)).status).toBe(400);
      expect(save).toHaveBeenCalledTimes(2);
      const failed = yield* call("openai/transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      expect(failed.status).toBe(422);
      expect(yield* Effect.promise(() => failed.json())).toEqual({
        _tag: "CloudSpeechError",
        provider: "openai",
        reason: "rejected-key",
      });
      expect(transcribe).toHaveBeenLastCalledWith(
        "openai",
        undefined,
        "float32",
        new Uint8Array(4),
      );
      const recording = new TextEncoder().encode("....ftypM4A ...");
      const compressed = encodeSpeechPcmRequest(recording, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      const header = new DataView(compressed.buffer);
      header.setUint32(0, header.getUint32(0, true) + 0x4000_0000, true);
      const sendRecording = () =>
        call("openai/transcribe", {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: compressed,
        });
      expect((yield* sendRecording()).status).toBe(422);
      expect(transcribe).toHaveBeenLastCalledWith("openai", undefined, "m4a", recording);
      compressed.fill(0, -recording.length);
      expect((yield* sendRecording()).status).toBe(400);
      expect(transcribe).toHaveBeenCalledTimes(2);
      const catalog = yield* call("openrouter/models");
      expect(yield* Effect.promise(() => catalog.json())).toEqual({
        models: [{ id: "acme/transcribe-1", name: "Acme Transcribe" }],
      });
      const audio = {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      };
      expect((yield* call("openrouter/transcribe?model=openrouter%2Fauto", audio)).status).toBe(
        400,
      );
      expect((yield* call("openrouter/transcribe?model=acme%2Ftranscribe-1", audio)).status).toBe(
        422,
      );
      expect(transcribe).toHaveBeenLastCalledWith(
        "openrouter",
        "acme/transcribe-1",
        "float32",
        new Uint8Array(4),
      );
      // Naming a path on the environment needs filesystem access, not only settings access.
      const linkSynthesisModel = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/synthesis/local/models/link", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "/models" }),
          }),
          context,
        ),
      );
      expect(linkSynthesisModel.status).toBe(403);
      expect(linkSynthesis).not.toHaveBeenCalled();
      const synthesisModels = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/synthesis/local/models"), context),
      );
      expect(yield* Effect.promise(() => synthesisModels.text())).not.toContain("/home/someone");
      const link = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/models/link", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "/models" }),
          }),
          context,
        ),
      );
      expect(link.status).toBe(403);
      const listed = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/models"), context),
      );
      expect(yield* Effect.promise(() => listed.text())).not.toContain("/home/someone");
      const downloaded = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/models/download", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: linkedModel.id }),
          }),
          context,
        ),
      );
      expect(downloaded.status).toBe(200);
      const { linkedFrom: _, ...publicModel } = linkedModel;
      expect(yield* Effect.promise(() => downloaded.json())).toEqual({
        models: [publicModel],
        cancelled: true,
      });
    }),
);

effectIt.effect.each([
  {
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    error: new SpeechService.SpeechBusyError({ operation: "transcription" }),
    reason: "speech_busy",
  },
  {
    error: new SpeechService.SpeechModelUnmatchedError({ source: "/models/other.gguf" }),
    reason: "speech_model_unmatched",
  },
])("returns a typed client error for $reason instead of HTTP 500", ({ error, reason }) =>
  Effect.gen(function* () {
    // Only authentication and the native service are replaced; exercise the actual HTTP handlers and codecs.
    const transcribe = vi.fn(() => Effect.fail(error));
    const { handler, dispose } = HttpRouter.toWebHandler(
      makeVoiceRoutes({
        auth: principal(AuthOrchestrationOperateScope),
        speech: { transcribe },
      }).pipe(Layer.provide(HttpServer.layerServices), Layer.provide(NodeServices.layer)),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const request = new Request("http://localhost/api/voice/transcribe", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: encodeSpeechPcmRequest(new Uint8Array(3), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
    });
    const context = yield* Layer.build(NodeServices.layer);
    const response = yield* Effect.promise(() => handler(request, context));
    expect(transcribe).toHaveBeenCalledWith(
      new Uint8Array(3),
      DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      "float32",
    );
    expect(response.status).toBe(400);
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      code: "invalid_request",
      reason,
    });
  }),
);

effectIt.effect(
  "surfaces safe download failure detail on /api/voice/models/download and omits raw defects",
  () =>
    Effect.gen(function* () {
      const tlsCause = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: HttpClientRequest.get("https://huggingface.co/secret-org/model?token=secret"),
          cause: new TypeError("fetch failed", {
            cause: Object.assign(new Error("self signed certificate in certificate chain"), {
              code: "SELF_SIGNED_CERT_IN_CHAIN",
            }),
          }),
        }),
      });
      let nextFailure: "tls" | "defect" = "tls";
      const speechLayer = SpeechService.layer.pipe(
        Layer.provide(
          Layer.succeed(
            SpeechModelStore.SpeechModelStore,
            SpeechModelStore.SpeechModelStore.of({
              isReady: () => Effect.succeed(false),
              installedPath: () => Effect.undefined,
              download: () =>
                nextFailure === "tls"
                  ? Effect.fail(tlsCause)
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "writeFile",
                        cause: new Error("raw /secret/path defect"),
                      }),
                    ),
              link: () => Effect.succeed([]),
              linkedFrom: () => Effect.undefined,
              remove: () => Effect.void,
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            SpeechCleanupTagger.SpeechCleanupTagger,
            SpeechCleanupTagger.SpeechCleanupTagger.of({
              clean: () => Effect.undefined,
              release: Effect.void,
            }),
          ),
        ),
        Layer.provide(serverSettingsLayer),
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        makeVoiceRoutes({
          auth: principal(AuthSettingsWriteScope),
          speechLayer,
        }).pipe(Layer.provide(HttpServer.layerServices), Layer.provide(NodeServices.layer)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const post = () =>
        Effect.promise(() =>
          handler(
            new Request("http://localhost/api/voice/models/download", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ modelId: "handy-computer/parakeet-unified-en-0.6b-gguf" }),
            }),
            context,
          ),
        );

      const tlsResponse = yield* post();
      expect(tlsResponse.status).toBe(500);
      const tlsDecoded = yield* decodeInternalError(
        yield* Effect.promise(() => tlsResponse.json()),
      );
      expect(tlsDecoded.detail).toContain("SELF_SIGNED_CERT_IN_CHAIN");
      expect(tlsDecoded.detail).toContain("NODE_USE_SYSTEM_CA=1");
      expect(tlsDecoded.detail).toContain("NODE_EXTRA_CA_CERTS");
      expect(tlsDecoded.detail).not.toContain("token=secret");
      expect(tlsDecoded.message).toBe(tlsDecoded.detail);

      nextFailure = "defect";
      const rawResponse = yield* post();
      expect(rawResponse.status).toBe(500);
      const rawDecoded = yield* decodeInternalError(
        yield* Effect.promise(() => rawResponse.json()),
      );
      expect(rawDecoded.detail).toBeUndefined();
      expect(rawDecoded.message).toBe(
        "The environment failed to answer this request (internal_error).",
      );
    }),
);
