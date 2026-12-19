import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, SecretProviderId } from "@t3tools/contracts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcessSpawner } from "effect/process";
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
        openai: true,
        xai: provider !== "elevenlabs",
        openrouter: false,
        elevenlabs: provider === "elevenlabs",
        gemini: false,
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

it.effect("transcribes with Gemini Transcribe 1 using an API key and joins multi-part output", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        candidates: [
          {
            content: {
              parts: [
                { text: "Kubernetes", audioTranscription: { text: "Kubernetes" } },
                { text: "T3 Code", audioTranscription: { text: "T3 Code" } },
              ],
            },
          },
        ],
      }),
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
    const transcribe = (
      options: Partial<typeof DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS> = {},
      pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer),
    ) =>
      service
        .transcribe("gemini", pcm, {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
          ...options,
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect(yield* Effect.flip(transcribe())).toMatchObject({
      _tag: "CloudSpeechError",
      provider: "gemini",
      reason: "missing-key",
    });
    expect(upstream).not.toHaveBeenCalled();

    yield* service.setKey("gemini", Redacted.make("gemini-test-key"));
    expect(
      yield* transcribe({
        speechCustomWords: [{ term: "Kubernetes", aliases: [] }],
        speechHints: ["T3 Code"],
        speechRemoveFillerWords: true,
      }),
    ).toBe("Kubernetes T3 Code");

    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent",
    );
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-goog-api-key")).toBe("gemini-test-key");
    expect(headers.has("authorization")).toBe(false);
    const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
    expect(body.generationConfig.audioTranscriptionConfig).toEqual({
      mode: "SMART",
      languageCodes: ["en"],
      customVocabulary: ["T3 Code", "Kubernetes"],
    });
    expect(body.contents[0].parts[0].inlineData.mimeType).toBe("audio/wav");
    const wav = Buffer.from(body.contents[0].parts[0].inlineData.data, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readInt16LE(46)).toBe(16384);

    // Auto language omits languageCodes, and keeping fillers or a correction cue uses VERBATIM.
    yield* transcribe({ speechLanguage: "auto", speechRemoveFillerWords: false });
    const autoBody = JSON.parse(
      new TextDecoder().decode(upstream.mock.calls[1]![1]?.body as Uint8Array),
    );
    expect(autoBody.generationConfig.audioTranscriptionConfig).toEqual({ mode: "VERBATIM" });

    upstream.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      _tag: "CloudSpeechError",
      provider: "gemini",
      reason: "rejected-key",
    });
  }),
);

it.effect(
  "transcribes with Gemini Transcribe 1 on Vertex AI via gcloud ADC with token caching and 401 refresh",
  () =>
    Effect.gen(function* () {
      let tokenCount = 0;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const mockSpawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          spawnedArgs.push([
            command.command,
            ...command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg))),
          ]);
        }
        tokenCount += 1;
        const token = `adc-token-${tokenCount}\n`;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(tokenCount),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(token)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json({
          candidates: [{ content: { parts: [{ audioTranscription: { text: "Vertex hello" } }] } }],
        }),
      );
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mockSpawner)),
            Layer.provide(SecretResolverLayer.layer),
            Layer.provide(NodeCrypto.layerSecureRandom),
            Layer.provide(NodeServices.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          ),
        ),
      );
      const transcribe = () =>
        service
          .transcribe("gemini", new Uint8Array(new Float32Array([0, 0.5]).buffer), {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "auto",
          })
          .pipe(
            Effect.provideService(FetchHttpClient.Fetch, upstream),
            Effect.provideService(SpawnExecutableResolution, (command) => command),
          );

      // Invalid vertex project/location fails without spawning gcloud or sending audio.
      yield* service.setKey("gemini", Redacted.make("vertex:../evil:us"));
      expect(yield* Effect.flip(transcribe())).toMatchObject({
        _tag: "CloudSpeechError",
        provider: "gemini",
        reason: "unreadable-key",
      });
      expect(tokenCount).toBe(0);
      expect(upstream).not.toHaveBeenCalled();

      // Valid US Vertex credential calls the US REP endpoint and caches the ADC bearer token.
      yield* service.setKey("gemini", Redacted.make("vertex:acme-voice-123456:us"));
      expect(yield* transcribe()).toBe("Vertex hello");
      expect(yield* transcribe()).toBe("Vertex hello");
      expect(tokenCount).toBe(1);
      expect(spawnedArgs).toEqual([
        ["gcloud", "auth", "application-default", "print-access-token"],
      ]);
      expect(String(upstream.mock.calls[0]![0])).toBe(
        "https://aiplatform.us.rep.googleapis.com/v1/projects/acme-voice-123456/locations/us/publishers/google/models/gemini-transcribe-1:generateContent",
      );
      expect(new Headers(upstream.mock.calls[0]![1]?.headers).get("authorization")).toBe(
        "Bearer adc-token-1",
      );

      // A 401 on a cached token triggers one fresh token fetch and retry.
      upstream.mockResolvedValueOnce(new Response("expired", { status: 401 }));
      upstream.mockResolvedValueOnce(
        Response.json({
          candidates: [
            { content: { parts: [{ audioTranscription: { text: "Refreshed hello" } }] } },
          ],
        }),
      );
      expect(yield* transcribe()).toBe("Refreshed hello");
      expect(tokenCount).toBe(2);
      expect(new Headers(upstream.mock.calls[3]![1]?.headers).get("authorization")).toBe(
        "Bearer adc-token-2",
      );

      // EU multi-region uses the EU REP endpoint and clears the cached token on key change.
      yield* service.setKey("gemini", Redacted.make("vertex:acme-voice-123456:eu"));
      expect(yield* transcribe()).toBe("Vertex hello");
      expect(tokenCount).toBe(3);
      expect(String(upstream.mock.calls[4]![0])).toBe(
        "https://aiplatform.eu.rep.googleapis.com/v1/projects/acme-voice-123456/locations/eu/publishers/google/models/gemini-transcribe-1:generateContent",
      );
    }),
);

it.effect("streams audio to Gemini Transcribe Live 1 in SMART and VERBATIM modes", () =>
  Effect.gen(function* () {
    const opened: Array<{
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly sent: Array<Record<string, unknown>>;
    }> = [];
    let dropOnFinish = false;
    const makeFakeSocket = (url: string, headers: Readonly<Record<string, string>>) => {
      const target = new EventTarget();
      const sent: Array<Record<string, unknown>> = [];
      let setupMode = "SMART";
      opened.push({ url, headers, sent });
      const socket = {
        readyState: WebSocket.CONNECTING as number,
        addEventListener: target.addEventListener.bind(target),
        removeEventListener: target.removeEventListener.bind(target),
        dispatchEvent: target.dispatchEvent.bind(target),
        send: (raw: string) => {
          const msg = JSON.parse(raw) as Record<string, unknown>;
          sent.push(msg);
          if ("setup" in msg) {
            const setup = msg.setup as { inputAudioTranscription?: { mode?: string } };
            setupMode = setup.inputAudioTranscription?.mode ?? "SMART";
            queueMicrotask(() => {
              target.dispatchEvent(
                new MessageEvent("message", { data: JSON.stringify({ setupComplete: {} }) }),
              );
            });
          } else if (
            typeof msg.realtimeInput === "object" &&
            msg.realtimeInput !== null &&
            "audio" in msg.realtimeInput
          ) {
            queueMicrotask(() => {
              target.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    serverContent: { interimInputTranscription: { text: "hello live" } },
                  }),
                }),
              );
            });
          } else if (
            typeof msg.realtimeInput === "object" &&
            msg.realtimeInput !== null &&
            "activityEnd" in msg.realtimeInput
          ) {
            queueMicrotask(() => {
              if (dropOnFinish) {
                socket.readyState = WebSocket.CLOSED;
                target.dispatchEvent(new CloseEvent("close", { code: 1011, reason: "dropped" }));
                return;
              }
              target.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    serverContent: {
                      inputTranscription: {
                        text:
                          setupMode === "SMART"
                            ? "Hello from Gemini Live."
                            : "Um hello from Gemini Live.",
                      },
                    },
                  }),
                }),
              );
              target.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({ serverContent: { generationComplete: true } }),
                }),
              );
            });
          }
        },
        close: () => {
          socket.readyState = WebSocket.CLOSED;
        },
      };
      queueMicrotask(() => {
        socket.readyState = WebSocket.OPEN;
        target.dispatchEvent(new Event("open"));
      });
      return socket as unknown as WebSocket;
    };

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

    yield* service.setKey("gemini", Redacted.make("gemini-live-key"));
    const pcm16 = new Uint8Array(new Int16Array([0, 16384]).buffer);

    // SMART mode (filler removal on, no correction cue) uses manual VAD activityStart/activityEnd.
    const smartText = yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* service.startStream(
          "gemini",
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "en",
            speechCustomWords: [{ term: "Kubernetes", aliases: [] }],
            speechRemoveFillerWords: true,
          },
          { audioEncoding: "pcm16", partialText: true },
        );
        const first = yield* stream.feed(pcm16);
        expect(first.revision).toBe(1);
        return yield* stream.finish;
      }),
    ).pipe(Effect.provideService(CloudSpeech.CloudSpeechLiveSocket, makeFakeSocket));

    expect(smartText).toBe("Hello from Gemini Live.");
    expect(opened[0]?.url).toBe(
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    );
    expect(opened[0]?.headers).toEqual({ "x-goog-api-key": "gemini-live-key" });
    expect(opened[0]?.sent[0]).toEqual({
      setup: {
        model: "models/gemini-transcribe-live-1",
        generationConfig: { responseModalities: ["TEXT"] },
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        inputAudioTranscription: {
          mode: "SMART",
          languageCodes: ["en"],
          customVocabulary: ["Kubernetes"],
        },
      },
    });
    expect(opened[0]?.sent[1]).toEqual({ realtimeInput: { activityStart: {} } });
    expect(opened[0]?.sent.at(-1)).toEqual({ realtimeInput: { activityEnd: {} } });

    // VERBATIM mode also uses manual VAD activityStart/activityEnd so pauses never truncate speech.
    const verbatimText = yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* service.startStream(
          "gemini",
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "auto",
            speechRemoveFillerWords: false,
          },
          { audioEncoding: "pcm16", partialText: true },
        );
        yield* stream.feed(pcm16);
        return yield* stream.finish;
      }),
    ).pipe(Effect.provideService(CloudSpeech.CloudSpeechLiveSocket, makeFakeSocket));

    expect(verbatimText).toBe("Um hello from Gemini Live.");
    expect(opened[1]?.sent[1]).toEqual({ realtimeInput: { activityStart: {} } });
    expect(opened[1]?.sent.at(-1)).toEqual({ realtimeInput: { activityEnd: {} } });

    // Dropping the socket before finalization completes fails instead of returning truncated text.
    dropOnFinish = true;
    const dropped = yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* service.startStream(
          "gemini",
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "auto",
            speechRemoveFillerWords: true,
          },
          { audioEncoding: "pcm16", partialText: true },
        );
        yield* stream.feed(pcm16);
        return yield* Effect.flip(stream.finish);
      }),
    ).pipe(Effect.provideService(CloudSpeech.CloudSpeechLiveSocket, makeFakeSocket));

    expect(dropped).toMatchObject({
      _tag: "CloudSpeechError",
      provider: "gemini",
      reason: "unavailable",
    });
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
