export interface SilentInput {
  readonly uid: string;
  readonly name: string;
  readonly type: string;
}

export type RecordingSilenceEvent =
  | {
      readonly state: "silent";
      readonly reason: "blocked" | "no-sound";
      readonly input: SilentInput | null;
    }
  | { readonly state: "switched"; readonly from: SilentInput; readonly missingMs: number }
  | { readonly state: "sound"; readonly missingMs: number };

/** The native silence watch (Android only, in the T3VoiceTranscription module). */
export interface RecordingSilenceModule {
  /** False for a recorder it cannot watch. */
  watchRecordingSilence(recorder: object): boolean;
  feedRecordingLevel(level: number | null): void;
  acknowledgeRecordingSilence(): void;
  stopRecordingSilenceWatch(): void;
  showRecordingSilenceNotice(channel: string, title: string, text: string): void;
  hideRecordingSilenceNotice(): void;
  addListener(
    event: "onRecordingSilence",
    listener: (event: RecordingSilenceEvent) => void,
  ): { remove(): void };
}

export const recordingSilenceModule: RecordingSilenceModule | null = null;
