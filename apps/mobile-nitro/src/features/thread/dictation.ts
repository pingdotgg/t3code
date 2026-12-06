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
import { globalVoiceSession, useGlobalVoiceInput } from "../voice/voiceSession.ts";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export type Dictation = {
  readonly state: VoiceInputState;
  readonly isAvailable: boolean;
  readonly elapsedSeconds: number;
  readonly levels: ReadonlyArray<number>;
  readonly start: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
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

  return {
    state,
    isAvailable,
    elapsedSeconds: isOwner ? global.elapsedSeconds : 0,
    levels: isOwner ? global.levels : [],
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
  };
}
