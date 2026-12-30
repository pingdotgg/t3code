/** Settings > Tandem > Voice on every client: who reads replies aloud, and in which voice. */
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { EnvironmentSpeechModel } from "@t3tools/contracts/speech";
import type {
  TandemSpeechModelInstall,
  TandemKokoroVoice,
  TruSphereVoiceAvailability,
} from "@t3tools/contracts/tandemVoice";
import { DEFAULT_SPEECH_MODEL_ID, speechModelDownloadPercent } from "@t3tools/shared/speech";
import { type M, mSource, msg } from "gt-i18n";

import { effectiveTandemVoiceProvider, tandemVoiceProviderOptions } from "./tandemSettings.ts";

/** One picker for both settings: Gemini Live listens and answers; Apple and Kokoro only answer. */
export type TandemReplyEngineChoice = "apple" | "kokoro" | "gemini_live";

export interface TandemReplyEngineOption {
  readonly id: TandemReplyEngineChoice;
  readonly label: string;
}

/** Speeds offered in the pane; Kokoro takes 0.7 to 1.5. */
export const TANDEM_VOICE_SPEED_OPTIONS = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5] as const;

/** `os` is the server's platform: Apple's voice and Gemini Live need the Mac pill. */
export function tandemReplyEngineOptions(
  os: string | undefined,
  availability: TruSphereVoiceAvailability | null | undefined,
  resolve: M = mSource,
): ReadonlyArray<TandemReplyEngineOption> {
  const mac = os === "darwin";
  const kokoro = { id: "kokoro", label: resolve(msg("Kokoro (on this machine)")) } as const;
  if (!mac) return [kokoro];
  const gemini = tandemVoiceProviderOptions(availability, resolve).find(
    (option) => option.id === "gemini_live",
  );
  return [
    { id: "apple", label: resolve(msg("Apple (on this Mac)")) },
    kokoro,
    ...(gemini ? [{ id: "gemini_live" as const, label: gemini.label }] : []),
  ];
}

/** Off a Mac, Kokoro whatever is saved, since there is no Apple voice there. */
export function tandemReplyEngineChoice(
  os: string | undefined,
  settings: Pick<ServerSettings, "desktopControlVoiceProvider" | "tandemVoiceEngine">,
  availability: TruSphereVoiceAvailability | null | undefined,
): TandemReplyEngineChoice {
  if (os !== "darwin") return "kokoro";
  return effectiveTandemVoiceProvider(settings.desktopControlVoiceProvider, availability) ===
    "gemini_live"
    ? "gemini_live"
    : settings.tandemVoiceEngine;
}

/** Picking Apple or Kokoro also puts listening back on Apple speech. */
export function tandemReplyEnginePatch(choice: TandemReplyEngineChoice): ServerSettingsPatch {
  return choice === "gemini_live"
    ? { desktopControlVoiceProvider: "gemini_live" }
    : { desktopControlVoiceProvider: "apple", tandemVoiceEngine: choice };
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

/** One local speech model's install state (Kokoro today; Parakeet can share the row). */
export function tandemSpeechModelStatus(
  name: string,
  install: TandemSpeechModelInstall,
  resolve: M = mSource,
): string {
  switch (install.state) {
    case "installed":
      return resolve(msg`${{ name }} runs on this machine.`);
    case "downloading": {
      const percent =
        install.totalBytes && install.downloadedBytes !== undefined
          ? Math.floor((install.downloadedBytes / install.totalBytes) * 100)
          : 0;
      return resolve(msg`Downloading ${{ name }}… ${{ percent }}%`);
    }
    case "downloadable": {
      const size = megabytes(install.totalBytes ?? 0);
      return resolve(msg`Downloads ${{ size }} MB the first time it is used.`);
    }
    case "unavailable":
      return install.reason ?? resolve(msg`${{ name }} does not run on this machine.`);
  }
}

/**
 * The model the live session hears with on a Windows server, and what can be done about it. `problem` is
 * why the last request failed, which a download still running can outlive.
 */
export function tandemHearingModel(
  models: ReadonlyArray<EnvironmentSpeechModel>,
  problem: string | null,
  resolve: M = mSource,
): {
  readonly id: string;
  readonly status: string;
  readonly action: "download" | "cancel" | null;
} | null {
  const model = models.find(({ id }) => id === DEFAULT_SPEECH_MODEL_ID);
  if (model === undefined) return null;
  const { id, state, size, downloaded } = model;
  const running = (progress: string) =>
    ({
      id,
      status: problem === null ? progress : `${progress} ${problem}`,
      action: "cancel",
    }) as const;
  switch (state) {
    case "installed":
      return {
        id,
        status: resolve(
          msg("It can hear English on its own when TruSphere isn't there to listen."),
        ),
        action: null,
      };
    case "verifying":
      return running(resolve(msg("Checking its speech model…")));
    case "downloading": {
      const percent = speechModelDownloadPercent(downloaded ?? 0, size);
      return running(resolve(msg`Downloading its speech model… ${{ percent }}%`));
    }
    case "downloadable":
      return {
        id,
        status:
          problem ??
          resolve(
            msg`Download its speech model (${{ size: megabytes(size) }} MB) so it can hear English on its own when TruSphere isn't there to listen.`,
          ),
        action: "download",
      };
  }
}

export function tandemVoiceLabel(voice: TandemKokoroVoice): string {
  return `${voice.name} · ${voice.accent}, ${voice.gender}`;
}

export function tandemVoiceSpeedLabel(speed: number): string {
  return `${speed}×`;
}
