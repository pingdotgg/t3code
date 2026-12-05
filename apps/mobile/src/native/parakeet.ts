import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";

export type ParakeetStatus =
  | "unsupported"
  | "not-downloaded"
  | "incomplete"
  | "downloading"
  | "preparing"
  | "ready";

export type ParakeetState = {
  readonly status: ParakeetStatus;
  /** 0–1 while downloading. */
  readonly progress?: number;
  /** "cpu" on 4 GB devices older than A15, where Parakeet runs slower. */
  readonly computeUnits: "neural-engine" | "cpu" | "unsupported";
};

/** On-device Parakeet v3. Only iOS has it; elsewhere the module is null. */
export type ParakeetModel = {
  readonly getState: () => ParakeetState;
  readonly subscribe: (listener: (state: ParakeetState) => void) => () => void;
  /** Resolves with a message to show when it failed, or null when it finished or was stopped. */
  readonly download: () => Promise<string | null>;
  readonly cancelDownload: () => Promise<void>;
  readonly remove: () => Promise<void>;
  /** True while a dictation that started on Parakeet is recording or transcribing. */
  readonly isInUse: () => boolean;
  readonly transcriber: () => VoiceTranscriber;
};

export const parakeetModel: ParakeetModel | null = null;
