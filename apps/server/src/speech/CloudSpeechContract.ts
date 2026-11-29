import type * as Stream from "effect/Stream";
import type { SpeechSynthesisPart } from "./CloudSpeech.ts";
import type {
  CloudSpeechKeys,
  CloudSpeechSynthesisProvider,
  SpeechSynthesisRequest,
  SpeechSynthesisCatalog,
  SpeechSynthesisError,
  CloudSpeechModel,
  CloudSpeechProvider,
  CloudSpeechError,
  ServerSettingsError,
  SecretReference,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { SpeechInvalidAudioError } from "./SpeechServiceContract.ts";

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly synthesisModels: (
      provider: CloudSpeechSynthesisProvider,
    ) => Effect.Effect<SpeechSynthesisCatalog, SpeechSynthesisError | ServerSettingsError>;
    /** MP3 that streams through as the provider produces it, with word timings where it has them. */
    readonly stream: (
      provider: CloudSpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError | ServerSettingsError>;
    readonly configured: Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
  // @effect-diagnostics-next-line deterministicKeys:off -- Preserve the service identity across the implementation split.
>()("t3/speech/CloudSpeech") {}
