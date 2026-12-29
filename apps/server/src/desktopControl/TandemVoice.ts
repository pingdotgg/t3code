/**
 * Who reads Tandem's replies aloud, and the `tandem_voice` tool's settings. Kokoro runs through
 * the Read Aloud engine (`LocalSpeechSynthesis`), so its weights, checksums and runtime are the
 * ones Read Aloud already downloads; this file adds no second copy.
 */
import { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import { EMPTY_SPEECH_SYNTHESIS_CATALOG, SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  TANDEM_KOKORO_MODEL_ID,
  TANDEM_KOKORO_VOICES,
  TANDEM_VOICE_SPEED_MAX,
  TANDEM_VOICE_SPEED_MIN,
  type TandemSpeechModelInstall,
  type TandemVoiceInput,
  type TandemVoicePreviewInput,
  type TandemVoiceState,
} from "@t3tools/contracts/tandemVoice";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../serverSettings.ts";
import * as LocalSpeechSynthesis from "../speech/LocalSpeechSynthesis.ts";
import { tandemSpeechText } from "./TandemVoiceText.ts";

export type ReplySpeaker =
  | { readonly engine: "apple" }
  | { readonly engine: "kokoro"; readonly voice: string; readonly speed: number };

export interface KokoroAudio {
  readonly pcm: Int16Array;
  readonly rate: number;
}

export class TandemVoice extends Context.Service<
  TandemVoice,
  {
    readonly state: Effect.Effect<TandemVoiceState>;
    readonly handle: (
      input: TandemVoiceInput,
    ) => Effect.Effect<TandemVoiceState, DesktopControlUnavailableError>;
    /**
     * Who reads a reply aloud now, or null to only show it. `aloud` is the reply's own request;
     * `choice` overrides the saved voice for a preview. Starts Kokoro's download when it is chosen
     * but missing, and meanwhile answers with Apple on a Mac.
     */
    readonly speaker: (
      aloud: boolean,
      choice?: TandemVoicePreviewInput,
    ) => Effect.Effect<ReplySpeaker | null>;
    /** Kokoro's audio for `text`, one piece per sentence or clause as each is synthesized. */
    readonly kokoro: (
      text: string,
      voice: string,
      speed: number,
    ) => Stream.Stream<KokoroAudio, SpeechSynthesisError>;
  }
>()("t3/desktopControl/TandemVoice") {}

const refuse = (reason: string) => new DesktopControlUnavailableError({ reason });

const knownVoice = (id: string) => TANDEM_KOKORO_VOICES.some((entry) => entry.id === id);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const synthesis = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const appleVoice = platform === "darwin";

  const current = settings.getSettings.pipe(Effect.orDie);

  const install = Effect.gen(function* () {
    const catalog = yield* synthesis.catalog;
    const model = catalog.models.find((entry) => entry.id === TANDEM_KOKORO_MODEL_ID);
    if (model?.install === undefined) {
      return {
        state: "unavailable",
        reason: catalog.error ?? "Local speech models do not run on this machine.",
      } satisfies TandemSpeechModelInstall;
    }
    const { state, size, downloaded } = model.install;
    return {
      state: state === "verifying" ? "downloading" : state,
      ...(state === "installed" ? {} : { totalBytes: size }),
      ...(downloaded === undefined || state === "installed" ? {} : { downloadedBytes: downloaded }),
    } satisfies TandemSpeechModelInstall;
  });

  // Fetches the weights in the background, then loads them so the first reply starts quickly.
  const ensureKokoro = Effect.gen(function* () {
    const kokoro = yield* install;
    if (kokoro.state === "installed") {
      yield* synthesis.prepare(TANDEM_KOKORO_MODEL_ID).pipe(Effect.forkIn(scope));
      return true;
    }
    if (kokoro.state === "downloadable") {
      yield* synthesis.download(TANDEM_KOKORO_MODEL_ID).pipe(
        Effect.andThen(synthesis.prepare(TANDEM_KOKORO_MODEL_ID)),
        Effect.tapError((error) =>
          Effect.logWarning("Tandem could not download Kokoro.", { error: error._tag }),
        ),
        Effect.ignore,
        Effect.forkIn(scope),
      );
    }
    return false;
  });

  const describe = (saved: ServerSettings, withVoices = false) =>
    install.pipe(
      Effect.map((kokoro): TandemVoiceState => ({
        enabled: saved.tandemVoiceReplies,
        engine: appleVoice ? saved.tandemVoiceEngine : "kokoro",
        voice: saved.tandemVoiceKokoroVoice,
        speed: saved.tandemVoiceSpeed,
        liveVoice: saved.desktopControlVoiceProvider === "gemini_live",
        kokoro,
        ...(withVoices ? { voices: TANDEM_KOKORO_VOICES } : {}),
      })),
    );

  const save = (patch: Parameters<typeof settings.updateSettings>[0]) =>
    settings
      .updateSettings(patch)
      .pipe(Effect.mapError((error) => refuse(`Could not save the voice: ${error.message}`)));

  const handle = Effect.fn("TandemVoice.handle")(function* (input: TandemVoiceInput) {
    switch (input.action) {
      case "get":
        return yield* describe(yield* current);
      case "list_voices":
        return yield* describe(yield* current, true);
      case "set_enabled": {
        if (input.enabled === undefined) return yield* refuse("set_enabled needs enabled.");
        return yield* describe(yield* save({ tandemVoiceReplies: input.enabled }));
      }
      case "set_voice": {
        const engine = input.engine ?? (input.voice === undefined ? undefined : "kokoro");
        if (input.voice !== undefined && !knownVoice(input.voice)) {
          return yield* refuse(
            `No Kokoro voice ${input.voice}. Use one of: ${TANDEM_KOKORO_VOICES.map((entry) => entry.id).join(", ")}.`,
          );
        }
        if (
          input.speed !== undefined &&
          !(input.speed >= TANDEM_VOICE_SPEED_MIN && input.speed <= TANDEM_VOICE_SPEED_MAX)
        ) {
          return yield* refuse(
            `Speed must be ${TANDEM_VOICE_SPEED_MIN} to ${TANDEM_VOICE_SPEED_MAX}.`,
          );
        }
        if (engine === "apple" && !appleVoice) {
          return yield* refuse("Apple's voice exists only on a Mac. Use engine kokoro here.");
        }
        const saved = yield* save({
          ...(engine === undefined ? {} : { tandemVoiceEngine: engine }),
          ...(input.voice === undefined ? {} : { tandemVoiceKokoroVoice: input.voice }),
          ...(input.speed === undefined ? {} : { tandemVoiceSpeed: input.speed }),
        });
        if (saved.tandemVoiceEngine === "kokoro") yield* ensureKokoro;
        return yield* describe(saved);
      }
    }
  });

  const speaker = Effect.fn("TandemVoice.speaker")(function* (
    aloud: boolean,
    choice?: TandemVoicePreviewInput,
  ) {
    const saved = yield* current;
    if (!aloud && !saved.tandemVoiceReplies && choice === undefined) return null;
    // Kokoro is the only voice where there is no Apple one.
    const engine = appleVoice ? (choice?.engine ?? saved.tandemVoiceEngine) : "kokoro";
    const apple: ReplySpeaker | null = appleVoice ? { engine: "apple" } : null;
    if (engine === "apple") return apple;
    if (!(yield* ensureKokoro)) return apple;
    const voice = choice?.voice ?? saved.tandemVoiceKokoroVoice;
    return {
      engine: "kokoro",
      voice: knownVoice(voice) ? voice : TANDEM_KOKORO_VOICES[0]!.id,
      speed: choice?.speed ?? saved.tandemVoiceSpeed,
    } satisfies ReplySpeaker;
  });

  const kokoro = (text: string, voice: string, speed: number) => {
    const spoken = tandemSpeechText(text);
    return spoken === ""
      ? Stream.empty
      : synthesis
          .stream({ text: spoken, model: TANDEM_KOKORO_MODEL_ID, voice, speed, language: "en" })
          .pipe(
            Stream.filter(
              (part): part is Extract<typeof part, KokoroAudio> =>
                !(part instanceof Uint8Array) && "pcm" in part,
            ),
            Stream.map(({ pcm, rate }): KokoroAudio => ({ pcm, rate })),
          );
  };

  // Every way of choosing Kokoro (any client's settings, the tool, a settings file) starts its download.
  // Subscribed now, so a change made right after construction is not missed.
  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.map(
      (saved) => saved.tandemVoiceEngine === "kokoro" || (!appleVoice && saved.tandemVoiceReplies),
    ),
    Stream.changes,
    Stream.filter((wanted) => wanted),
    Stream.runForEach(() => ensureKokoro),
    Effect.forkScoped,
  );

  return TandemVoice.of({ state: current.pipe(Effect.flatMap(describe)), handle, speaker, kokoro });
});

export const layer = Layer.effect(TandemVoice, make);

/**
 * The real service over an in-memory Kokoro, for tests: `installed` or downloadable, `download`
 * seeing each install start, and the `audio` every synthesis yields.
 */
export const layerTest = (options: {
  readonly installed?: boolean;
  readonly download?: (modelId: string) => Effect.Effect<void>;
  readonly audio?: ReadonlyArray<KokoroAudio>;
  readonly platform?: NodeJS.Platform;
}) => {
  const catalog = {
    ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
    models: [
      {
        id: TANDEM_KOKORO_MODEL_ID,
        name: "Kokoro",
        voices: TANDEM_KOKORO_VOICES.map((entry) => entry.id),
        install: options.installed
          ? { state: "installed" as const, size: 207_934_720 }
          : { state: "downloadable" as const, size: 226_845_969 },
      },
    ],
  };
  const missing = new SpeechSynthesisError({ provider: "local", reason: "missing-model" });
  return layer.pipe(
    Layer.provide(
      Layer.succeed(
        LocalSpeechSynthesis.LocalSpeechSynthesis,
        LocalSpeechSynthesis.LocalSpeechSynthesis.of({
          catalog: Effect.succeed(catalog),
          download: Effect.fn("TandemVoice.test.download")(function* (modelId) {
            yield* options.download?.(modelId) ?? Effect.void;
            return catalog;
          }),
          cancel: Effect.fn("TandemVoice.test.cancel")(function* () {
            return yield* Effect.succeed(catalog);
          }),
          prepare: Effect.fn("TandemVoice.test.prepare")(function* () {
            yield* Effect.void;
          }),
          link: Effect.fn("TandemVoice.test.link")(function* () {
            return yield* Effect.succeed(catalog);
          }),
          remove: Effect.fn("TandemVoice.test.remove")(function* () {
            return yield* Effect.succeed(catalog);
          }),
          stream: () =>
            Stream.fromIterable(
              (options.audio ?? []).map((audio) => ({
                ...audio,
                startSeconds: 0,
                span: { start: 0, end: 0 },
              })),
            ),
          wordTiming: Effect.undefined,
          align: Effect.fn("TandemVoice.test.align")(function* () {
            return yield* missing;
          }),
        }),
      ),
    ),
    Layer.provide(Layer.succeed(HostProcess.Platform, options.platform ?? "darwin")),
  );
};
