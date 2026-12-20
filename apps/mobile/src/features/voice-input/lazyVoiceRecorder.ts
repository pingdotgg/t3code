import { msg } from "gt-react-native";

import { translatableError } from "@t3tools/client-runtime/errors";
import {
  throwIfVoiceTranscriptionAborted,
  type VoiceRecorder,
} from "@t3tools/client-runtime/voice-input";

type Subscription = { remove(): void };
type RecordingDestination = "local" | "environment";

export interface VoiceRecordingInput {
  readonly uid: string;
  readonly name: string;
  readonly type: string;
}

export interface NativeVoiceRecorder<TStatus, TRecorderState> {
  readonly uri: string | null;
  prepareToRecordAsync(): Promise<void>;
  record(): void;
  stop(): Promise<void>;
  getStatus(): TRecorderState;
  addListener(
    eventName: "recordingStatusUpdate",
    listener: (status: TStatus) => void,
  ): Subscription;
  getAvailableInputs(): ReadonlyArray<VoiceRecordingInput>;
  setInput(uid: string): void | Promise<void>;
  cancelInputSelection?(): void;
  release(): void;
}

export interface LazyVoiceRecorder<TRecorderState> extends VoiceRecorder {
  getStatus(): TRecorderState | null;
  hasSelectedInput(): boolean;
  release(): void;
}

/** Construct lazily: cold startup blocks JS for tens of milliseconds and most composers never record. */
export function createLazyVoiceRecorder<TStatus, TRecorderState>(input: {
  readonly getDestination: () => RecordingDestination;
  readonly create: (
    destination: RecordingDestination,
  ) => NativeVoiceRecorder<TStatus, TRecorderState>;
  readonly onStatus: (status: TStatus) => void;
  readonly selectInput?: (inputs: ReadonlyArray<VoiceRecordingInput>) => VoiceRecordingInput | null;
}): LazyVoiceRecorder<TRecorderState> {
  let recorder: NativeVoiceRecorder<TStatus, TRecorderState> | null = null;
  let selectedUid: string | null = null;
  let destination: RecordingDestination | null = null;
  let subscription: Subscription | null = null;
  let retired: NativeVoiceRecorder<TStatus, TRecorderState> | null = null;
  let retiredUri: string | null = null;
  let pending: Promise<unknown> = Promise.resolve();
  let abandonInputSelection: (() => void) | null = null;

  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending = Promise.allSettled([pending, promise]).then(() => undefined);
    return promise;
  };

  const release = () => {
    const released = recorder;
    if (!released) return;
    abandonInputSelection?.();
    recorder = null;
    subscription?.remove();
    subscription = null;
    retired = released;
    void pending.then(() => {
      if (retired === released) {
        retiredUri = released.uri;
        retired = null;
      }
      released.release();
    });
  };

  return {
    get uri() {
      if (recorder) return recorder.uri;
      return retired ? retired.uri : retiredUri;
    },
    prepareToRecordAsync(signal) {
      selectedUid = null;
      const next = input.getDestination();
      if (next !== destination) release();
      if (!recorder) {
        recorder = input.create(next);
        destination = next;
        subscription = recorder.addListener("recordingStatusUpdate", input.onStatus);
      }
      const prepared = recorder;
      return track(
        prepared.prepareToRecordAsync().then(async () => {
          if (signal) throwIfVoiceTranscriptionAborted(signal);
          if (!input.selectInput) return;
          let selected: VoiceRecordingInput | null;
          try {
            selected = input.selectInput(prepared.getAvailableInputs());
          } catch {
            return;
          }
          if (!selected) return;
          const uid = selected.uid;
          selectedUid = uid;
          // Expo never settles a canceled coroutine function's promise, so stop waiting on abort.
          const abandoned = Promise.withResolvers<void>();
          const abandon = () => {
            prepared.cancelInputSelection?.();
            abandoned.resolve();
          };
          signal?.addEventListener("abort", abandon, { once: true });
          abandonInputSelection = abandon;
          try {
            await Promise.race([
              new Promise<void>((resolve) => resolve(prepared.setInput(uid))).catch(() => {}),
              abandoned.promise,
            ]);
            if (signal) throwIfVoiceTranscriptionAborted(signal);
          } finally {
            signal?.removeEventListener("abort", abandon);
            if (abandonInputSelection === abandon) abandonInputSelection = null;
          }
        }),
      );
    },
    record() {
      if (!recorder) throw translatableError(msg("The voice recorder isn’t ready. Try again."));
      recorder.record();
    },
    stop() {
      return recorder ? track(recorder.stop()) : Promise.resolve();
    },
    hasSelectedInput() {
      if (!recorder || !selectedUid) return true;
      try {
        return recorder.getAvailableInputs().some((device) => device.uid === selectedUid);
      } catch {
        return false;
      }
    },
    getStatus() {
      return recorder ? recorder.getStatus() : null;
    },
    release,
  };
}
