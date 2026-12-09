import { useAtomValue } from "@effect/atom-react";
import {
  MOBILE_VOICE_INPUT_BEHAVIOR,
  VOICE_RECORDING_LIMIT_SECONDS,
  VoiceInputController,
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  voiceInputBlocksSubmission,
  type PreparedVoiceTranscription,
  type VoiceDraftSnapshot,
  type VoiceInputPhase,
  type VoiceInputState,
  type VoiceRecorder,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useSyncExternalStore } from "react";

import { m as mNow } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  availableServerVoiceOptionsAtom,
  getNativeVoice,
  voiceRouteAtom,
} from "../../state/voice.ts";
import {
  type MicrophoneEntry,
  microphoneOrder,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "./microphonePriority.ts";

const LEVEL_COUNT = 7;
const METERING_INTERVAL_MS = 80;
const NOISE_FLOOR_DECIBELS = -60;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(LEVEL_COUNT).fill(0);
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

export function deviceMicrophoneOrder(
  saved?: ReadonlyArray<MicrophoneEntry>,
): ReadonlyArray<MicrophoneEntry> {
  return microphoneOrder(saved, Platform.OS === "android" ? "android" : "ios");
}

/** Decibels to 0–1 above a -60 dB floor, the curve apps/mobile meters with. */
function normalizeDecibels(decibels: number): number {
  if (!Number.isFinite(decibels) || decibels <= NOISE_FLOOR_DECIBELS) return 0;
  if (decibels >= 0) return 1;
  const floor = 10 ** (NOISE_FLOOR_DECIBELS / 20);
  return Math.sqrt((10 ** (decibels / 20) - floor) / (1 - floor));
}

/** The first of the user's languages Apple's on-device model supports. */
async function prepareAppleLocale(signal: AbortSignal): Promise<string> {
  const voice = getNativeVoice();
  for (const locale of voice.preferredLocales()) {
    let supported: string | undefined;
    try {
      supported = await voice.prepareAppleSpeech(locale);
    } catch (cause) {
      throwIfVoiceTranscriptionAborted(signal);
      throw new VoiceTranscriptionError({
        code: "preparation-failed",
        message: mNow(msg("Voice transcription could not prepare this language.")),
        cause,
      });
    }
    throwIfVoiceTranscriptionAborted(signal);
    if (supported !== undefined) return supported;
  }
  throw new VoiceTranscriptionError({
    code: "unsupported-locale",
    message: mNow(msg("Voice transcription does not support any of your languages.")),
  });
}

const appleTranscriber: VoiceTranscriber = {
  async prepare({ signal }): Promise<PreparedVoiceTranscription> {
    throwIfVoiceTranscriptionAborted(signal);
    const voice = getNativeVoice();
    if (!voice.isAppleSpeechAvailable()) {
      throw new VoiceTranscriptionError({
        code: "unavailable",
        message: mNow(
          msg`Voice transcription requires a supported device with ${{ platform: "iOS 26" }} or later.`,
        ),
      });
    }
    // The model downloads while recording; transcription waits for it.
    let locale = "auto";
    const model = prepareAppleLocale(signal).then((supported) => (locale = supported));
    void model.catch(() => {});
    return {
      get locale() {
        return locale;
      },
      start: async () => {
        await model;
        return null;
      },
      transcribe: async (path, { signal: transcribeSignal }) => {
        const resolved = await model;
        try {
          const text = await voice.transcribeWithAppleSpeech(path, resolved);
          throwIfVoiceTranscriptionAborted(transcribeSignal);
          return text;
        } catch (cause) {
          throwIfVoiceTranscriptionAborted(transcribeSignal);
          if (isVoiceTranscriptionError(cause)) throw cause;
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            message: mNow(msg("Voice transcription failed.")),
            cause,
          });
        }
      },
    };
  },
};

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly label: string;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly commitDraft: (text: string, selection: VoiceDraftSnapshot["selection"]) => void;
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly levels: ReadonlyArray<number>;
  readonly focusedOwners: ReadonlySet<string>;
};

const EMPTY_SNAPSHOT: VoiceInputSnapshot = {
  state: IDLE_STATE,
  ownerKey: null,
  label: null,
  elapsedSeconds: 0,
  levels: SILENT_LEVELS,
  focusedOwners: new Set(),
};

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}

/**
 * The app's single global voice session (matching RN's VoiceInputProvider + VoiceInputSession).
 * Lazily created on first dictation start so cold start never touches audio hardware.
 */
class GlobalVoiceSession {
  private controller: VoiceInputController | null = null;
  private target: VoiceInputTarget | null = null;
  private snapshot: VoiceInputSnapshot = EMPTY_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private meteringTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeRoute: (() => void) | null = null;
  private unsubscribeAppState: (() => void) | null = null;
  private requestingPermission = false;
  private readonly recorder: VoiceRecorder & { uri: string | null } = {
    uri: null,
    prepareToRecordAsync: async () => {
      this.recorder.uri = null;
      this.recorder.uri = await getNativeVoice().prepareRecording();
    },
    record: ({ forDuration }) => {
      getNativeVoice().startRecording(forDuration);
    },
    stop: () => getNativeVoice().stopRecording(),
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    if (this.snapshot.focusedOwners.has(ownerKey) === focused) return;
    const focusedOwners = new Set(this.snapshot.focusedOwners);
    if (focused) focusedOwners.add(ownerKey);
    else focusedOwners.delete(ownerKey);
    this.publish({ ...this.snapshot, focusedOwners });
  }

  start(target: VoiceInputTarget): Promise<void> {
    const controller = this.ensureController();
    if (voiceInputBlocksSubmission(controller.currentState)) return Promise.resolve();
    this.target = target;
    return controller.start();
  }

  stop(ownerKey?: string): void {
    if (ownerKey !== undefined && this.target?.ownerKey !== ownerKey) return;
    void this.controller?.stop();
  }

  cancel(ownerKey?: string | null): void {
    if (ownerKey !== undefined && ownerKey !== null && this.target?.ownerKey !== ownerKey) return;
    this.controller?.cancel();
  }

  retry(): Promise<void> {
    return this.target ? this.start(this.target) : Promise.resolve();
  }

  private ensureController(): VoiceInputController {
    if (this.controller !== null) return this.controller;
    this.unsubscribeRoute = appAtomRegistry.subscribe(voiceRouteAtom, () => {
      this.controller?.cancel();
    });
    this.unsubscribeAppState = onAppStateChange((state) => {
      if (state === "background" && !this.requestingPermission) {
        void this.controller?.appMovedToBackground();
      }
    });
    this.controller = new VoiceInputController({
      resolve: mNow,
      behavior: MOBILE_VOICE_INPUT_BEHAVIOR,
      recorder: this.recorder,
      getTranscriber: () => {
        const route = appAtomRegistry.get(voiceRouteAtom);
        if (route !== null) return route.transcriber;
        return isLocalAppleSpeechAvailable() ? appleTranscriber : null;
      },
      requestPermission: async () => {
        const voice = getNativeVoice();
        const current = voice.microphonePermission();
        if (current === "granted") return { granted: true, canAskAgain: true };
        if (current === "denied") return { granted: false, canAskAgain: false };
        this.requestingPermission = true;
        try {
          return { granted: await voice.requestMicrophonePermission(), canAskAgain: false };
        } finally {
          this.requestingPermission = false;
        }
      },
      configureRecording: async () => {
        const voice = getNativeVoice();
        const knownOrder = deviceMicrophoneOrder(readPreferences().microphones);
        const builtInFirst = Platform.OS === "ios" && knownOrder[0]?.kind === "builtIn";
        await voice.configureRecordingSession(!builtInFirst);
        const inputs = voice.availableInputs();
        const updatedOrder = rememberMicrophones(knownOrder, inputs);
        if (updatedOrder !== knownOrder) {
          void savePreferences({ microphones: updatedOrder });
        }
        const preferred = preferredMicrophoneInput(inputs, updatedOrder);
        await voice.setPreferredInput(preferred?.uid ?? "");
      },
      releaseRecording: () => getNativeVoice().releaseRecording(),
      deleteRecording: (path) => getNativeVoice().deleteRecording(path),
      readDraft: () => this.target?.readDraft() ?? null,
      commitDraft: (text, selection) => {
        this.target?.commitDraft(text, selection);
      },
      onStateChange: (state) => this.handleStateChange(state),
    });
    return this.controller;
  }

  private handleStateChange(state: VoiceInputState): void {
    const previousPhase = this.snapshot.state.phase;
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    let levels = this.snapshot.levels;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        levels = SILENT_LEVELS;
        elapsedSeconds = 0;
      }
    }
    this.publish({
      ...this.snapshot,
      state,
      ownerKey: this.target?.ownerKey ?? null,
      label: this.target?.label ?? null,
      elapsedSeconds,
      levels,
    });
    if (state.phase === "recording" && previousPhase !== "recording") {
      this.startRecordingActivity();
    }
  }

  private startRecordingActivity(): void {
    getNativeVoice().setKeepAwake(true);
    this.meteringTimer = setInterval(() => this.sampleRecording(), METERING_INTERVAL_MS);
    this.sampleRecording();
  }

  private stopRecordingActivity(): void {
    if (this.meteringTimer === null) return;
    clearInterval(this.meteringTimer);
    this.meteringTimer = null;
    getNativeVoice().setKeepAwake(false);
  }

  private sampleRecording(): void {
    const controller = this.controller;
    if (controller?.currentState.phase !== "recording") return;
    let sample: ReturnType<ReturnType<typeof getNativeVoice>["sampleRecording"]>;
    try {
      sample = getNativeVoice().sampleRecording();
    } catch {
      void controller.interruptRecording();
      return;
    }
    if (sample === undefined) {
      if (this.snapshot.elapsedSeconds >= VOICE_RECORDING_LIMIT_SECONDS - 1) {
        void controller.stop();
      } else {
        void controller.interruptRecording();
      }
      return;
    }
    const nextLevel = normalizeDecibels(sample.metering);
    const levelsChanged =
      nextLevel !== 0 || this.snapshot.levels.some((existing) => existing !== 0);
    const levels = levelsChanged
      ? [...this.snapshot.levels.slice(1), nextLevel]
      : this.snapshot.levels;
    const elapsedSeconds = Math.min(
      VOICE_RECORDING_LIMIT_SECONDS,
      Math.max(0, Math.floor(sample.durationMillis / 1_000)),
    );
    if (levelsChanged || elapsedSeconds !== this.snapshot.elapsedSeconds) {
      this.publish({ ...this.snapshot, levels, elapsedSeconds });
    }
  }

  private publish(next: VoiceInputSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  dispose(): void {
    this.unsubscribeRoute?.();
    this.unsubscribeRoute = null;
    this.unsubscribeAppState?.();
    this.unsubscribeAppState = null;
    this.stopRecordingActivity();
    this.controller?.dispose();
    this.controller = null;
  }
}

export const globalVoiceSession = new GlobalVoiceSession();

// apps/mobile's localVoiceTranscriberAtom: on Android unavailable until the first probe settles,
// and probed again on foreground because a language model can install while the app is away.
let localSpeechAvailable = false;
let localSpeechProbed = false;
let localSpeechProbeGeneration = 0;
const localSpeechListeners = new Set<() => void>();

function probeLocalSpeech(): void {
  const generation = ++localSpeechProbeGeneration;
  void Promise.resolve()
    .then(() => getNativeVoice().hasOnDeviceSpeech())
    .catch(() => false)
    .then((available) => {
      if (generation !== localSpeechProbeGeneration || available === localSpeechAvailable) return;
      localSpeechAvailable = available;
      for (const listener of localSpeechListeners) listener();
    });
}

let stopLocalSpeechAppState: (() => void) | null = null;

function subscribeLocalSpeech(listener: () => void): () => void {
  localSpeechListeners.add(listener);
  if (stopLocalSpeechAppState === null) {
    // Nothing watched the foreground while no one was subscribed.
    if (localSpeechProbed) probeLocalSpeech();
    stopLocalSpeechAppState = onAppStateChange((state) => {
      if (state === "active") probeLocalSpeech();
    });
  }
  return () => {
    localSpeechListeners.delete(listener);
    if (localSpeechListeners.size > 0) return;
    stopLocalSpeechAppState?.();
    stopLocalSpeechAppState = null;
  };
}

export function isLocalAppleSpeechAvailable(): boolean {
  if (!localSpeechProbed) {
    localSpeechProbed = true;
    // Apple's answer is immediate, so the mic is there on the composer's first frame.
    if (Platform.OS === "ios") {
      try {
        localSpeechAvailable = getNativeVoice().isAppleSpeechAvailable();
      } catch {
        localSpeechAvailable = false;
      }
    } else probeLocalSpeech();
  }
  return localSpeechAvailable;
}

export function useLocalSpeechAvailable(): boolean {
  return useSyncExternalStore(
    subscribeLocalSpeech,
    isLocalAppleSpeechAvailable,
    isLocalAppleSpeechAvailable,
  );
}

export function useGlobalVoiceInput() {
  const route = useAtomValue(voiceRouteAtom);
  const serverVoiceOptions = useAtomValue(availableServerVoiceOptionsAtom);
  const snapshot = useSyncExternalStore(
    globalVoiceSession.subscribe,
    globalVoiceSession.getSnapshot,
    globalVoiceSession.getSnapshot,
  );
  const localSpeech = useLocalSpeechAvailable();
  const isTranscriberAvailable = route !== null ? route.transcriber !== null : localSpeech;
  return {
    ...snapshot,
    isTranscriberAvailable,
    serverVoiceOptions,
    isAvailable: isTranscriberAvailable || serverVoiceOptions.length > 0,
    isBusy: voiceInputBlocksSubmission(snapshot.state),
    session: globalVoiceSession,
    stop: () => globalVoiceSession.stop(),
    cancel: () => globalVoiceSession.cancel(),
    retry: () => void globalVoiceSession.retry(),
  };
}
