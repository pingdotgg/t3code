import {
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { chooseVoiceDestination } from "../../state/voice.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { resolvePendingVoiceSend } from "../voice/voiceInputPresentation.ts";
import { globalVoiceSession, useGlobalVoiceInput } from "../voice/voiceSession.ts";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const EMPTY_LEVELS: ReadonlyArray<number> = [];

export type Dictation = {
  readonly state: VoiceInputState;
  readonly isAvailable: boolean;
  readonly levels: ReadonlyArray<number>;
  /** The draft already had text when this recording began. */
  readonly draftHadText: boolean;
  readonly start: () => void;
  readonly cancel: () => void;
  readonly stop: () => void;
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
  readonly ownerKey: string;
  readonly environmentId?: EnvironmentId;
  readonly label: string;
  readonly read: () => VoiceDraftSnapshot;
  readonly commit: (text: string, selection: VoiceDraftSnapshot["selection"]) => void;
}): Dictation {
  const m = useMessages();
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
  const isAvailable = global.isAvailable && (!global.isBusy || isOwner);
  const pendingSend = global.pendingSend?.ownerKey === draft.ownerKey ? global.pendingSend : null;

  return {
    state,
    isAvailable,
    levels: isOwner ? global.levels : EMPTY_LEVELS,
    draftHadText: isOwner && global.draftHadText,
    start: () => {
      const captured = draftRef.current;
      if (voiceInputBlocksSubmission(globalVoiceSession.getSnapshot().state)) return;
      const startSession = () => {
        const current = draftRef.current;
        if (voiceInputBlocksSubmission(globalVoiceSession.getSnapshot().state)) return;
        const startSnapshot = current.read();
        void globalVoiceSession.start({
          ownerKey: current.ownerKey,
          label: current.label,
          readDraft: () => ({
            ownerKey: current.ownerKey,
            text:
              draftRef.current.ownerKey === current.ownerKey
                ? draftRef.current.read().text
                : current.read().text,
            selection: startSnapshot.selection,
          }),
          commitDraft: (text, selection) => {
            current.commit(text, selection);
          },
        });
      };
      if (global.isTranscriberAvailable) {
        startSession();
        return;
      }
      const preferred =
        global.serverVoiceOptions.find(
          (option) => option.environmentId === captured.environmentId && option.supportsLocal,
        ) ?? global.serverVoiceOptions.find((option) => option.supportsLocal);
      if (preferred) {
        void confirmAlert({
          title: m(msg`Send microphone audio to ${{ environment: preferred.label }}?`),
          message: m(
            msg`Finished recordings will be sent to ${{ destination: preferred.displayUrl ?? preferred.label }} for transcription. You can switch back to This device at any time.`,
          ),
          confirmTitle: m(msg("Use environment")),
        }).then(async (confirmed) => {
          if (!confirmed) return;
          try {
            await chooseVoiceDestination(preferred.environmentId);
          } catch {
            alert(
              m(msg("Could not save transcription choice")),
              m(
                msg(
                  "Dictation on an environment is off for this session. Save again before closing the app, or your previous choice may return when it restarts.",
                ),
              ),
            );
            return;
          }
          startSession();
        });
        return;
      }
      if (global.serverVoiceOptions.length > 0) {
        alert(
          m(msg("Voice")),
          m(msg("Choose a transcription provider in Settings → Voice to dictate on this device.")),
        );
      }
    },
    stop: () => globalVoiceSession.stop(draft.ownerKey),
    cancel: () => globalVoiceSession.cancel(draft.ownerKey),
    sendQueued: pendingSend !== null,
    sendReady:
      pendingSend !== null &&
      resolvePendingVoiceSend(state.phase, pendingSend.committed) === "fire",
    queueSend: () => globalVoiceSession.queueSend(draft.ownerKey),
    takeQueuedSend: () => globalVoiceSession.takePendingSend(draft.ownerKey),
  };
}
