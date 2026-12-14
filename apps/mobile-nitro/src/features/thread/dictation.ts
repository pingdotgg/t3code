import {
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useIsFocused } from "../../lib/screenState.ts";
import { prepareDictatedChat } from "../../state/composerDrafts.ts";
import { newChatDraftAtom } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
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
  readonly label: string;
  readonly recordingHandler: VoiceInputTarget["recordingHandler"];
  readonly read: () => VoiceDraftSnapshot | null;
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
      if (!startSnapshot) return;
      void globalVoiceSession.start({
        ownerKey: captured.ownerKey,
        label: captured.label,
        recordingHandler: captured.recordingHandler,
        prepareDraft: () => {
          const chat = appAtomRegistry.get(newChatDraftAtom);
          if (!chat?.environmentId) return;
          const { environmentId, threadId } = chat;
          if (scopedThreadKey({ environmentId, threadId }) !== captured.ownerKey) return;
          return prepareDictatedChat(captured.ownerKey, chat);
        },
        readDraft: () => {
          const latest = captured.read();
          if (!latest) return null;
          if (latest.text === startSnapshot.text) return startSnapshot;
          // A floating retry can outlive the editor that owned the original selection.
          const end = latest.text.length;
          return { ...latest, selection: { start: end, end } };
        },
        commitDraft: (text, selection) => {
          captured.commit(text, selection);
        },
      });
    },
    stop: () => globalVoiceSession.stop(),
    cancel: () => globalVoiceSession.cancel(draft.ownerKey),
    sendQueued: pendingSend !== null,
    sendReady: pendingSend !== null && resolvePendingVoiceSend(state.phase, pendingSend) === "fire",
    queueSend: () => globalVoiceSession.queueSend(draft.ownerKey),
    takeQueuedSend: () => globalVoiceSession.takePendingSend(draft.ownerKey),
  };
}
