import type { EnvironmentSpeechModel } from "@t3tools/contracts/speech";
import catalog from "./catalog.json" with { type: "json" };

export type SpeechModel = {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  readonly description: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  readonly languages: readonly string[];
  readonly accuracy: number;
  readonly speed: number;
  readonly benchmark: NonNullable<EnvironmentSpeechModel["benchmark"]>;
  readonly recommended: boolean;
  readonly supportsStreaming: boolean;
  readonly supportsLanguageDetection: boolean;
  readonly supportsTranslation: boolean;
  readonly writesTraditionalChinese: boolean;
  /** Earlier upstream files of this model that stay usable, whoever installed them. */
  readonly superseded?: ReadonlyArray<Pick<SpeechModel, "size" | "sha256">>;
};

const SUPERSEDED_FILES: Readonly<Partial<Record<string, NonNullable<SpeechModel["superseded"]>>>> =
  {
    // Revision 5eaf945c, which catalogs installed before moving to a newer upstream revision.
    "handy-computer/whisper-large-v3-turbo-gguf": [
      {
        size: 886381760,
        sha256: "b2e30cc286bc9f3aba4db9099fc7403543497c05ce7100d0d83091ddfd25a183",
      },
      // Revision d222c9f6, which Hex installs. Same weights, but its metadata wrongly claims translation.
      {
        size: 886381824,
        sha256: "d5e65f2b0828802ae2c231673d31982cebe3a778c95d9494a9f3efee6bd17448",
      },
    ],
  };

// Converting these transcripts from Simplified again would corrupt them (干擾 -> 幹擾).
const TRADITIONAL_CHINESE_MODEL_IDS: ReadonlySet<string> = new Set([
  "handy-computer/Breeze-ASR-25-gguf",
]);

// Scores remain required by the wire schema but are not displayed.
export const SPEECH_MODELS: readonly SpeechModel[] = catalog.models.map((model) => {
  const superseded = SUPERSEDED_FILES[model.id];
  return {
    ...model,
    accuracy: 0,
    speed: 0,
    writesTraditionalChinese: TRADITIONAL_CHINESE_MODEL_IDS.has(model.id),
    ...(superseded ? { superseded } : {}),
  };
});

export const DEFAULT_SPEECH_MODEL_ID = "handy-computer/parakeet-unified-en-0.6b-gguf";
export const getSpeechModel = (modelId: string): SpeechModel | undefined =>
  SPEECH_MODELS.find((model) => model.id === modelId);

export { effectiveSpeechLanguage } from "@t3tools/shared/speech";
