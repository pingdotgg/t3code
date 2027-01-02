import {
  retriesKeptDictation,
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { showAlert } from "../../ui/uikit.ts";
import { resolvePendingVoiceSend } from "../voice/voiceInputPresentation.ts";
import { prewarmVoiceDestination, voicePrewarmConnectionAtom } from "../../state/voice.ts";
import {
  globalVoiceSession,
  useGlobalVoiceInput,
  type VoiceInputTarget,
} from "../voice/voiceSession.ts";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const EMPTY_LEVELS: ReadonlyArray<number> = [];

export type Dictation = {
  readonly state: VoiceInputState;
  readonly isAvailable: boolean;
  readonly rawAudio: boolean;
  readonly levels: ReadonlyArray<number>;
  readonly start: () => void;
  /** `start` sends the kept recording again instead of recording a new one. */
  readonly canRetry: boolean;
  readonly stop: () => void;
  readonly cancel: () => void;
  readonly silentBluetoothMicrophone: { readonly uid: string; readonly name: string } | null;
  readonly switchToBuiltInMicrophone: () => void;
  /** A send tapped while dictating waits for the transcript. */
  readonly sendQueued: boolean;
  /** The queued send's transcript is in the draft; claim it with `takeQueuedSend`. */
  readonly sendReady: boolean;
  /** Stops recording and sends once the transcript is committed; false when it cannot queue. */
  readonly queueSend: () => boolean;
  readonly takeQueuedSend: () => boolean;
};

/**
 * Dictation into one draft, backed by the app-wide GlobalVoiceSession so recording and
 * transcription keep running if the user navigates away (with GlobalVoiceInputControl showing
 * the floating edge pill).
 */
export function useDictation(draft: VoiceInputTarget & { readonly disabled: boolean }): Dictation {
  const global = useGlobalVoiceInput();
  const { disconnectedDestination } = global;
  const m = useMessages();
  const isFocused = useIsFocused();
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  });

  useEffect(() => {
    if (!isFocused) return;
    globalVoiceSession.setOwnerFocused(draft.ownerKey, true);
    return () => globalVoiceSession.setOwnerFocused(draft.ownerKey, false);
  }, [draft.ownerKey, isFocused]);

  const isOwner = global.ownerKey === draft.ownerKey;
  const state = isOwner ? global.state : IDLE_STATE;
  const recordsRawAudio = !!draft.recordingHandler && !retriesKeptDictation(global, draft.ownerKey);
  const isAvailable = global.isBusy
    ? isOwner
    : global.isAvailable || disconnectedDestination !== null || recordsRawAudio;
  const micVisible = global.isAvailable && isFocused && !draft.recordingHandler;
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useEffect(() => {
    if (micVisible && prewarmConnection) prewarmVoiceDestination(prewarmConnection);
  }, [micVisible, prewarmConnection]);
  const pendingSend = global.pendingSend?.ownerKey === draft.ownerKey ? global.pendingSend : null;

  return {
    state,
    isAvailable,
    rawAudio: isOwner && global.rawAudio,
    levels: isOwner ? global.levels : EMPTY_LEVELS,
    start: () => {
      const captured = draftRef.current;
      const snapshot = globalVoiceSession.getSnapshot();
      if (
        captured.disabled ||
        captured.ownerKey !== draft.ownerKey ||
        !snapshot.focusedOwners.has(captured.ownerKey) ||
        voiceInputBlocksSubmission(snapshot.state)
      )
        return;
      // A kept recording is retried; choosing another place, as the alert suggests, would discard it.
      const retries = retriesKeptDictation(snapshot, captured.ownerKey);
      if (!captured.recordingHandler && disconnectedDestination !== null && !retries) {
        // Never another machine or this device: the person chose where their audio goes.
        void showAlert(
          m(msg`${{ environment: disconnectedDestination }} is not connected.`),
          m(msg("Reconnect it, or choose another place to transcribe in Voice settings.")),
          [{ title: m(msg("Cancel")), style: "cancel" }, { title: m(msg("Voice settings")) }],
        ).then((choice) => {
          if (choice === 1) openAppLink({ kind: "settings", screen: { name: "Voice" } });
        });
        return;
      }
      void globalVoiceSession.start(captured);
    },
    canRetry: state.hasRetainedRetry === true && isAvailable && !draft.disabled,
    stop: () => globalVoiceSession.stop(),
    cancel: () => globalVoiceSession.cancel(draft.ownerKey),
    silentBluetoothMicrophone: isOwner ? global.silentBluetoothMicrophone : null,
    switchToBuiltInMicrophone: global.switchToBuiltInMicrophone,
    sendQueued: pendingSend !== null,
    sendReady:
      pendingSend !== null &&
      resolvePendingVoiceSend(state.phase, pendingSend.committed) === "fire",
    queueSend: () => globalVoiceSession.queueSend(draft.ownerKey),
    takeQueuedSend: () => globalVoiceSession.takePendingSend(draft.ownerKey),
  };
}
