import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3Voice";

export interface VoiceRecordingSample {
  readonly durationMillis: number;
  /** Average power in dBFS, about -160 (silence) to 0. */
  readonly metering: number;
}

/** Dictation for the composer: a recorder and Apple's on-device speech transcriber (iOS 26+). */
@iOS({ language: "swift", implementation: { className: "HybridT3Voice" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3Voice" } })
export declare class T3Voice extends HybridObject {
  public constructor();

  /** `granted`, `denied` (Settings only) or `undetermined`. */
  microphonePermission(): string;
  /** Asks once; resolves whether access is granted. */
  requestMicrophonePermission(): Promise<boolean>;

  /** Activates a record session and prepares a new file; resolves its path. */
  prepareRecording(): Promise<string>;
  /** Starts capturing into the prepared file, stopping by itself after `maxSeconds`. */
  startRecording(maxSeconds: number): void;
  stopRecording(): Promise<void>;
  /** The live recording's length and level, or `undefined` when not capturing. */
  sampleRecording(): VoiceRecordingSample | undefined;
  /** Deactivates the record session so other audio resumes. */
  releaseRecording(): Promise<void>;
  deleteRecording(path: string): void;

  /** Whether this device has Apple's on-device transcriber. Languages are known only after prepare. */
  isAppleSpeechAvailable(): boolean;
  /** The user's preferred languages, most preferred first. */
  preferredLocales(): string[];
  /** Installs the model for `locale` if needed; resolves the matched locale, or undefined when unsupported. */
  prepareAppleSpeech(locale: string): Promise<string | undefined>;
  transcribeWithAppleSpeech(path: string, locale: string): Promise<string>;
}
