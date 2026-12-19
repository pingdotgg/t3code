import { requireOptionalNativeModule, type NativeModule } from "expo";
import { Platform } from "react-native";

export type ScreenRecordingState = {
  readonly recording: boolean;
  /** The composer draft key passed to `start`. */
  readonly token: string | null;
  readonly startedAt: number | null;
};

export type FinishedScreenRecording =
  | {
      readonly token: string;
      readonly uri: string;
      readonly sizeBytes: number;
      readonly durationMs: number;
      readonly maxBytes: number;
      readonly reason: "stopped" | "limit" | "system";
    }
  | { readonly token: string; readonly error: string };

export type ScreenRecordingStartOptions = {
  readonly token: string;
  readonly maxBytes: number;
  readonly channelName: string;
  readonly title: string;
  readonly stopLabel: string;
};

type ScreenRecordingEvents = {
  onStateChange(state: ScreenRecordingState): void;
};

declare class T3ScreenRecordingModule extends NativeModule<ScreenRecordingEvents> {
  canDrawOverlays(): boolean;
  openOverlaySettings(): void;
  getState(): ScreenRecordingState;
  /** Resolves once recording has started; rejects with code `cancelled` when consent is declined. */
  start(options: ScreenRecordingStartOptions): Promise<ScreenRecordingState>;
  stop(): Promise<void>;
  takeFinishedRecording(): FinishedScreenRecording | null;
}

export const screenRecorder =
  Platform.OS === "android"
    ? requireOptionalNativeModule<T3ScreenRecordingModule>("T3ScreenRecording")
    : null;
