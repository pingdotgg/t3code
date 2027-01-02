import { useMessages } from "gt-react-native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { AudioModule, RecordingPresets, type RecordingStatus } from "expo-audio";
import { File } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useCallback, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { makeMutable } from "react-native-reanimated";

import {
  allowsBluetoothMicrophone,
  isBluetoothMicrophoneInput,
  type MicrophoneEntry,
  microphoneOrder,
  preferBuiltInOverBluetooth,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "../../lib/microphonePriority";
import { getLocalVoiceTranscriber } from "../../native/voiceTranscription";
import { createVoiceRecorder } from "../../native/voiceRecorder";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { getNativeShowcaseScene } from "../showcase/nativeShowcaseScene";
import {
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { createLazyVoiceRecorder } from "./lazyVoiceRecorder";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { VoiceInputSession, type SilentBluetoothMicrophone } from "./voiceInputSession";
import { createVoiceRecordingPermission } from "./voiceRecordingPermission";
import {
  cloudVoiceKeysAtom,
  disconnectedVoiceDestinationAtom,
  voiceGrantAtom,
  voiceRouteAtom,
  voiceSpeechStatusAtom,
} from "./voiceDestination";
import { subscribeAppActive } from "../../lib/appState";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { whenLaunchSettled } from "../../lib/launchSettled";
import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";

// The native constructor expects platform-flattened options, as built by useAudioRecorder.
const { ios: IOS_RECORDING_OPTIONS, android: ANDROID_RECORDING_OPTIONS } =
  RecordingPresets.HIGH_QUALITY;
const VOICE_RECORDING_OPTIONS = {
  extension: RecordingPresets.HIGH_QUALITY.extension,
  sampleRate: RecordingPresets.HIGH_QUALITY.sampleRate,
  numberOfChannels: RecordingPresets.HIGH_QUALITY.numberOfChannels,
  bitRate: RecordingPresets.HIGH_QUALITY.bitRate,
  isMeteringEnabled: true,
  ...(Platform.OS === "ios" ? IOS_RECORDING_OPTIONS : ANDROID_RECORDING_OPTIONS),
};

function keepScreenAwake(tag: string): () => void {
  const activation = activateKeepAwakeAsync(tag);
  void activation.catch(() => {});
  // Release after activation settles, even if the recording ends immediately.
  return () => void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
}

export const deviceMicrophoneOrder = (saved?: ReadonlyArray<MicrophoneEntry>) =>
  microphoneOrder(saved, Platform.OS === "android" ? "android" : "ios");

/**
 * "checking" until the first availability probe settles; re-probed on foreground. The probe asks
 * the system's speech service, so it waits until the launch splash is gone.
 */
export const localVoiceTranscriberAtom = makePermissionStatusAtom<
  VoiceTranscriber | null | "checking"
>({
  label: "mobile:voice-input:transcriber",
  initial: "checking",
  read: async () => {
    await whenLaunchSettled();
    return getLocalVoiceTranscriber().catch(() => null);
  },
}).pipe(Atom.keepAlive);

export const rawAudioChoiceAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) && preferences.value.dictationEnabled !== false
    ? preferences.value.rawAudioEnabled
    : false;
});

const dictationEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled === false)
    return false;
  const destination = get(voiceGrantAtom)?.destination;
  if (!destination) return true;
  if (destination.kind === "cloud") {
    const keysAtom = cloudVoiceKeysAtom(destination.environmentId);
    const keys = get(keysAtom);
    // Null while disconnected, when the keys cannot be read.
    if (!AsyncResult.isSuccess(keys) || !keys.value || keys.value[destination.provider])
      return true;
    if (!keys.waiting) get.addFinalizer(subscribeAppActive(() => get.refresh(keysAtom)));
    return false;
  }
  const statusAtom = voiceSpeechStatusAtom(destination.environmentId);
  const result = get(statusAtom);
  const status = AsyncResult.getOrElse(result, () => null);
  if (!status?.supported || status.state !== "missing-model") return status?.supported ?? true;
  if (!result.waiting) get.addFinalizer(subscribeAppActive(() => get.refresh(statusAtom)));
  return false;
});

export const voiceInputAvailableAtom = Atom.make((get) => {
  if (!get(dictationEnabledAtom)) return false;
  if (getNativeShowcaseScene() !== null) return true;
  const route = get(voiceRouteAtom);
  if (route) return route.transcriber !== null;
  const transcriber = get(localVoiceTranscriberAtom);
  return transcriber !== null && transcriber !== "checking";
});

/**
 * The app has one microphone and one dictation at a time, so the session
 * lives for the registry's lifetime rather than any screen's.
 */
export const voiceInputAtom = Atom.make((get) => {
  const registry = get.registry;
  // Mounted so the recorder can read known microphones synchronously.
  get.mount(mobilePreferencesAtom);
  const audioLevels = makeMutable<ReadonlyArray<number>>(
    Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0),
  );
  let keepAwakeSequence = 0;
  let audioToken: ReturnType<typeof acquireAudioSession> | null = null;
  let recordingMicrophoneOrder: ReadonlyArray<MicrophoneEntry> | null = null;
  let selectedBluetoothMicrophone: SilentBluetoothMicrophone | null = null;
  const permission = createVoiceRecordingPermission(() => {
    void session.controller.appMovedToBackground();
  });
  const recorder = createLazyVoiceRecorder({
    getDestination: () =>
      session.getSnapshot().rawAudio || registry.get(voiceRouteAtom) !== null
        ? "environment"
        : "local",
    create: (destination) =>
      destination === "local"
        ? createVoiceRecorder(VOICE_RECORDING_OPTIONS)
        : new AudioModule.AudioRecorder(VOICE_RECORDING_OPTIONS),
    onStatus: (status: RecordingStatus) => {
      session.controller.handleRecorderStatus({
        isFinished: status.isFinished,
        hasError: status.hasError || status.mediaServicesDidReset === true,
        error: status.error,
        url: status.url,
      });
    },
    selectInput: (inputs) => {
      const known = recordingMicrophoneOrder;
      if (!known) return null;
      const order = rememberMicrophones(known, inputs);
      if (order !== known) {
        void runAtomCommand(registry, saveMobilePreferences, {
          transform: (current) => ({
            microphones: rememberMicrophones(deviceMicrophoneOrder(current.microphones), inputs),
          }),
        });
      }
      return preferredMicrophoneInput(inputs, order);
    },
    onInputSelected: (selected) => {
      selectedBluetoothMicrophone =
        selected && isBluetoothMicrophoneInput(selected)
          ? { uid: selected.uid, name: selected.name }
          : null;
    },
  });
  const session: VoiceInputSession = new VoiceInputSession({
    recorder,
    recordingDurationMillis: () => recorder.getStatus()?.durationMillis,
    canStart: (rawAudio) =>
      rawAudio
        ? registry.get(rawAudioChoiceAtom) === true
        : registry.get(voiceInputAvailableAtom) ||
          registry.get(disconnectedVoiceDestinationAtom) !== null,
    getTranscriber: () => {
      const route = registry.get(voiceRouteAtom);
      if (route) return route.transcriber;
      const transcriber = registry.get(localVoiceTranscriberAtom);
      return transcriber === "checking" ? null : transcriber;
    },
    requestPermission: permission.requestPermission,
    configureRecording: async () => {
      selectedBluetoothMicrophone = null;
      const token = acquireAudioSession("recording");
      audioToken = token;
      try {
        const current = registry.get(mobilePreferencesAtom);
        const preferences = AsyncResult.isSuccess(current)
          ? current.value
          : await Effect.runPromise(
              AtomRegistry.getResult(registry, mobilePreferencesAtom).pipe(
                Effect.orElseSucceed(() => null),
              ),
            );
        recordingMicrophoneOrder = preferences
          ? deviceMicrophoneOrder(preferences.microphones)
          : null;
        const allowBluetoothRecording =
          Platform.OS !== "ios" ||
          (recordingMicrophoneOrder !== null &&
            allowsBluetoothMicrophone(recordingMicrophoneOrder));
        // iOS doNotMix adds ~800 ms to AVAudioSession.setActive(true) even when idle.
        await activateAudioSession(token, {
          allowBluetoothRecording,
          mixWithOthers: Platform.OS === "ios",
        });
      } catch (error) {
        await releaseAudioSession(token).catch(() => {});
        throw error;
      }
    },
    releaseRecording: async () => {
      if (audioToken) await releaseAudioSession(audioToken);
      audioToken = null;
    },
    deleteRecording: (uri) => new File(uri).delete(),
    sampleRecording: () => {
      const status = recorder.getStatus();
      return status?.isRecording
        ? { durationMillis: status.durationMillis, metering: status.metering }
        : null;
    },
    publishAudioLevels: (levels) => audioLevels.set(levels),
    keepAwake: () => keepScreenAwake(`voice-input:${++keepAwakeSequence}`),
    getActiveBluetoothMicrophone: () => selectedBluetoothMicrophone,
    switchToBuiltInMicrophone: () => {
      void runAtomCommand(registry, saveMobilePreferences, {
        transform: (current) => ({
          microphones: preferBuiltInOverBluetooth(deviceMicrophoneOrder(current.microphones)),
        }),
      });
    },
  });
  // A reconnect changes the route; only a new choice ends the recording.
  get.subscribe(voiceRouteAtom, () => session.controller.connectionChanged());
  get.subscribe(voiceGrantAtom, () => {
    if (!session.getSnapshot().rawAudio) session.controller.cancel();
  });
  get.subscribe(rawAudioChoiceAtom, (enabled) => {
    const { rawAudio, state } = session.getSnapshot();
    if (!enabled && rawAudio && (state.phase === "preparing" || state.phase === "error")) {
      session.controller.cancel();
    }
  });
  get.subscribe(dictationEnabledAtom, (enabled) => {
    if (
      !enabled &&
      !session.getSnapshot().rawAudio &&
      session.controller.currentState.phase === "preparing"
    ) {
      session.controller.cancel();
    }
  });
  get.addFinalizer(() => {
    permission.dispose();
    session.dispose();
    recorder.release();
  });
  return { session, audioLevels };
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:voice-input"));

export function useGlobalVoiceInput() {
  const { session, audioLevels } = useAtomValue(voiceInputAtom);
  const isTranscriberAvailable = useAtomValue(voiceInputAvailableAtom);
  const disconnectedDestination = useAtomValue(disconnectedVoiceDestinationAtom);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const m = useMessages();
  return {
    ...snapshot,
    state: resolveVoiceInputState(snapshot.state, m),
    ownerFocused: snapshot.ownerKey !== null && snapshot.focusedOwners.has(snapshot.ownerKey),
    isAvailable: isTranscriberAvailable,
    disconnectedDestination,
    canRetry: !snapshot.rawAudio && isTranscriberAvailable,
    audioLevels,
    isBusy: voiceInputBlocksSubmission(snapshot.state),
    session,
    stop: () => session.controller.stop(),
    switchToBuiltInMicrophone: useCallback(() => session.switchToBuiltInMicrophone(), [session]),
    cancel: useCallback(() => {
      if (snapshot.state.phase === "error" && session.getSnapshot().state !== snapshot.state)
        return;
      session.cancel(snapshot.ownerKey);
    }, [session, snapshot.ownerKey, snapshot.state]),
  };
}
