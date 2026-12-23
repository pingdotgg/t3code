import { NavigationContext, useFocusEffect } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { use, useCallback, useEffect, useRef } from "react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import * as Dialog from "../../components/ui/Dialog";
import { chooseVoiceDestination } from "./voiceDestination";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { createVoiceInputTarget } from "./voiceInputSession";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly environmentId?: EnvironmentId;
  readonly label: string;
  readonly readDraftMessage: () => string | null;
  readonly selection: ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const gt = useGT();
  const navigation = use(NavigationContext);
  const global = useGlobalVoiceInput();
  const { session, isTranscriberAvailable, serverVoiceOptions } = global;
  const latestInput = useRef(input);
  // oxlint-disable-next-line react/refs -- Transcription finishes asynchronously and must reach the composer's current selection setter, not the one captured at start.
  latestInput.current = input;
  const latestVoiceAvailability = useRef({ isTranscriberAvailable, serverVoiceOptions });
  // oxlint-disable-next-line react/refs -- Keep start callback stable while reading current server transcription options when pressed.
  latestVoiceAvailability.current = { isTranscriberAvailable, serverVoiceOptions };
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount so async transcription results skip a composer that has unmounted
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      const ownerKey = input.ownerKey;
      if (!ownerKey || input.hidden) return;
      session.setOwnerFocused(ownerKey, true);
      return () => session.setOwnerFocused(ownerKey, false);
    }, [input.hidden, input.ownerKey, session]),
  );

  const start = useCallback(() => {
    const captured = latestInput.current;
    if (!captured.ownerKey || captured.disabled) return;
    const startSession = () => {
      const current = latestInput.current;
      if (!current.ownerKey || current.disabled) return;
      void session.start({
        ...createVoiceInputTarget(
          current.ownerKey,
          current.readDraftMessage,
          (text, selection) => {
            current.onChangeDraftMessage(text);
            if (mounted.current && latestInput.current.ownerKey === current.ownerKey) {
              latestInput.current.onChangeSelection(selection);
            }
          },
          current.selection,
        ),
        label: current.label,
      });
    };
    const availability = latestVoiceAvailability.current;
    if (availability.isTranscriberAvailable) {
      startSession();
      return;
    }
    const preferred =
      availability.serverVoiceOptions.find(
        (option) => option.environmentId === captured.environmentId && option.supportsLocal,
      ) ?? availability.serverVoiceOptions.find((option) => option.supportsLocal);
    if (preferred) {
      Dialog.confirm({
        title: gt`Send microphone audio to ${{ environment: preferred.label }}?`,
        message: gt`Finished recordings will be sent to ${{ destination: preferred.displayUrl ?? preferred.label }} for transcription. You can switch back to This device at any time.`,
        confirmText: gt`Use environment`,
        onConfirm: () => {
          try {
            chooseVoiceDestination(preferred.environmentId);
          } catch {
            Dialog.alert(
              gt`Could not save transcription choice`,
              gt`Dictation on an environment is off for this session. Save again before closing the app, or your previous choice may return when it restarts.`,
            );
            return;
          }
          startSession();
        },
      });
      return;
    }
    if (availability.serverVoiceOptions.length > 0) {
      navigation?.navigate("SettingsVoice" as never);
    }
  }, [gt, navigation, session]);
  const owns = global.ownerKey === input.ownerKey;
  const state = owns ? global.state : IDLE_STATE;
  const isBusy = voiceInputBlocksSubmission(state);
  return {
    isAvailable: global.isAvailable && (!global.isBusy || global.ownerKey === input.ownerKey),
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    draftHadText: owns && global.draftHadText,
    isBusy,
    freezesEditor: isBusy,
    blocksSubmission: isBusy,
    start,
    stop: () => session.stop(input.ownerKey),
    cancel: () => session.cancel(input.ownerKey),
    sendPending:
      global.pendingSendOwnerKey !== null && global.pendingSendOwnerKey === input.ownerKey,
    /** Finishes dictation and calls `send` once the transcript is in the draft. */
    queueSend: (send: () => void) =>
      input.ownerKey !== null && session.queueSend(input.ownerKey, send),
  };
}
