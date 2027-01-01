import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3Voice";

export interface VoiceRecordingSample {
  readonly durationMillis: number;
  /** Average power in dBFS, about -160 (silence) to 0. */
  readonly metering: number;
}

export type HourCycle = "h12" | "h23";

/** An audio input route reported by the OS (port types match apps/mobile's microphonePriority). */
export interface VoiceAudioInput {
  readonly uid: string;
  readonly name: string;
  readonly type: string;
}

/** Dictation for the composer: a recorder, PCM decoder, audio route picker, and Apple on-device speech (iOS 26+). */
@iOS({ language: "swift", implementation: { className: "HybridT3Voice" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3Voice" } })
export declare class T3Voice extends HybridObject {
  public constructor();

  /** `granted`, `denied` (Settings only) or `undetermined`. */
  microphonePermission(): string;
  /** Asks once; resolves whether access is granted. */
  requestMicrophonePermission(): Promise<boolean>;

  /** Activates the recording audio session so external/Bluetooth routes can be queried and selected. */
  configureRecordingSession(allowBluetooth: boolean): Promise<void>;
  /** Connected microphone inputs; on iOS, call after `configureRecordingSession` to include Bluetooth/wired routes. */
  availableInputs(): VoiceAudioInput[];
  /** Routes recording to `uid` (empty string resets to system default). */
  setPreferredInput(uid: string): Promise<void>;
  /** Keeps the display awake while recording. */
  setKeepAwake(enabled: boolean): void;

  /** Prepares a new recording file; resolves its path. */
  prepareRecording(): Promise<string>;
  /** Starts capturing into the prepared file until `stopRecording`. */
  startRecording(): void;
  stopRecording(): Promise<void>;
  /** The live recording's length and level, or `undefined` when not capturing. */
  sampleRecording(): VoiceRecordingSample | undefined;
  /** Deactivates the record session so other audio resumes. */
  releaseRecording(): Promise<void>;
  deleteRecording(path: string): void;
  /** Original recording bytes for hosts accepting the native format. */
  readRecording(path: string): Promise<ArrayBuffer>;
  /** Decodes a finished recording file into 16 kHz mono signed 16-bit little-endian PCM bytes. */
  decodeRecording(path: string): Promise<ArrayBuffer>;

  /** Whether this device has Apple's on-device transcriber. Languages are known only after prepare. */
  isAppleSpeechAvailable(): boolean;
  /**
   * Whether on-device transcription can run: `isAppleSpeechAvailable` on iOS; on Android the
   * recognizer must also have a language installed or offered, which an emulator image lacks.
   */
  hasOnDeviceSpeech(): Promise<boolean>;
  /** The user's preferred languages, most preferred first. */
  preferredLocales(): string[];
  /** The device's own locale with its region, as the OS spells it (`en_US@rg=czzzzz` on iOS). */
  regionalLocale(): string;
  /** The clock the user chose in system settings, or undefined when it is the region's own. */
  hourCycleOverride(): HourCycle | undefined;
  /** Installs the model for `locale` if needed; resolves the matched locale, or undefined when unsupported. */
  prepareAppleSpeech(locale: string): Promise<string | undefined>;
  transcribeWithAppleSpeech(path: string, locale: string): Promise<string>;
}
