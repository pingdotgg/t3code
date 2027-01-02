import { useAtomValue } from "@effect/atom-react";
import {
  VoiceInputController,
  retriesKeptDictation,
  resolveVoiceInputState,
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  voiceInputBlocksSubmission,
  type PreparedVoiceTranscription,
  type VoiceDraftSnapshot,
  type VoiceRecordingHandler,
  type VoiceInputPhase,
  type VoiceInputState,
  type VoiceRecorder,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useSyncExternalStore } from "react";

import { translatableMessage } from "@t3tools/client-runtime/errors";
import { useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { whenLaunchSettled } from "../../platform/startupTrace.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  dictationEnabledAtom,
  disconnectedVoiceDestinationAtom,
  getNativeVoice,
  voiceGrantAtom,
  voiceRouteAtom,
} from "../../state/voice.ts";
import {
  allowsBluetoothMicrophone,
  isBluetoothMicrophoneInput,
  type MicrophoneEntry,
  microphoneOrder,
  preferBuiltInOverBluetooth,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "./microphonePriority.ts";
import { resolvePendingVoiceSend } from "./voiceInputPresentation.ts";

const LEVEL_COUNT = 128;
const METERING_INTERVAL_MS = 80;
const NO_SPEECH_NOTE_MS = 2_500;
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
        ...translatableMessage(msg("Voice transcription could not prepare this language.")),
        cause,
      });
    }
    throwIfVoiceTranscriptionAborted(signal);
    if (supported !== undefined) return supported;
  }
  throw new VoiceTranscriptionError({
    code: "unsupported-locale",
    ...translatableMessage(msg("Voice transcription does not support any of your languages.")),
  });
}

const appleTranscriber: VoiceTranscriber = {
  async prepare({ signal }): Promise<PreparedVoiceTranscription> {
    throwIfVoiceTranscriptionAborted(signal);
    const voice = getNativeVoice();
    if (!voice.isAppleSpeechAvailable()) {
      throw new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(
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
            ...translatableMessage(msg("Voice transcription failed.")),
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
  readonly recordingHandler: VoiceRecordingHandler | null;
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly levels: ReadonlyArray<number>;
  readonly focusedOwners: ReadonlySet<string>;
  /** A send waits until the recording or transcript is in the owner's draft. */
  readonly pendingSend: { readonly ownerKey: string; readonly committed: boolean } | null;
  readonly rawAudio: boolean;
  readonly silentBluetoothMicrophone: { readonly uid: string; readonly name: string } | null;
};

const EMPTY_SNAPSHOT: VoiceInputSnapshot = {
  state: IDLE_STATE,
  ownerKey: null,
  label: null,
  elapsedSeconds: 0,
  levels: SILENT_LEVELS,
  focusedOwners: new Set(),
  pendingSend: null,
  rawAudio: false,
  silentBluetoothMicrophone: null,
};

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}

const rawAudioEnabledAtom = Atom.make((get) => {
  const preferences = get(preferencesAtom);
  return preferences.dictationEnabled && preferences.rawAudioEnabled === true;
});

function canStartVoice(rawAudio: boolean): boolean {
  return appAtomRegistry.get(rawAudio ? rawAudioEnabledAtom : dictationEnabledAtom);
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
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private activeBluetoothMicrophone: { readonly uid: string; readonly name: string } | null = null;
  private sampledMetering = false;
  private heardAudio = false;
  private unsubscribeRoute: (() => void) | null = null;
  private unsubscribeRawAudio: (() => void) | null = null;
  private unsubscribeDictation: (() => void) | null = null;
  private unsubscribeAppState: (() => void) | null = null;
  private readonly recorder: VoiceRecorder & { uri: string | null } = {
    uri: null,
    prepareToRecordAsync: async () => {
      this.recorder.uri = await getNativeVoice().prepareRecording();
    },
    record: () => {
      getNativeVoice().startRecording();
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
    // A send never fires into a draft the user has left.
    const pendingSend =
      !focused && this.snapshot.pendingSend?.ownerKey === ownerKey
        ? null
        : this.snapshot.pendingSend;
    this.publish({ ...this.snapshot, focusedOwners, pendingSend });
  }

  start(requested: VoiceInputTarget): Promise<void> {
    const target = retriesKeptDictation(this.snapshot, requested.ownerKey)
      ? { ...requested, recordingHandler: null }
      : requested;
    const rawAudio = target.recordingHandler !== null;
    if (!canStartVoice(rawAudio)) return Promise.resolve();
    const controller = this.ensureController();
    if (voiceInputBlocksSubmission(controller.currentState)) return Promise.resolve();
    this.target = target;
    this.setPendingSend(null);
    this.publish({ ...this.snapshot, rawAudio });
    return controller.start();
  }

  stop(): void {
    void this.controller?.stop();
  }

  /** Finish recording and hold the send until the audio or transcript reaches the draft. */
  queueSend(ownerKey: string): boolean {
    const phase = this.controller?.currentState.phase;
    if (
      this.target?.ownerKey !== ownerKey ||
      this.snapshot.pendingSend !== null ||
      (phase !== "recording" && phase !== "transcribing" && phase !== "post-processing")
    ) {
      return false;
    }
    this.setPendingSend({ ownerKey, committed: false });
    if (phase === "recording") void this.controller?.stop();
    return true;
  }

  /** Claims the owner's queued send once it may fire; the caller then sends the draft. */
  takePendingSend(ownerKey: string): boolean {
    const pending = this.snapshot.pendingSend;
    if (
      pending?.ownerKey !== ownerKey ||
      resolvePendingVoiceSend(this.snapshot.state.phase, pending.committed) !== "fire"
    ) {
      return false;
    }
    this.setPendingSend(null);
    return true;
  }

  cancelPendingSend(ownerKey: string): void {
    if (this.snapshot.pendingSend?.ownerKey === ownerKey) this.setPendingSend(null);
  }

  cancel(ownerKey?: string | null): void {
    if (ownerKey !== undefined && ownerKey !== null && this.target?.ownerKey !== ownerKey) return;
    this.setPendingSend(null);
    this.controller?.cancel();
  }

  switchToBuiltInMicrophone(): void {
    const current = deviceMicrophoneOrder(readPreferences().microphones);
    const updated = preferBuiltInOverBluetooth(current);
    if (updated !== current) {
      void savePreferences({ microphones: updated });
    }
    this.cancel();
  }

  private setPendingSend(pendingSend: VoiceInputSnapshot["pendingSend"]): void {
    if (pendingSend === this.snapshot.pendingSend) return;
    this.publish({ ...this.snapshot, pendingSend });
  }

  retry(): Promise<void> {
    // A fresh recording needs the composer's current model and attachment limits.
    if (!this.target || this.target.recordingHandler || this.snapshot.state.phase !== "error")
      return Promise.resolve();
    return this.start(this.target);
  }

  private ensureController(): VoiceInputController {
    if (this.controller !== null) return this.controller;
    // A reconnect changes the route; only a new choice ends the recording.
    const unsubscribeRoute = appAtomRegistry.subscribe(voiceRouteAtom, () =>
      this.controller?.connectionChanged(),
    );
    const unsubscribeGrant = appAtomRegistry.subscribe(voiceGrantAtom, () => {
      if (!this.snapshot.rawAudio) this.controller?.cancel();
    });
    this.unsubscribeRoute = () => {
      unsubscribeRoute();
      unsubscribeGrant();
    };
    this.unsubscribeRawAudio = appAtomRegistry.subscribe(rawAudioEnabledAtom, (enabled) => {
      const { rawAudio, state } = this.snapshot;
      if (!enabled && rawAudio && (state.phase === "preparing" || state.phase === "error")) {
        this.controller?.cancel();
      }
    });
    this.unsubscribeDictation = appAtomRegistry.subscribe(dictationEnabledAtom, (enabled) => {
      if (
        !enabled &&
        !this.snapshot.rawAudio &&
        this.controller?.currentState.phase === "preparing"
      )
        this.controller.cancel();
    });
    this.unsubscribeAppState = onAppStateChange((state) => {
      if (state === "background") {
        void this.controller?.appMovedToBackground();
      }
    });
    this.controller = new VoiceInputController({
      retryFailedRecording: true,
      recorder: this.recorder,
      recordingDurationMillis: () => getNativeVoice().sampleRecording()?.durationMillis,
      canStart: () => canStartVoice(this.snapshot.rawAudio),
      getRecordingHandler: () => this.target?.recordingHandler ?? null,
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
        return { granted: await voice.requestMicrophonePermission(), canAskAgain: false };
      },
      configureRecording: async () => {
        this.activeBluetoothMicrophone = null;
        const voice = getNativeVoice();
        const knownOrder = deviceMicrophoneOrder(readPreferences().microphones);
        const allowBluetooth = Platform.OS !== "ios" || allowsBluetoothMicrophone(knownOrder);
        await voice.configureRecordingSession(allowBluetooth);
        const inputs = voice.availableInputs();
        const updatedOrder = rememberMicrophones(knownOrder, inputs);
        if (updatedOrder !== knownOrder) {
          void savePreferences({ microphones: updatedOrder });
        }
        const preferred = preferredMicrophoneInput(inputs, updatedOrder);
        await voice.setPreferredInput(preferred?.uid ?? "");
        this.activeBluetoothMicrophone =
          preferred && isBluetoothMicrophoneInput(preferred)
            ? { uid: preferred.uid, name: preferred.name }
            : null;
      },
      releaseRecording: () => getNativeVoice().releaseRecording(),
      deleteRecording: (path) => getNativeVoice().deleteRecording(path),
      readDraft: () => this.target?.readDraft() ?? null,
      commitDraft: (text, selection) => this.target?.commitDraft(text, selection),
      onDraftCommitted: () => {
        const pending = this.snapshot.pendingSend;
        if (pending !== null && pending.ownerKey === this.target?.ownerKey) {
          this.snapshot = { ...this.snapshot, pendingSend: { ...pending, committed: true } };
        }
      },
      onStateChange: (state) => this.handleStateChange(state),
    });
    return this.controller;
  }

  private handleStateChange(state: VoiceInputState): void {
    if (state.phase === "idle" && this.target?.recordingHandler) this.target = null;
    const previousPhase = this.snapshot.state.phase;
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    let levels = this.snapshot.levels;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") {
        this.sampleRecording(true);
        this.stopRecordingActivity();
      }
      if (capturesAudio(state.phase)) {
        levels = SILENT_LEVELS;
        elapsedSeconds = 0;
        this.sampledMetering = false;
        this.heardAudio = false;
      }
    }
    if (state.phase === "idle") {
      this.activeBluetoothMicrophone = null;
    }
    const silentBluetoothMicrophone =
      state.phase === "error" &&
      state.errorCode === "no-speech" &&
      !this.snapshot.rawAudio &&
      this.sampledMetering &&
      !this.heardAudio
        ? this.activeBluetoothMicrophone
        : null;
    const silentBluetoothMessage =
      silentBluetoothMicrophone !== null
        ? translatableMessage(
            msg`No audio was received from ${{ microphone: silentBluetoothMicrophone.name }}.`,
          )
        : null;
    const publishedState: VoiceInputState =
      silentBluetoothMessage !== null
        ? {
            ...state,
            error: silentBluetoothMessage.message,
            i18nMessage: silentBluetoothMessage.i18nMessage,
          }
        : state;
    const pendingSend =
      this.snapshot.pendingSend !== null &&
      resolvePendingVoiceSend(state.phase, this.snapshot.pendingSend.committed) === "clear"
        ? null
        : this.snapshot.pendingSend;
    this.publish({
      ...this.snapshot,
      state: publishedState,
      rawAudio: Boolean(this.target?.recordingHandler),
      pendingSend,
      ownerKey: this.target?.ownerKey ?? null,
      label: this.target?.label ?? null,
      elapsedSeconds,
      levels,
      silentBluetoothMicrophone,
    });
    if (state.phase === "recording" && previousPhase !== "recording") {
      this.startRecordingActivity();
    }
    // Silence is not a failure: its note clears itself.
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.silenceTimer =
      state.errorCode === "no-speech" && silentBluetoothMicrophone === null
        ? setTimeout(() => {
            if (this.snapshot.state === publishedState) this.controller?.cancel();
          }, NO_SPEECH_NOTE_MS)
        : null;
  }

  private startRecordingActivity(): void {
    getNativeVoice().setKeepAwake(true);
    this.sampleRecording();
    this.meteringTimer = setInterval(() => this.sampleRecording(), METERING_INTERVAL_MS);
  }

  private stopRecordingActivity(): void {
    if (this.meteringTimer !== null) {
      clearInterval(this.meteringTimer);
      this.meteringTimer = null;
    }
    getNativeVoice().setKeepAwake(false);
  }

  private sampleRecording(finalSample = false): void {
    if (!finalSample && this.controller?.currentState.phase !== "recording") return;
    const sample = getNativeVoice().sampleRecording();
    if (sample === undefined) {
      // iOS only pauses its recorder for a call. Stop closes the file before it is read.
      if (!finalSample) void this.controller?.stop();
      return;
    }
    const nextLevel = normalizeDecibels(sample.metering);
    if (Number.isFinite(sample.metering)) {
      this.sampledMetering = true;
      if (nextLevel > 0) this.heardAudio = true;
    }
    if (finalSample) return;
    const levelsChanged =
      nextLevel !== 0 || this.snapshot.levels.some((existing) => existing !== 0);
    const levels = levelsChanged
      ? [...this.snapshot.levels.slice(1), nextLevel]
      : this.snapshot.levels;
    const elapsedSeconds = Math.max(0, Math.floor(sample.durationMillis / 1_000));
    if (levelsChanged || elapsedSeconds !== this.snapshot.elapsedSeconds) {
      this.publish({ ...this.snapshot, levels, elapsedSeconds });
    }
  }

  private publish(next: VoiceInputSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  dispose(): void {
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
    this.unsubscribeRoute?.();
    this.unsubscribeRoute = null;
    this.unsubscribeRawAudio?.();
    this.unsubscribeRawAudio = null;
    this.unsubscribeDictation?.();
    this.unsubscribeDictation = null;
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
  // The Android probe binds the system speech service on the main thread, so it waits for launch.
  void whenLaunchSettled()
    // Render and subscribe both ask at launch; only the newest probe reaches the service.
    .then(() =>
      generation === localSpeechProbeGeneration ? getNativeVoice().hasOnDeviceSpeech() : false,
    )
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
  const enabled = useAtomValue(dictationEnabledAtom);
  const route = useAtomValue(voiceRouteAtom);
  const disconnectedDestination = useAtomValue(disconnectedVoiceDestinationAtom);
  const snapshot = useSyncExternalStore(
    globalVoiceSession.subscribe,
    globalVoiceSession.getSnapshot,
    globalVoiceSession.getSnapshot,
  );
  const m = useMessages();
  const localSpeech = useLocalSpeechAvailable();
  const isAvailable = enabled && (route !== null ? route.transcriber !== null : localSpeech);
  return {
    ...snapshot,
    state: resolveVoiceInputState(snapshot.state, m),
    isAvailable,
    disconnectedDestination,
    canRetry: !snapshot.rawAudio && isAvailable,
    isBusy: voiceInputBlocksSubmission(snapshot.state),
    session: globalVoiceSession,
    stop: () => globalVoiceSession.stop(),
    cancel: () => globalVoiceSession.cancel(),
    retry: () => void globalVoiceSession.retry(),
    switchToBuiltInMicrophone: () => globalVoiceSession.switchToBuiltInMicrophone(),
  };
}
