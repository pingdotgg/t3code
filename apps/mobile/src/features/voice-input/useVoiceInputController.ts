import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useEffect, useRef } from "react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { createVoiceInputTarget } from "./voiceInputSession";
import { CLOUD_VOICE_ID } from "./voiceAccess";
import { chooseVoiceEnvironment, voiceOutbox } from "./voiceOutboxRuntime";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

/** Lets a composer use the voice server. Its text lives in the composer draft under ownerKey. */
export type VoiceServerTarget = {
  readonly environmentId: EnvironmentId;
  /** Null while the composer has no thread to send to. */
  readonly threadId: ThreadId | null;
  /** False when the draft holds what a plain text message cannot carry, such as attachments. */
  readonly canSendText: boolean;
  readonly sendsThroughDraft: () => boolean;
  readonly clearDraftText: () => void;
  /** Whether a message sent right now would steer the running agent, as typed ones do. */
  readonly steersActiveTurn: () => boolean;
};

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly label: string;
  /** App link back to this composer's screen, when it has one. */
  readonly href?: string;
  readonly readDraftMessage: () => string | null;
  readonly selection: ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly serverTarget?: VoiceServerTarget;
  readonly hidden?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const global = useGlobalVoiceInput();
  const { session } = global;
  const latestInput = useRef(input);
  // oxlint-disable-next-line react/refs -- Transcription finishes asynchronously and must reach the composer's current selection setter, not the one captured at start.
  latestInput.current = input;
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
    const { ownerKey, serverTarget } = captured;
    const environmentId = serverTarget
      ? chooseVoiceEnvironment(String(serverTarget.environmentId))
      : null;
    // Only the service's own environment can receive a message from it; another host transcribes
    // into the draft and the phone sends. The cloud keeps the thread: the phone sends its words.
    const viaCloud = environmentId === CLOUD_VOICE_ID;
    const threadId =
      serverTarget && (viaCloud || environmentId === String(serverTarget.environmentId))
        ? serverTarget.threadId
        : null;
    const handoff =
      environmentId !== null && serverTarget
        ? voiceOutbox.createHandoff({
            ownerKey,
            environmentId,
            ...(viaCloud ? { threadEnvironmentId: String(serverTarget.environmentId) } : {}),
            threadId,
            sendsThroughDraft: serverTarget.sendsThroughDraft,
            readDraftText: () => captured.readDraftMessage() ?? "",
            clearDraftText: serverTarget.clearDraftText,
            steersActiveTurn: () => {
              const latest = latestInput.current;
              const current = latest.ownerKey === ownerKey ? latest.serverTarget : serverTarget;
              return current?.steersActiveTurn() ?? false;
            },
          })
        : null;
    void session.start({
      ...createVoiceInputTarget(
        captured.ownerKey,
        captured.readDraftMessage,
        (text, selection) => {
          captured.onChangeDraftMessage(text);
          if (mounted.current && latestInput.current.ownerKey === captured.ownerKey) {
            latestInput.current.onChangeSelection(selection);
          }
        },
        captured.selection,
      ),
      label: captured.label,
      handoff,
      ...(captured.href ? { href: captured.href } : {}),
      canSend: () => {
        const latest = latestInput.current;
        const current = latest.ownerKey === ownerKey ? latest.serverTarget : serverTarget;
        return handoff !== null && current?.canSendText === true;
      },
    });
  }, [session]);
  const state = global.ownerKey === input.ownerKey ? global.state : IDLE_STATE;
  const isBusy = voiceInputBlocksSubmission(state);
  const usesServer = global.servers.size > 0 && input.serverTarget !== undefined;
  return {
    isAvailable:
      (global.isAvailable || usesServer) && (!global.isBusy || global.ownerKey === input.ownerKey),
    canSend: usesServer && input.serverTarget?.canSendText === true,
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    isBusy,
    freezesEditor: isBusy,
    blocksSubmission: isBusy,
    start,
    stop: global.stop,
    send: global.send,
    cancel: global.cancel,
  };
}
