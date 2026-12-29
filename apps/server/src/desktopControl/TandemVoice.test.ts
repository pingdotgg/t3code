import { it } from "@effect/vitest";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import { ServerSettingsService } from "../serverSettings.ts";
import * as TandemVoice from "./TandemVoice.ts";

const run = <A, E>(
  options: {
    readonly installed?: boolean;
    readonly settings?: Partial<ServerSettings>;
    readonly platform?: NodeJS.Platform;
  },
  body: (input: {
    readonly voice: TandemVoice.TandemVoice["Service"];
    readonly settings: ServerSettingsService["Service"];
    readonly downloads: Deferred.Deferred<string>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const downloads = yield* Deferred.make<string>();
    return yield* Effect.gen(function* () {
      return yield* body({
        voice: yield* TandemVoice.TandemVoice,
        settings: yield* ServerSettingsService,
        downloads,
      });
    }).pipe(
      Effect.provide(
        TandemVoice.layerTest({
          installed: options.installed ?? false,
          download: (modelId) => Deferred.succeed(downloads, modelId).pipe(Effect.asVoid),
          ...(options.platform === undefined ? {} : { platform: options.platform }),
        }).pipe(Layer.provideMerge(ServerSettingsService.layerTest(options.settings ?? {}))),
      ),
    );
  });

it.effect("reports the untouched defaults: shown only, Apple, Heart, normal speed", () =>
  run({}, ({ voice }) =>
    Effect.gen(function* () {
      expect(yield* voice.handle({ action: "get" })).toEqual({
        enabled: false,
        engine: "apple",
        voice: "af_heart",
        speed: 1,
        liveVoice: false,
        kokoro: { state: "downloadable", totalBytes: 226_845_969 },
      });
    }),
  ),
);

it.effect("lists Kokoro's English voices, Heart first", () =>
  run({}, ({ voice }) =>
    Effect.gen(function* () {
      const voices = (yield* voice.handle({ action: "list_voices" })).voices ?? [];
      expect(voices[0]).toEqual({
        id: "af_heart",
        name: "Heart",
        accent: "American",
        gender: "female",
      });
      expect(voices.every((entry) => /^[ab][fm]_/.test(entry.id))).toBe(true);
    }),
  ),
);

it.effect("turns spoken replies on and off and saves it", () =>
  run({}, ({ voice, settings }) =>
    Effect.gen(function* () {
      expect((yield* voice.handle({ action: "set_enabled", enabled: true })).enabled).toBe(true);
      expect((yield* settings.getSettings).tandemVoiceReplies).toBe(true);
      expect((yield* voice.handle({ action: "set_enabled", enabled: false })).enabled).toBe(false);
      const missing = yield* voice.handle({ action: "set_enabled" }).pipe(Effect.flip);
      expect(missing.message).toContain("enabled");
    }),
  ),
);

it.effect("picking a Kokoro voice switches to Kokoro and starts its download", () =>
  run({}, ({ voice, settings, downloads }) =>
    Effect.gen(function* () {
      const state = yield* voice.handle({ action: "set_voice", voice: "af_bella", speed: 1.2 });
      expect(state).toMatchObject({ engine: "kokoro", voice: "af_bella", speed: 1.2 });
      expect(yield* Deferred.await(downloads)).toBe("kokoro-82m");
      const saved = yield* settings.getSettings;
      expect([
        saved.tandemVoiceEngine,
        saved.tandemVoiceKokoroVoice,
        saved.tandemVoiceSpeed,
      ]).toEqual(["kokoro", "af_bella", 1.2]);
    }),
  ),
);

it.effect("refuses an unknown voice, a speed out of range, and Apple on Windows", () =>
  Effect.gen(function* () {
    yield* run({}, ({ voice }) =>
      Effect.gen(function* () {
        const unknown = yield* voice
          .handle({ action: "set_voice", voice: "zz_nobody" })
          .pipe(Effect.flip);
        expect(unknown.message).toContain("af_heart");
        const fast = yield* voice.handle({ action: "set_voice", speed: 3 }).pipe(Effect.flip);
        expect(fast.message).toContain("0.7");
      }),
    );
    yield* run({ platform: "win32" }, ({ voice }) =>
      Effect.gen(function* () {
        const apple = yield* voice
          .handle({ action: "set_voice", engine: "apple" })
          .pipe(Effect.flip);
        expect(apple.message).toContain("kokoro");
      }),
    );
  }),
);

it.effect("reads a reply aloud only when asked or when spoken replies are on", () =>
  Effect.gen(function* () {
    yield* run({}, ({ voice }) =>
      Effect.gen(function* () {
        expect(yield* voice.speaker(false)).toBeNull();
        expect(yield* voice.speaker(true)).toEqual({ engine: "apple" });
      }),
    );
    yield* run({ platform: "win32" }, ({ voice }) =>
      Effect.gen(function* () {
        expect(yield* voice.speaker(true)).toBeNull();
      }),
    );
    yield* run(
      {
        installed: true,
        settings: { tandemVoiceReplies: true, tandemVoiceEngine: "kokoro", tandemVoiceSpeed: 1.1 },
      },
      ({ voice }) =>
        Effect.gen(function* () {
          expect(yield* voice.speaker(false)).toEqual({
            engine: "kokoro",
            voice: "af_heart",
            speed: 1.1,
          });
          expect(yield* voice.speaker(false, { voice: "bm_george", speed: 0.9 })).toEqual({
            engine: "kokoro",
            voice: "bm_george",
            speed: 0.9,
          });
        }),
    );
  }),
);

it.effect("while Kokoro downloads, a Mac reply falls back to Apple", () =>
  run(
    { settings: { tandemVoiceReplies: true, tandemVoiceEngine: "kokoro" } },
    ({ voice, downloads }) =>
      Effect.gen(function* () {
        expect(yield* voice.speaker(false)).toEqual({ engine: "apple" });
        expect(yield* Deferred.await(downloads)).toBe("kokoro-82m");
      }),
  ),
);

it.effect("choosing Kokoro in settings starts its download", () =>
  run({}, ({ settings, downloads }) =>
    Effect.gen(function* () {
      yield* settings.updateSettings({ tandemVoiceEngine: "kokoro" });
      expect(yield* Deferred.await(downloads)).toBe("kokoro-82m");
    }),
  ),
);

it.effect("on Windows Kokoro is the voice, so turning replies on starts its download", () =>
  run({ platform: "win32" }, ({ voice, settings, downloads }) =>
    Effect.gen(function* () {
      expect((yield* voice.handle({ action: "get" })).engine).toBe("kokoro");
      yield* settings.updateSettings({ tandemVoiceReplies: true });
      expect(yield* Deferred.await(downloads)).toBe("kokoro-82m");
    }),
  ),
);
