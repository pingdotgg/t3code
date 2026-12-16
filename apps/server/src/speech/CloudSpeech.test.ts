import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, SecretProviderId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";

// ElevenLabs takes its key in its own header; the others take a bearer token.
const sentKey = (init: RequestInit | undefined) => {
  const headers = new Headers(init?.headers);
  return headers.get("xi-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "");
};

it.effect.each(["openai", "xai", "elevenlabs"] as const)(
  "sends only to %s using its own saved key",
  (provider) =>
    Effect.gen(function* () {
      const reference = {
        provider: SecretProviderId.make("work"),
        reference: "op://Work/Voice/key",
      };
      let resolved: string | undefined;
      let cached: string | undefined;
      const read = vi.fn(() => Effect.sync(() => [(cached ??= resolved)]));
      const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: "hello" }));
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(NodeServices.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
            Layer.provide(
              Layer.succeed(
                SecretResolver.SecretResolver,
                SecretResolver.SecretResolver.of({
                  read,
                  label: () => Effect.succeed("Work"),
                  invalidate: () =>
                    Effect.sync(() => {
                      cached = undefined;
                    }),
                }),
              ),
            ),
          ),
        ),
      );
      // A full dictionary plus a hint still stays within xAI's 100-term limit.
      const words = Array.from({ length: 99 }, (_, index) => `word${index}`);
      // OpenAI and ElevenLabs reject this hint, so it must not take one of their 100 slots.
      const rejected = "<one two three four five six>";
      const transcribe = (pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer)) =>
        service
          .transcribe(provider, pcm, {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "en",
            speechCustomWords: ["T3 Code", ...words].map((term) => ({ term, aliases: [] })),
            speechHints: ["Server", "T3 Code", rejected],
          })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      yield* service.setKey(provider === "openai" ? "xai" : "openai", Redacted.make("other"));
      expect((yield* Effect.flip(transcribe()))._tag).toBe("CloudSpeechError");
      yield* service.setKey(provider, Redacted.make("chosen"));
      expect(yield* service.configured()).toEqual({
        codex: expect.any(Boolean),
        openai: true,
        xai: provider !== "elevenlabs",
        openrouter: false,
        elevenlabs: provider === "elevenlabs",
      });
      yield* Effect.flip(transcribe(new Uint8Array(3)));
      expect(upstream).not.toHaveBeenCalled();
      expect(yield* transcribe()).toBe("hello");
      const [url, init] = upstream.mock.calls[0]!;
      expect(String(url)).toBe(
        {
          openai: "https://api.openai.com/v1/audio/transcriptions",
          xai: "https://api.x.ai/v1/stt",
          elevenlabs: "https://api.elevenlabs.io/v1/speech-to-text",
        }[provider],
      );
      expect(init?.redirect).toBe("error");
      expect(sentKey(init)).toBe("chosen");
      if (provider === "elevenlabs")
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
      const form = init?.body as FormData;
      const fields = {
        openai: { model: "model", keyterms: "keywords[]", language: "languages[]" },
        xai: { model: "model", keyterms: "keyterm", language: "language" },
        elevenlabs: { model: "model_id", keyterms: "keyterms", language: "language_code" },
      }[provider];
      expect(form.get(fields.model)).toBe(
        { openai: "gpt-transcribe", xai: "grok-voice-transcribe-2.0", elevenlabs: "scribe_v3" }[
          provider
        ],
      );
      expect(form.getAll(fields.keyterms)).toEqual(
        provider === "xai"
          ? ["Server", "T3 Code", rejected, ...words.slice(0, 97)]
          : ["Server", "T3 Code", ...words.slice(0, 98)],
      );
      expect(form.get(fields.language)).toBe("en");
      expect([...form.keys()].at(-1)).toBe("file");
      const wav = new DataView(
        yield* Effect.promise(() => (form.get("file") as Blob).arrayBuffer()),
      );
      expect(wav.getUint32(24, true)).toBe(16_000);
      expect(wav.getInt16(46, true)).toBe(16384);
      upstream.mockResolvedValueOnce(
        new Response("sensitive upstream diagnostic", { status: 401 }),
      );
      expect(yield* Effect.flip(transcribe())).toMatchObject({ provider, reason: "rejected-key" });
      yield* service.setKey(provider, null);
      expect((yield* service.configured())[provider]).toBe(false);
      yield* Effect.flip(transcribe());
      expect(upstream).toHaveBeenCalledTimes(2);
      yield* service.setKey(provider, reference);
      expect((yield* service.configured())[provider]).toBe(true);
      expect(read).not.toHaveBeenCalled();
      resolved = "resolved-fixture";
      expect(yield* transcribe()).toBe("hello");
      expect(read).toHaveBeenCalledWith([reference]);
      expect(sentKey(upstream.mock.calls[2]?.[1])).toBe("resolved-fixture");
      resolved = undefined;
      expect(yield* Effect.flip(transcribe())).toMatchObject({
        provider,
        reason: "unreadable-key",
      });
      expect(upstream).toHaveBeenCalledTimes(3);
      yield* service.setKey(provider, Redacted.make("chosen"));
      const original = new TextEncoder().encode("....ftypM4A ...");
      yield* service
        .transcribe(provider, original, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, undefined, "m4a")
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      const file = (upstream.mock.calls.at(-1)![1]!.body as FormData).get("file") as File;
      expect(file.name).toBe("dictation.m4a");
      expect(file.type).toBe("audio/mp4");
      expect(new Uint8Array(yield* Effect.promise(() => file.arrayBuffer()))).toEqual(original);
    }),
);

it.effect.each([
  {
    provider: "xai",
    window: "between pieces",
    text: "Read this sentence aloud. ".repeat(200),
    model: "",
    uploads: 1,
  },
  // An empty voice makes OpenRouter's request builder fetch the catalog for a default.
  {
    provider: "openrouter",
    window: "while the request is built",
    text: "Read this reply.",
    model: "acme/voice",
    uploads: 0,
  },
] as const)(
  "stops a reply when its vault-backed key locks $window",
  ({ provider, text, model, uploads }) =>
    Effect.gen(function* () {
      const reference = {
        provider: SecretProviderId.make("work"),
        reference: "op://Work/Voice/key",
      };
      let secret: string | undefined = "vault-key";
      const upstream = vi.fn<typeof fetch>(async (input) => {
        secret = undefined;
        return new URL(String(input)).pathname.endsWith("/models")
          ? Response.json({ data: [{ id: "acme/voice", supported_voices: ["reader"] }] })
          : new Response(Uint8Array.of(0xff, 0xfb), { headers: { "content-type": "audio/mpeg" } });
      });
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(NodeServices.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
            Layer.provide(
              Layer.succeed(
                SecretResolver.SecretResolver,
                SecretResolver.SecretResolver.of({
                  read: () => Effect.sync(() => [secret]),
                  label: () => Effect.succeed("Work"),
                  invalidate: () => Effect.void,
                }),
              ),
            ),
          ),
        ),
      );
      yield* service.setKey(provider, reference);
      const failure = yield* service
        .stream(provider, { text, model, voice: "", speed: 1, language: "en" })
        .pipe(Stream.runDrain, Effect.flip, Effect.provideService(FetchHttpClient.Fetch, upstream));
      expect(failure).toMatchObject({ reason: "unreadable-key" });
      expect(
        upstream.mock.calls.filter(([url]) => !new URL(String(url)).pathname.endsWith("/models")),
      ).toHaveLength(uploads);
    }),
);

it.effect("splits CJK replies into pieces of at most 1,000 characters", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(
      async () =>
        new Response(Uint8Array.of(0xff, 0xfb), { headers: { "content-type": "audio/mpeg" } }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    yield* service.setKey("xai", Redacted.make("speech-key"));
    yield* service
      .stream("xai", {
        text: "読み上げのテストです。".repeat(250),
        model: "grok-tts",
        voice: "",
        speed: 1,
        language: "ja",
      })
      .pipe(Stream.runDrain, Effect.provideService(FetchHttpClient.Fetch, upstream));
    const inputs = upstream.mock.calls.map(
      ([, init]) => (JSON.parse(String(init?.body)) as { text: string }).text,
    );
    expect(inputs.length).toBeGreaterThan(1);
    expect(inputs.every((input) => input.length <= 1000)).toBe(true);
  }),
);

it.effect("uploads to OpenRouter only for a listed exact model, as zero-retention JSON WAV", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname.endsWith("/models")
        ? Response.json({ data: [{ id: "acme/transcribe-1" }, { id: "acme/transcribe-2" }] })
        : Response.json({ text: "hello" }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    const uploads = () =>
      upstream.mock.calls.filter(([url]) => String(url).endsWith("/audio/transcriptions"));
    const transcribe = (model: string | undefined) =>
      service
        .transcribe(
          "openrouter",
          new Uint8Array(new Float32Array([0, 0.5]).buffer),
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service.setKey("openrouter", Redacted.make("router-key"));
    expect(yield* Effect.flip(transcribe(undefined))).toMatchObject({ provider: "openrouter" });
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(yield* Effect.flip(transcribe("acme/transcribe-2"))).toMatchObject({
      reason: "unavailable",
    });
    expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
      provider: "openrouter",
    });
    expect(uploads()).toEqual([]);
    expect(yield* transcribe("acme/transcribe-2")).toBe("hello");
    const [[url, init]] = uploads() as [[URL, RequestInit]];
    expect(new URL(String(upstream.mock.calls[0]![0])).searchParams.get("zdr")).toBe("true");
    expect(String(url)).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer router-key");
    expect(headers.get("content-type")).toContain("application/json");
    const body = JSON.parse(yield* Effect.promise(() => new Response(init.body).text())) as {
      model: string;
      models?: unknown;
      provider: { zdr: boolean };
      input_audio: { format: string; data: string };
    };
    expect(body).toMatchObject({
      model: "acme/transcribe-2",
      provider: { zdr: true },
      input_audio: { format: "wav" },
    });
    expect(body.models).toBeUndefined();
    const wav = Buffer.from(body.input_audio.data, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readInt16LE(46)).toBe(16384);
  }),
);

it.effect("keeps what the provider said on a failed transcription, for the server trace", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    yield* service.setKey("openai", Redacted.make("openai-key"));
    const failure = Effect.flip(
      service
        .transcribe("openai", new Uint8Array(new Float32Array([0, 0.5]).buffer), {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    upstream.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect((yield* failure).cause).toBeDefined();
    upstream.mockResolvedValueOnce(new Response("upstream overloaded", { status: 500 }));
    expect((yield* failure).cause).toBeDefined();
    upstream.mockResolvedValueOnce(Response.json({ transcript: "hello" }));
    expect((yield* failure).cause).toBeDefined();
  }),
);

it.effect("keeps the status-specific reason when the provider's error body stalls", () =>
  Effect.gen(function* () {
    let bodyRead!: () => void;
    const reading = new Promise<void>((resolve) => (bodyRead = resolve));
    let sent!: () => void;
    const sending = new Promise<void>((resolve) => (sent = resolve));
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const upstream = vi.fn<typeof fetch>(async () => {
      sent();
      await answered;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode('{"error":')),
        pull: () => bodyRead(),
      });
      return new Response(body, { status: 429 });
    });
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    yield* service.setKey("openai", Redacted.make("openai-key"));
    const fiber = yield* service
      .transcribe("openai", new Uint8Array(new Float32Array([0, 0.5]).buffer), {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "en",
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip, Effect.forkChild);
    // Headers arrive just before the transcription deadline, then the body stalls.
    yield* Effect.promise(() => sending);
    yield* TestClock.adjust("119 seconds");
    answer();
    yield* Effect.promise(() => reading);
    yield* TestClock.adjust("2 minutes");
    const error = yield* Fiber.join(fiber);
    expect(error).toMatchObject({ _tag: "CloudSpeechError", reason: "rate-limit" });
    expect(error.cause).toBeDefined();
  }),
);

it.effect(
  "prewarms the OpenRouter catalog on an OpenRouter key check without weakening the ZDR guard",
  () => {
    const catalogRequested = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<Response>();
    let catalogRequests = 0;
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (!new URL(String(input)).pathname.endsWith("/models"))
        return Response.json({ text: "hello" });
      catalogRequests += 1;
      catalogRequested.resolve();
      return await catalog.promise;
    });
    const cloudLayer = CloudSpeech.layer.pipe(
      Layer.provide(SecretResolverLayer.layer),
      Layer.provide(NodeCrypto.layerSecureRandom),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    );
    return Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      const pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer);
      const transcribe = (model: string) =>
        service.transcribe(
          "openrouter",
          pcm,
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        );

      expect(yield* service.configured("openrouter")).toMatchObject({ openrouter: false });
      yield* service.setKey("openrouter", Redacted.make("router-key"));
      expect(yield* service.configured()).toMatchObject({ openrouter: true });
      expect(yield* service.configured("openai")).toMatchObject({ openrouter: true });
      expect(catalogRequests).toBe(0);

      // The key check answers while the catalog fetch is still pending.
      expect(yield* service.configured("openrouter")).toMatchObject({ openrouter: true });
      yield* Effect.promise(() => catalogRequested.promise);
      const pending = yield* transcribe("acme/transcribe-1").pipe(Effect.forkChild);
      catalog.resolve(Response.json({ data: [{ id: "acme/transcribe-1" }] }));
      expect(yield* Fiber.join(pending)).toBe("hello");

      expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
        provider: "openrouter",
        reason: "model-unavailable",
      });
      expect(catalogRequests).toBe(1);
    }).pipe(Effect.provide(cloudLayer), Effect.provideService(FetchHttpClient.Fetch, upstream));
  },
);

it.effect("Codex uploads only the clip and stops using a signed-out profile", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const file = path.join(home, "auth.json");
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: "hello" }));
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );

    const config = ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { T3_CODEX_DICTATION_HOME: home } }),
    );
    const configured = service.configured().pipe(Effect.provide(config));
    const transcribe = service
      .transcribe("codex", new Uint8Array(new Float32Array([0, 0.5]).buffer), {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechHints: ["Server"],
        speechCustomWords: [{ term: "T3 Code", aliases: [] }],
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.provide(config));

    // A directory in place of auth.json fails even when running as a privileged user.
    yield* fs.makeDirectory(file);
    expect(yield* Effect.flip(transcribe)).toMatchObject({
      reason: "unreadable-key",
      cause: { _tag: "CodexProfileError", stage: "read", cause: expect.anything() },
    });
    yield* fs.remove(file);
    for (const invalid of [
      '{"access_token":"secret"',
      '{"auth_mode":"chatgpt","tokens":{"access_token":"secret"}}',
    ]) {
      yield* fs.writeFileString(file, invalid);
      expect(yield* configured).toMatchObject({ codex: false, codexProfileUnreadable: true });
      const failure = yield* Effect.flip(transcribe);
      expect(failure).toMatchObject({
        reason: "unreadable-key",
        cause: { _tag: "CodexProfileError", stage: "decode", cause: expect.anything() },
      });
      expect(failure.message).not.toContain("secret");
    }
    expect(upstream).not.toHaveBeenCalled();
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "test-login", account_id: "test-account" },
      }),
    );
    expect(yield* configured).toMatchObject({ codex: true });
    expect(yield* transcribe).toBe("hello");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://chatgpt.com/backend-api/transcribe");
    expect(init?.redirect).toBe("error");
    expect(sentKey(init)).toBe("test-login");
    expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("test-account");
    if (!(init?.body instanceof FormData)) throw new Error("Expected a multipart upload");
    expect(Array.from(init.body.keys())).toEqual(["file"]);
    expect(init.body.get("file")).toMatchObject({ name: "dictation.wav", type: "audio/wav" });
    const tokens = { access_token: "legacy", account_id: "legacy-account" };
    yield* fs.writeFileString(file, JSON.stringify({ tokens, OPENAI_API_KEY: null }));
    const original = new TextEncoder().encode("....ftypM4A ...");
    const transcript = yield* service
      .transcribe("codex", original, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, undefined, "m4a")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.provide(config));
    expect(transcript).toBe("hello");
    const legacy = upstream.mock.calls[1]?.[1];
    expect(sentKey(legacy)).toBe("legacy");
    if (!(legacy?.body instanceof FormData)) throw new Error("Expected a multipart upload");
    expect(Array.from(legacy.body.keys())).toEqual(["file"]);
    const clip = legacy.body.get("file");
    if (!(clip instanceof File)) throw new Error("Expected an audio file");
    expect(clip).toMatchObject({ name: "dictation.m4a", type: "audio/mp4" });
    expect(new Uint8Array(yield* Effect.promise(() => clip.arrayBuffer()))).toEqual(original);
    for (const other of [
      { OPENAI_API_KEY: "other" },
      { personal_access_token: "other" },
      { bedrock_api_key: {} },
      { bedrock_access_keys: {} },
      { agent_identity: "other" },
    ]) {
      yield* fs.writeFileString(file, JSON.stringify({ tokens, ...other }));
      expect(yield* Effect.flip(transcribe)).toMatchObject({ reason: "missing-key" });
    }
    yield* fs.writeFileString(file, JSON.stringify({ auth_mode: "apikey", tokens }));
    expect(yield* Effect.flip(transcribe)).toMatchObject({ reason: "missing-key" });
    yield* fs.remove(file);
    expect(yield* Effect.flip(transcribe)).toMatchObject({ reason: "missing-key" });
    expect(upstream).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(NodeServices.layer)),
);
