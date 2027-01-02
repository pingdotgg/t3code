import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import { MP3_ENCODER_DELAY_SAMPLES } from "./synthesisTimings.ts";
import { localSynthesisLanguage, localSynthesisRuntime } from "./LocalSpeechSynthesis.ts";
import {
  encodeMp3,
  pcm16Mono,
  peakLimiter,
  speechSentenceSpans,
  splitAtPunctuation,
  supertonicText,
  wavAudio,
} from "./synthesisAudio.ts";

it("reads the samples of a 16-bit PCM WAV past any chunk before its data", () => {
  const samples = Int16Array.of(0, 16384, -32768, 32767);
  const bytes = new Uint8Array(44 + 10 + samples.byteLength);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, id: string) => bytes.set(new TextEncoder().encode(id), at);
  tag(0, "RIFF");
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint16(34, 16, true);
  tag(36, "LIST");
  view.setUint32(40, 2, true);
  tag(46, "data");
  view.setUint32(50, samples.byteLength, true);
  bytes.set(new Uint8Array(samples.buffer), 54);
  expect(wavAudio(bytes)).toEqual({
    samples: Float32Array.of(0, 0.5, -1, 32767 / 32768),
    sampleRate: 24_000,
    channels: 1,
  });
});

it("turns down peaks a model overshoots without touching quieter speech", () => {
  const rate = 24_000;
  const tone = (amplitude: number, seconds: number) =>
    Float32Array.from(
      { length: rate * seconds },
      (_, index) => amplitude * Math.sin((2 * Math.PI * 220 * index) / rate),
    );
  const { limit, flush } = peakLimiter(rate, 1);
  // A streaming model's parts can split a word; a peak right after a split is still caught.
  const loud = tone(1.2, 0.5);
  const quiet = tone(0.5, 0.1);
  const out = [
    ...limit(loud.subarray(0, 4_000)),
    ...limit(loud.subarray(4_000)),
    ...limit(new Float32Array(rate)),
    ...limit(quiet),
    ...flush(),
  ];
  expect(out).toHaveLength(rate / 200 + loud.length + rate + quiet.length);
  expect(Math.max(...out.slice(0, rate / 200 + loud.length).map(Math.abs))).toBeLessThanOrEqual(
    0.89,
  );
  // Once the release recovers, quiet speech passes through at its own level.
  const drift = out.slice(-quiet.length).map((sample, index) => Math.abs(sample - quiet[index]!));
  expect(Math.max(...drift)).toBeLessThan(0.001);
});

it("limits the same however a model splits its parts, even shorter than the lookahead", () => {
  const rate = 24_000;
  const audio = Float32Array.from(
    { length: 2_000 },
    (_, index) => (index % 300 < 40 ? 1.5 : 0.4) * Math.sin(index / 3),
  );
  const whole = peakLimiter(rate, 1);
  const expected = [...whole.limit(audio), ...whole.flush()];
  const split = peakLimiter(rate, 1);
  const out: number[] = [];
  for (let at = 0; at < audio.length; at += 37)
    out.push(...split.limit(audio.subarray(at, at + 37)));
  out.push(...split.flush());
  expect(out).toEqual(expected);
});

it("encodes model samples as clipped mono 16-bit PCM", () => {
  const pcm = pcm16Mono(Float32Array.of(0, 1, -1, 2, -2, Number.NaN, 0.5), 1);
  expect([...pcm]).toEqual([0, 32767, -32768, 32767, -32768, 0, 16383]);
  expect([...pcm16Mono(Float32Array.of(1, -1, 0.5, 0.5), 2)]).toEqual([0, 16383]);
});

it("speaks one sentence at a time and halves a refused one at its latest break before the middle", () => {
  const text = "Fixed it.\n\nIt took 2.06 min. Version v1.2.3 ships.\n设定已确认。好的";
  expect(
    speechSentenceSpans(text).map((span) => [span.text, text.slice(span.start, span.end)]),
  ).toEqual(
    ["Fixed it.", "It took 2.06 min.", "Version v1.2.3 ships.", "设定已确认。", "好的"].map(
      (sentence) => [sentence, sentence],
    ),
  );
  // Kokoro's reference waterfall: sentence ends, then clauses, then commas, then any space.
  expect(splitAtPunctuation("It took 2 min. Memory fell 66%. Version 1.2.3 ships today.")).toEqual([
    "It took 2 min. ",
    "Memory fell 66%. Version 1.2.3 ships today.",
  ]);
  expect(splitAtPunctuation("First, second, third, fourth and fifth")).toEqual([
    "First, second, ",
    "third, fourth and fifth",
  ]);
  expect(splitAtPunctuation("由于客户端只知道长度，高亮会偏移。现在服务器会报告时间。")).toEqual([
    "由于客户端只知道长度，高亮会偏移。",
    "现在服务器会报告时间。",
  ]);
  expect(splitAtPunctuation("クライアントは長さしか知らなかった")).toEqual([
    "クライアントは長",
    "さしか知らなかった",
  ]);
  expect(splitAtPunctuation("😀😀")).toEqual(["😀", "😀"]);
  expect(splitAtPunctuation("a")).toBeUndefined();
});

it("cleans text the way Supertonic's reference implementation does before it reads it", () => {
  expect(supertonicText("Done 🎉 — all 12 pass 👍.\n✅ passing, “quoted” at @claude")).toBe(
    'Done - all 12 pass.\npassing, "quoted" at at claude',
  );
});

// An MPEG audio frame header's version bits and sample-rate index give the encoded rate.
function mp3SampleRate(bytes: Uint8Array) {
  expect(bytes[0]).toBe(0xff);
  const rates = { 0: [11025, 12000, 8000], 2: [22050, 24000, 16000], 3: [44100, 48000, 32000] };
  return rates[((bytes[1]! >> 3) & 3) as 0 | 2 | 3][(bytes[2]! >> 2) & 3];
}

// lamejs's resampler turns speech into near-silence, so the encoded rate must match the input.
it.effect.each([8000, 32000, 48000])("encodes %i Hz speech without resampling it", (rate) =>
  Effect.gen(function* () {
    const pcm = new Uint8Array(rate * 2);
    const [first] = yield* Stream.runCollect(Stream.take(encodeMp3(pcm, rate), 1));
    expect(mp3SampleRate(first!)).toBe(rate);
  }),
);

it.each([
  ["en-US", ["en", "pt", "ko"], "en"],
  ["PT", ["en", "pt", "ko"], "pt"],
  ["auto", ["en", "pt", "ko"], undefined],
  ["xx", ["en", "pt", "ko"], undefined],
  ["pt", ["en", "pt-BR"], "pt-BR"],
])("maps the %s reading language onto a local model language", (setting, supported, expected) => {
  expect(localSynthesisLanguage(setting, supported)).toBe(expected);
});

it.each([
  {
    platform: "darwin",
    architecture: "arm64",
    libc: undefined,
    glibc: undefined,
    backend: "metal",
  },
  { platform: "darwin", architecture: "x64", libc: undefined, glibc: undefined, backend: "cpu" },
  { platform: "win32", architecture: "x64", libc: undefined, glibc: undefined, backend: "vulkan" },
  { platform: "linux", architecture: "x64", libc: "gnu", glibc: "2.28", backend: "vulkan" },
  { platform: "linux", architecture: "arm64", libc: "gnu", glibc: "2.39", backend: "vulkan" },
  {
    platform: "linux",
    architecture: "x64",
    libc: "gnu",
    glibc: "2.17",
    error: "glibc 2.28 or newer",
  },
  {
    platform: "linux",
    architecture: "x64",
    libc: "musl",
    glibc: undefined,
    error: "not available",
  },
  {
    platform: "freebsd",
    architecture: "x64",
    libc: undefined,
    glibc: undefined,
    error: "not available",
  },
  {
    platform: "win32",
    architecture: "arm64",
    libc: undefined,
    glibc: undefined,
    backend: "vulkan",
  },
] as const)(
  "installs the speech build that loads on $platform-$architecture with glibc $glibc",
  ({ backend, error, ...host }) => {
    const result = localSynthesisRuntime(host);
    expect(result.runtime?.backend).toBe(backend);
    if (error) expect(result.error).toContain(error);
    else expect(result.error).toBeUndefined();
  },
);

it.effect("lists ElevenLabs voices by name and sends its key only in its own header", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) =>
      String(url).includes("/v2/voices")
        ? Response.json({
            // A page of 100 library voices passes 1 MiB, mostly in fields the catalog ignores.
            voices: [
              { voice_id: "voice-123", name: "Rachel", description: "x".repeat(1.5 * 1024 * 1024) },
            ],
          })
        : String(url).endsWith("/v1/models")
          ? Response.json([
              {
                model_id: "eleven_multilingual_v2",
                name: "Multilingual v2",
                can_do_text_to_speech: true,
              },
              {
                model_id: "eleven_english_sts_v2",
                name: "Speech to speech",
                can_do_text_to_speech: false,
              },
            ])
          : new Response(
              `${JSON.stringify({
                audio_base64: Buffer.from([73, 68, 51, 1]).toString("base64"),
                alignment: null,
              })}\n`,
              { headers: { "content-type": "application/json" } },
            ),
    );
    yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      const synthesize = (request: Parameters<typeof service.stream>[1]) =>
        service.stream("elevenlabs", request).pipe(
          Stream.runCollect,
          Effect.map((parts) =>
            Uint8Array.from(parts.flatMap((part) => (part instanceof Uint8Array ? [...part] : []))),
          ),
        );
      const request = {
        text: "Read this reply.",
        model: "",
        voice: "",
        speed: 1.25,
        language: "en",
      };
      expect(yield* Effect.flip(synthesize(request))).toMatchObject({ reason: "missing-key" });
      expect(upstream).not.toHaveBeenCalled();
      yield* service.setKey("elevenlabs", Redacted.make("speech-key"));
      expect(yield* service.synthesisModels("elevenlabs")).toMatchObject({
        apiKeyProvider: "elevenlabs",
        defaultModel: "eleven_multilingual_v2",
        speedAppliedByProvider: false,
        wordTimings: "provider",
        models: [
          {
            id: "eleven_multilingual_v2",
            name: "Multilingual v2",
            voices: ["voice-123"],
            voiceNames: { "voice-123": "Rachel" },
          },
        ],
      });
      expect([...(yield* synthesize(request))]).toEqual([73, 68, 51, 1]);
      expect([
        ...(yield* synthesize({ ...request, voice: "voice-123", model: "eleven_v3" })),
      ]).toEqual([73, 68, 51, 1]);
      for (const [url, init] of upstream.mock.calls) {
        expect(String(url).startsWith("https://api.elevenlabs.io/")).toBe(true);
        expect(new Headers(init?.headers).get("xi-api-key")).toBe("speech-key");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
      }
      const [defaultUrl, defaultInit] = upstream.mock.calls.at(-2)!;
      expect(String(defaultUrl)).toBe(
        "https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb/stream/with-timestamps?output_format=mp3_44100_64",
      );
      expect(JSON.parse(String(defaultInit?.body))).toEqual({
        text: "Read this reply.",
        model_id: "eleven_multilingual_v2",
      });
      const [chosenUrl, chosenInit] = upstream.mock.calls.at(-1)!;
      expect(String(chosenUrl)).toContain("/v1/text-to-speech/voice-123/stream/with-timestamps");
      expect(JSON.parse(String(chosenInit?.body)).model_id).toBe("eleven_v3");
    }).pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  }),
);

it.effect("places ElevenLabs word timings of later pieces after the earlier pieces' audio", () =>
  Effect.gen(function* () {
    // Two MPEG-1 Layer III frames at 64 kbps and 44.1 kHz.
    const frame = Uint8Array.from({ length: 208 }, (_, index) =>
      index === 0 ? 0xff : index === 1 ? 0xfb : index === 2 ? 0x50 : 0,
    );
    const pieceSeconds = (2 * 1152) / 44100;
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const { text } = JSON.parse(String(init?.body)) as { text: string };
      const characters = Array.from(text);
      return new Response(
        [
          {
            audio_base64: null,
            alignment: {
              characters,
              character_start_times_seconds: characters.map((_, index) => index / 100),
              character_end_times_seconds: characters.map((_, index) => (index + 1) / 100),
            },
          },
          { audio_base64: Buffer.from([...frame, ...frame]).toString("base64"), alignment: null },
        ]
          .map((chunk) => JSON.stringify(chunk))
          .join("\n"),
      );
    });
    const text = Array.from({ length: 250 }, (_, index) => `w${index}.`).join(" ");
    const words = yield* Effect.gen(function* () {
      const service = yield* CloudSpeech.CloudSpeech;
      yield* service.setKey("elevenlabs", Redacted.make("speech-key"));
      return yield* service
        .stream("elevenlabs", { text, model: "", voice: "", speed: 1, language: "en" })
        .pipe(
          Stream.runCollect,
          Effect.map((parts) => parts.flatMap((part) => ("words" in part ? part.words : []))),
        );
    }).pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(SecretResolverLayer.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
          Layer.provide(NodeServices.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(words.map((word) => text.slice(word.start, word.end))).toEqual(text.split(" "));
    const second = (JSON.parse(String(upstream.mock.calls[1]?.[1]?.body)) as { text: string }).text;
    const first = words.find((word) => word.start === text.indexOf(second));
    expect(first?.startSeconds).toBeCloseTo(pieceSeconds, 6);
    expect(words.at(-1)?.startSeconds).toBeCloseTo(
      pieceSeconds + (second.length - second.split(" ").at(-1)!.length) / 100,
      6,
    );
  }),
);

it.effect.each(["xai", "openrouter"] as const)(
  "synthesizes with %s without leaking keys to another destination",
  (provider) =>
    Effect.gen(function* () {
      const openRouterModels = [
        { id: "google/gemini-test-tts", name: "Speech", supported_voices: ["reader"] },
        {
          id: "qwen/qwen-audio-3.0-tts-flash",
          name: "Qwen Audio 3.0 TTS Flash",
          supported_voices: ["Cherry"],
        },
        {
          id: "heygen/heygen-voice-1-turbo",
          name: "HeyGen Voice 1 Turbo",
          supported_voices: ["nadine"],
        },
        { id: "minimax/speech-test:free", supported_voices: null },
      ];
      const upstream = vi.fn<typeof fetch>(async (url) =>
        String(url).endsWith("/voices")
          ? Response.json({ voices: [{ voice_id: "reader" }] })
          : String(url).includes("/models")
            ? Response.json({ data: openRouterModels })
            : new Response(new Uint8Array([73, 68, 51, 1]), {
                headers: {
                  "content-type":
                    provider === "openrouter" ? "audio/pcm;rate=44100;channels=1" : "audio/pcm",
                },
              }),
      );
      const settingsLayer = ServerSettings.ServerSettingsService.layerTest();
      const program = Effect.gen(function* () {
        const service = yield* CloudSpeech.CloudSpeech;
        const synthesize = (...args: Parameters<typeof service.stream>) =>
          service.stream(...args).pipe(
            Stream.runCollect,
            Effect.map((parts) =>
              Uint8Array.from(
                parts.flatMap((part) => (part instanceof Uint8Array ? [...part] : [])),
              ),
            ),
          );
        yield* service.setKey("openai", Redacted.make("must-not-be-forwarded"));
        const request = {
          text: "Read this reply.",
          model: "google/gemini-test-tts",
          voice: "reader",
          speed: 1.25,
          language: "en",
        };
        expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
          reason: "missing-key",
        });
        expect(upstream).not.toHaveBeenCalled();
        if (provider === "xai") {
          expect(yield* service.synthesisModels(provider)).toMatchObject({
            apiKeyProvider: "xai",
            defaultModel: "grok-tts",
            models: [],
            error: expect.stringContaining("Add your"),
          });
          expect(upstream).not.toHaveBeenCalled();
        }
        yield* service.setKey(provider, Redacted.make("speech-key"));
        if (provider === "openrouter") {
          const requested = Promise.withResolvers<void>();
          const catalog = Promise.withResolvers<Response>();
          upstream.mockImplementationOnce(async () => {
            requested.resolve();
            return catalog.promise;
          });
          const pending = yield* Effect.forkChild(
            Effect.flip(synthesize(provider, { ...request, voice: "" })),
          );
          yield* Effect.promise(() => requested.promise);
          yield* service.setKey(provider, null);
          catalog.resolve(Response.json({ data: openRouterModels }));
          expect(yield* Fiber.join(pending)).toMatchObject({ reason: "key-changed" });
          expect(upstream).toHaveBeenCalledTimes(1);
          yield* service.setKey(provider, Redacted.make("speech-key"));
          upstream.mockClear();
        }
        const result = yield* synthesize(provider, request);
        expect(mp3SampleRate(result)).toBe(provider === "openrouter" ? 44100 : 24000);
        const [url, init] = upstream.mock.calls[0]!;
        expect(String(url)).toBe(
          {
            xai: "https://api.x.ai/v1/tts",
            openrouter: "https://openrouter.ai/api/v1/audio/speech",
          }[provider],
        );
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer speech-key");
        expect(init?.redirect).toBe("error");
        expect(JSON.parse(String(init?.body))).toMatchObject(
          provider === "xai"
            ? {
                text: request.text,
                voice_id: request.voice,
                language: "en",
                speed: 1.25,
                output_format: { codec: "pcm", sample_rate: 24000 },
              }
            : {
                input: request.text,
                model: request.model,
                voice: request.voice,
                response_format: "pcm",
              },
        );
        if (provider === "openrouter")
          expect(JSON.parse(String(init?.body))).not.toHaveProperty("speed");
        else expect(JSON.parse(String(init?.body)).speed).toBe(1.25);
        const catalog = yield* service.synthesisModels(provider);
        expect(catalog).toMatchObject({
          apiKeyProvider: provider,
          defaultModel: provider === "xai" ? "grok-tts" : "qwen/qwen-audio-3.0-tts-flash",
          speedAppliedByProvider: provider !== "openrouter",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
        });
        expect(catalog.models).toEqual(
          provider === "xai"
            ? [{ id: "grok-tts", name: "Grok TTS", voices: ["reader"] }]
            : [
                { id: "google/gemini-test-tts", name: "Speech", voices: ["reader"] },
                {
                  id: "qwen/qwen-audio-3.0-tts-flash",
                  name: "Qwen Audio 3.0 TTS Flash",
                  voices: ["Cherry"],
                },
                {
                  id: "heygen/heygen-voice-1-turbo",
                  name: "HeyGen Voice 1 Turbo",
                  voices: ["nadine"],
                },
                { id: "minimax/speech-test:free", name: "minimax/speech-test:free", voices: [] },
              ],
        );
        if (provider === "xai") {
          expect(new Headers(upstream.mock.calls.at(-1)?.[1]?.headers).get("authorization")).toBe(
            "Bearer speech-key",
          );
          for (const [status, expectedError] of [
            [400, "Grok TTS rejected the API key. Check its permissions and billing."],
            [429, "Grok TTS reached a usage limit. Try again later."],
          ] as const) {
            upstream.mockResolvedValueOnce(new Response("private upstream diagnostic", { status }));
            expect(yield* service.synthesisModels("xai")).toMatchObject({
              apiKeyProvider: "xai",
              defaultModel: "grok-tts",
              models: [],
              error: expectedError,
            });
          }
          upstream.mockResolvedValueOnce(
            new Response("private upstream diagnostic", { status: 400 }),
          );
          expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
            reason: "unavailable",
          });
        }
        if (provider === "openrouter") {
          upstream.mockResolvedValueOnce(
            new Response(Uint8Array.of(0, 1), { headers: { "content-type": "audio/pcm" } }),
          );
          yield* synthesize(provider, { ...request, model: catalog.defaultModel, voice: "" });
          // Raw audio, so the environment can time each word for highlighting and seeking.
          expect(JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
            model: "qwen/qwen-audio-3.0-tts-flash",
            voice: "Cherry",
            response_format: "pcm",
          });
          yield* synthesize(provider, { ...request, voice: "" });
          expect(JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body)).voice).toBe("reader");
          expect(JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body))).not.toHaveProperty(
            "stream_format",
          );
          const audio = {
            type: "speech.audio.delta",
            audio: Buffer.alloc(8000).toString("base64"),
          };
          const timestamps = (text: string, start: number) => ({
            type: "speech.timestamps.delta",
            words: [{ text, start, end: start + 0.1 }],
          });
          const events = (...parts: unknown[]) =>
            parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("");
          const headers = { "content-type": "text/event-stream; charset=utf-8" };
          const timed = { ...request, model: "bytedance-seed/seed-tts-3-0", text: "Go  🐈 Go!" };
          const body = events(audio, timestamps("Go", 0), audio, timestamps("Go!", 0.2), {
            type: "speech.audio.done",
          });
          upstream.mockResolvedValueOnce(
            new Response(
              new ReadableStream({
                start(controller) {
                  const bytes = new TextEncoder().encode(body);
                  controller.enqueue(bytes.slice(0, 27));
                  controller.enqueue(bytes.slice(27));
                  controller.close();
                },
              }),
              { headers },
            ),
          );
          const parts = yield* service.stream(provider, timed).pipe(Stream.runCollect);
          expect(JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
            response_format: "pcm",
            stream_format: "sse",
            timestamp_granularities: ["word"],
          });
          const pcm = parts.filter((part) => "pcm" in part);
          expect(
            pcm.map((part) => [part.providerTimed, part.startSeconds, part.pcm.length]),
          ).toEqual([
            [true, 0, 4000],
            [true, 4000 / 24000, 4000],
          ]);
          expect(parts.some((part) => part instanceof Uint8Array && part.length > 0)).toBe(true);
          const delay = MP3_ENCODER_DELAY_SAMPLES / 24000;
          expect(parts.flatMap((part) => ("words" in part ? part.words : []))).toEqual([
            { start: 0, end: 2, startSeconds: delay, endSeconds: 0.1 + delay },
            { start: 7, end: 10, startSeconds: 0.2 + delay, endSeconds: 0.2 + 0.1 + delay },
          ]);
          for (const bad of [events(audio), events({ type: "error" })]) {
            upstream.mockResolvedValueOnce(new Response(bad, { headers }));
            expect(yield* Effect.flip(synthesize(provider, timed))).toMatchObject({
              reason: "unavailable",
            });
          }
          // Raw PCM's content type names the rate.
          for (const [contentType, expectedRate] of [
            ["audio/pcm", 24000],
            ["audio/pcm;rate=44100;channels=1", 44100],
          ] as const) {
            upstream.mockResolvedValueOnce(
              new Response(Uint8Array.of(0, 1), { headers: { "content-type": contentType } }),
            );
            const plainPcm = yield* synthesize(provider, {
              ...request,
              model: "heygen/heygen-voice-1",
              voice: "reader",
            });
            expect(mp3SampleRate(plainPcm)).toBe(expectedRate);
            expect(JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body)).response_format).toBe(
              "pcm",
            );
          }
          // A model that sends MP3 anyway plays it unchanged.
          upstream.mockResolvedValueOnce(
            new Response(new Uint8Array([73, 68, 51, 1]), {
              headers: { "content-type": "audio/mpeg" },
            }),
          );
          expect([
            ...(yield* synthesize(provider, { ...request, model: "minimax/speech-test:free" })),
          ]).toEqual([73, 68, 51, 1]);
          for (const contentType of [
            "audio/pcm;rate=garbage",
            "audio/pcm;rate=",
            "audio/pcm;channels=",
          ]) {
            upstream.mockResolvedValueOnce(
              new Response(new Uint8Array([0, 1]), { headers: { "content-type": contentType } }),
            );
            expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
              reason: "unavailable",
            });
          }
        }
        upstream.mockResolvedValueOnce(
          new Response("private upstream diagnostic", { status: 429 }),
        );
        expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
          reason: "rate-limit",
        });
        upstream.mockResolvedValueOnce(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(new Error("private stream diagnostic"));
              },
            }),
          ),
        );
        const streamFailure = yield* Effect.flip(synthesize(provider, request));
        expect(streamFailure).toHaveProperty("cause");
        expect(streamFailure.message).not.toContain("private stream diagnostic");
        const reading = Promise.withResolvers<void>();
        upstream.mockResolvedValueOnce(
          new Response(
            // No buffer, so pull runs only once synthesis reads the body.
            new ReadableStream<Uint8Array>(
              {
                pull: () => {
                  reading.resolve();
                  return new Promise(() => {});
                },
              },
              { highWaterMark: 0 },
            ),
          ),
        );
        const stalled = yield* Effect.forkChild(Effect.flip(synthesize(provider, request)));
        yield* Effect.promise(() => reading.promise);
        yield* TestClock.adjust("2 minutes");
        expect(yield* Fiber.join(stalled)).toMatchObject({ reason: "unavailable" });
        for (const operation of ["catalog", "synthesis"] as const) {
          let pulls = 0;
          const cancel = vi.fn();
          upstream.mockResolvedValueOnce(
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (++pulls <= 40) controller.enqueue(new Uint8Array(1024 * 1024));
                  else controller.close();
                },
                cancel,
              }),
            ),
          );
          if (operation === "catalog") {
            if (provider === "openrouter") yield* TestClock.adjust("10 minutes");
            const failedCatalog = yield* service.synthesisModels(provider);
            expect(failedCatalog.error).toBeDefined();
            expect(failedCatalog.apiKeyProvider).toBe(provider);
          } else
            expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
              reason: "unavailable",
            });
          expect(pulls).toBeLessThan(40);
          expect(cancel).toHaveBeenCalledOnce();
        }
        yield* service.setKey(provider, null);
        const count = upstream.mock.calls.length;
        expect(yield* Effect.flip(synthesize(provider, request))).toMatchObject({
          reason: "missing-key",
        });
        expect(upstream.mock.calls.length).toBe(count);
      });
      yield* program.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(SecretResolverLayer.layer),
            Layer.provide(NodeCrypto.layerSecureRandom),
            Layer.provide(NodeServices.layer),
            Layer.provideMerge(settingsLayer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Effect.provideService(FetchHttpClient.Fetch, upstream),
      );
    }),
);
