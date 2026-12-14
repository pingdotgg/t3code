import {
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { deferDictationQuestions } from "@t3tools/client-runtime/state/pending-user-input";
import { resolvePendingVoiceSend } from "../voice/voiceInputPresentation.ts";
import { prewarmVoiceDestination, voicePrewarmConnectionAtom } from "../../state/voice.ts";
import {
  globalVoiceSession,
  useGlobalVoiceInput,
  type VoiceInputTarget,
} from "../voice/voiceSession.ts";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const EMPTY_LEVELS: ReadonlyArray<number> = [];

export function isDictating(ownerKey: string): boolean {
  const snapshot = globalVoiceSession.getSnapshot();
  return snapshot.ownerKey === ownerKey && voiceInputBlocksSubmission(snapshot.state);
}

export function useIsDictating(ownerKey: string): boolean {
  const read = () => isDictating(ownerKey);
  return useSyncExternalStore(globalVoiceSession.subscribe, read, read);
}

export type Dictation = {
  readonly state: VoiceInputState;
  readonly isAvailable: boolean;
  readonly rawAudio: boolean;
  readonly levels: ReadonlyArray<number>;
  /** The draft already had text when this recording began. */
  readonly draftHadText: boolean;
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
export function useDictation(draft: {
  readonly disabled: boolean;
  readonly ownerKey: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly label: string;
  readonly recordingHandler: VoiceInputTarget["recordingHandler"];
  readonly read: () => VoiceDraftSnapshot;
  readonly commit: (text: string, selection: VoiceDraftSnapshot["selection"]) => void;
}): Dictation {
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
  const state = isOwner ? global.state : IDLE_STATE;
  const isAvailable = global.isBusy ? isOwner : global.isAvailable || !!draft.recordingHandler;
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
    draftHadText: isOwner && global.draftHadText,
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
      const startSnapshot = captured.read();
      void globalVoiceSession.start({
        ownerKey: captured.ownerKey,
        watchQuestions: () =>
          captured.threadRef === null
            ? null
            : deferDictationQuestions(
                appAtomRegistry,
                captured.ownerKey,
                environmentThreadDetails.pendingRequestsAtom(captured.threadRef),
              ),
        label: captured.label,
        recordingHandler: captured.recordingHandler,
        readDraft: () => ({
          ownerKey: captured.ownerKey,
          text:
            draftRef.current.ownerKey === captured.ownerKey
              ? draftRef.current.read().text
              : captured.read().text,
          selection: startSnapshot.selection,
        }),
        commitDraft: (text, selection) => {
          captured.commit(text, selection);
        },
      });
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
