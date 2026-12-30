import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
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
  readonly destinationDisconnected: boolean;
  readonly rawAudio: boolean;
  readonly levels: ReadonlyArray<number>;
  readonly start: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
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
  const staleDisconnectedError =
    isOwner &&
    Boolean(draft.recordingHandler) &&
    global.state.phase === "error" &&
    global.state.errorCode === "destination-disconnected";
  const state = isOwner && !staleDisconnectedError ? global.state : IDLE_STATE;
  const isAvailable = global.isBusy ? isOwner : global.isAvailable || !!draft.recordingHandler;
  const micVisible = global.isAvailable && isFocused && !draft.recordingHandler;
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useEffect(() => {
    if (micVisible && prewarmConnection) prewarmVoiceDestination(prewarmConnection);
  }, [micVisible, prewarmConnection]);
  useEffect(() => {
    if (!staleDisconnectedError) return;
    const snapshot = globalVoiceSession.getSnapshot();
    if (
      snapshot.ownerKey === draft.ownerKey &&
      snapshot.state.phase === "error" &&
      snapshot.state.errorCode === "destination-disconnected"
    ) {
      globalVoiceSession.cancel(draft.ownerKey);
    }
  }, [staleDisconnectedError, draft.ownerKey]);
  const pendingSend = global.pendingSend?.ownerKey === draft.ownerKey ? global.pendingSend : null;

  return {
    state,
    isAvailable,
    destinationDisconnected: !draft.recordingHandler && global.destinationDisconnected,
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
      void globalVoiceSession.start(captured);
    },
    stop: () => globalVoiceSession.stop(),
    cancel: () => globalVoiceSession.cancel(draft.ownerKey),
    sendQueued: pendingSend !== null,
    sendReady:
      pendingSend !== null &&
      resolvePendingVoiceSend(state.phase, pendingSend.committed) === "fire",
    queueSend: () => globalVoiceSession.queueSend(draft.ownerKey),
    takeQueuedSend: () => globalVoiceSession.takePendingSend(draft.ownerKey),
  };
}
