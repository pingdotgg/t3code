import { it } from "@effect/vitest";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, SecretProviderId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";

it.effect.each(["openai", "xai"] as const)("sends only to %s using its own saved key", (provider) =>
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
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(
            Layer.mock(SecretResolver.SecretResolver)({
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
    );
    // A full dictionary plus a hint still stays within xAI's 100-term limit.
    const words = Array.from({ length: 99 }, (_, index) => `word${index}`);
    const transcribe = (pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer)) =>
      service
        .transcribe(provider, pcm, {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
          speechCustomWords: ["T3 Code", ...words].map((term) => ({ term, aliases: [] })),
          speechHints: ["Server"],
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service.setKey(provider === "openai" ? "xai" : "openai", Redacted.make("other"));
    expect((yield* Effect.flip(transcribe()))._tag).toBe("CloudSpeechError");
    yield* service.setKey(provider, Redacted.make("chosen"));
    expect(yield* service.configured).toEqual({ openai: true, xai: true, openrouter: false });
    yield* Effect.flip(transcribe(new Uint8Array(3)));
    expect(upstream).not.toHaveBeenCalled();
    expect(yield* transcribe()).toBe("hello");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(
      {
        openai: "https://api.openai.com/v1/audio/transcriptions",
        xai: "https://api.x.ai/v1/stt",
      }[provider],
    );
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer chosen");
    const form = init?.body as FormData;
    expect(form.get("model")).toBe(
      provider === "openai" ? "gpt-transcribe" : "grok-voice-transcribe-2.0",
    );
    expect(form.getAll(provider === "openai" ? "keywords[]" : "keyterm")).toEqual([
      "Server",
      "T3 Code",
      ...words.slice(0, 98),
    ]);
    expect(form.get(provider === "openai" ? "languages[]" : "language")).toBe("en");
    expect([...form.keys()].at(-1)).toBe("file");
    const wav = new DataView(yield* Effect.promise(() => (form.get("file") as Blob).arrayBuffer()));
    expect(wav.getUint32(24, true)).toBe(16_000);
    expect(wav.getInt16(46, true)).toBe(16384);
    upstream.mockResolvedValueOnce(new Response("sensitive upstream diagnostic", { status: 401 }));
    expect(yield* Effect.flip(transcribe())).toMatchObject({ provider, reason: "rejected-key" });
    yield* service.setKey(provider, null);
    expect((yield* service.configured)[provider]).toBe(false);
    yield* Effect.flip(transcribe());
    expect(upstream).toHaveBeenCalledTimes(2);
    yield* service.setKey(provider, reference);
    expect((yield* service.configured)[provider]).toBe(true);
    expect(read).not.toHaveBeenCalled();
    resolved = "resolved-fixture";
    expect(yield* transcribe()).toBe("hello");
    expect(read).toHaveBeenCalledWith([reference]);
    expect(new Headers(upstream.mock.calls[2]?.[1]?.headers).get("authorization")).toBe(
      "Bearer resolved-fixture",
    );
    resolved = undefined;
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      provider,
      reason: "unreadable-key",
    });
    expect(upstream).toHaveBeenCalledTimes(3);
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
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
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

it.effect("removing a key while a catalog read is pending prevents the upload", () =>
  Effect.gen(function* () {
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        ),
      ),
    );
    const catalogStarted = Promise.withResolvers<void>();
    const catalog = Promise.withResolvers<Response>();
    const uploads: string[] = [];
    const upstream: typeof fetch = async (input) => {
      if (new URL(String(input)).pathname.endsWith("/models")) {
        catalogStarted.resolve();
        return catalog.promise;
      }
      uploads.push(String(input));
      return Response.json({ text: "unexpected" });
    };
    yield* service.setKey("openrouter", Redacted.make("old-key"));
    const job = yield* service
      .transcribe(
        "openrouter",
        new Uint8Array(4),
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        "acme/voice",
      )
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.forkChild);
    yield* Effect.promise(() => catalogStarted.promise);
    yield* service.setKey("openrouter", null);
    catalog.resolve(Response.json({ data: [{ id: "acme/voice" }] }));
    const exit = yield* Fiber.await(job);
    expect(uploads).toEqual([]);
    expect(exit._tag).toBe("Failure");
  }),
);

function makeSpeechWithSilencePcm(): Uint8Array {
  const rate = 16_000;
  const total = rate * 6; // 2s silence + 1s tone + 3s silence
  const samples = new Float32Array(total);
  for (let i = rate * 2; i < rate * 3; i++) {
    samples[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / rate);
  }
  return new Uint8Array(samples.buffer);
}

it.effect(
  "trims silence for OpenRouter when speechSilenceFiltering is enabled and skips pure silence",
  () =>
    Effect.gen(function* () {
      const uploadedWavLengths: number[] = [];
      const upstream = vi.fn<typeof fetch>(async (input, init) => {
        if (new URL(String(input)).pathname.endsWith("/models")) {
          return Response.json({ data: [{ id: "acme/transcribe-2" }] });
        }
        const body = JSON.parse(await new Response(init?.body).text()) as {
          input_audio: { data: string };
        };
        uploadedWavLengths.push(Buffer.from(body.input_audio.data, "base64").byteLength);
        return Response.json({ text: "trimmed ok" });
      });
      const service = yield* CloudSpeech.CloudSpeech.pipe(
        Effect.provide(
          CloudSpeech.layer.pipe(
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
            Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
          ),
        ),
      );
      yield* service.setKey("openrouter", Redacted.make("router-key"));

      const pcm = makeSpeechWithSilencePcm();
      // Filtered upload strips the 5s of surrounding silence.
      expect(
        yield* service
          .transcribe(
            "openrouter",
            pcm,
            { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechSilenceFiltering: true },
            "acme/transcribe-2",
          )
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toBe("trimmed ok");

      // Unfiltered upload sends the full 6s recording (44-byte header + 6 * 16000 * 2 bytes).
      expect(
        yield* service
          .transcribe(
            "openrouter",
            pcm,
            { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechSilenceFiltering: false },
            "acme/transcribe-2",
          )
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toBe("trimmed ok");

      expect(uploadedWavLengths).toHaveLength(2);
      expect(uploadedWavLengths[1]).toBe(44 + 6 * 16_000 * 2);
      expect(uploadedWavLengths[0]!).toBeLessThan(uploadedWavLengths[1]! / 2);

      // Pure silence (>= 1s) with filtering enabled returns empty text without uploading.
      const pureSilence = new Uint8Array(new Float32Array(16_000 * 2).buffer);
      expect(
        yield* service
          .transcribe(
            "openrouter",
            pureSilence,
            { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechSilenceFiltering: true },
            "acme/transcribe-2",
          )
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toBe("");
      expect(uploadedWavLengths).toHaveLength(2);
    }),
);

it.effect("trims silence for xAI when enabled and leaves OpenAI untrimmed", () =>
  Effect.gen(function* () {
    const uploaded: Array<{ url: string; bytes: number; vadThreshold: FormDataEntryValue | null }> =
      [];
    const upstream = vi.fn<typeof fetch>(async (input, init) => {
      const form = init?.body as FormData;
      const file = form.get("file") as Blob;
      uploaded.push({
        url: String(input),
        bytes: (await file.arrayBuffer()).byteLength,
        vadThreshold: form.get("vad_threshold"),
      });
      return Response.json({ text: "ok" });
    });
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        ),
      ),
    );
    yield* service.setKey("xai", Redacted.make("xai-key"));
    yield* service.setKey("openai", Redacted.make("openai-key"));

    const pcm = makeSpeechWithSilencePcm();
    const fullWavBytes = 44 + 6 * 16_000 * 2;

    yield* service
      .transcribe("xai", pcm, {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechSilenceFiltering: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service
      .transcribe("xai", pcm, {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechSilenceFiltering: false,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service
      .transcribe("openai", pcm, {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechSilenceFiltering: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect(uploaded[0]!.bytes).toBeLessThan(fullWavBytes / 2);
    expect(uploaded[0]!.vadThreshold).toBeNull();
    expect(uploaded[1]!.bytes).toBe(fullWavBytes);
    expect(uploaded[1]!.vadThreshold).toBe("0");
    expect(uploaded[2]!.bytes).toBe(fullWavBytes);
  }),
);
