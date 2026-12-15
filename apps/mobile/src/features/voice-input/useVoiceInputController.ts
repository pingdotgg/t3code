import { StackActions, useFocusEffect, useRoute } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useRef } from "react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
  type VoiceDraftSnapshot,
} from "@t3tools/client-runtime/voice-input";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import { selectedIssueKeyOf } from "../issues/issueParams";
import { appAtomRegistry } from "../../state/atom-registry";
import { useGlobalVoiceInput, voiceInputAvailableAtom } from "./VoiceInputProvider";
import { prewarmVoiceDestination, voicePrewarmConnectionAtom } from "./voiceDestination";
import { createVoiceInputTarget, type VoiceInputTarget } from "./voiceInputSession";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly label: string;
  readonly readDraftMessage: () => string | null;
  readonly readResetGeneration?: () => number;
  readonly selection: ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly recordingHandler?: VoiceInputTarget["recordingHandler"];
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const global = useGlobalVoiceInput();
  const { session } = global;
  const route = useRoute();
  const latestInput = useRef(input);
  // oxlint-disable-next-line react/refs -- Transcription finishes asynchronously and must reach the composer's current selection setter, not the one captured at start.
  latestInput.current = input;
  const mounted = useRef(true);
  // An edit already made on the native side can still be in flight when the transcript arrives.
  const transcript = useRef<{
    id: number;
    ownerKey: string;
    generation: number;
    text: string;
    rebase: NonNullable<Parameters<VoiceInputTarget["commitDraft"]>[2]>;
  } | null>(null);
  const nextTranscriptId = useRef(0);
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
    const { ownerKey } = captured;
    if (
      !mounted.current ||
      !ownerKey ||
      ownerKey !== input.ownerKey ||
      captured.disabled ||
      captured.hidden ||
      !session.getSnapshot().focusedOwners.has(ownerKey)
    )
      return;
    const ownsDraft = () => mounted.current && latestInput.current.ownerKey === ownerKey;
    void session.start({
      ...createVoiceInputTarget(
        ownerKey,
        captured.readDraftMessage,
        (text, selection, rebase) => {
          if (rebase && captured.readResetGeneration && ownsDraft()) {
            transcript.current = {
              id: ++nextTranscriptId.current,
              ownerKey,
              generation: captured.readResetGeneration(),
              text,
              rebase,
            };
          }
          captured.onChangeDraftMessage(text);
          if (ownsDraft()) {
            latestInput.current.onChangeSelection(selection);
          }
        },
        () =>
          captured.readResetGeneration && ownsDraft()
            ? latestInput.current.selection
            : captured.selection,
      ),
      readResetGeneration: captured.readResetGeneration,
      label: captured.label,
      recordingHandler: captured.recordingHandler ?? null,
      open: () => {
        // The inspector's private stack can still report its thread after the pane closes.
        const root = rootNavigationRef.getRootState();
        if (!root) return;
        const { routes, index } = root;
        // Reopening a recording creates a new route key. Sidebar selection can also reuse
        // the old key for another thread, so match the draft before popping to it.
        const at = routes.findLastIndex((entry) => {
          if (entry.key === route.key && (entry.params === route.params || ownsDraft()))
            return true;
          if (entry.name === "Issue" && route.name === "Issue") {
            const key = selectedIssueKeyOf(route.params);
            return key !== null && selectedIssueKeyOf(entry.params) === key;
          }
          if (entry.name !== "Thread" || route.name !== "Thread") return false;
          const current = entry.params as ReactNavigation.RootParamList["Thread"];
          const original = route.params as ReactNavigation.RootParamList["Thread"];
          if (isNewTaskDraftKey(ownerKey)) return current?.draft?.draftId === ownerKey;
          return (
            original?.threadId !== undefined &&
            current?.threadId === original.threadId &&
            current.environmentId === original.environmentId
          );
        });
        if (at !== -1) {
          if (at !== index) rootNavigationRef.dispatch(StackActions.pop(index - at));
          return;
        }
        // Project picker routes create a new draft unless we reopen the one they created.
        const params =
          route.name === "Thread" && isNewTaskDraftKey(ownerKey)
            ? { draft: { draftId: ownerKey } }
            : route.params;
        rootNavigationRef.dispatch(StackActions.push(route.name, params));
      },
    });
  }, [input.ownerKey, route.key, route.name, route.params, session]);
  const owns = global.ownerKey === input.ownerKey;
  const globalNote = !global.ownerFocused && global.state.errorCode === "no-speech";
  const state = owns && !globalNote ? global.state : IDLE_STATE;
  const isBusy = voiceInputBlocksSubmission(state);
  const sendPending =
    global.pendingSendOwnerKey !== null && global.pendingSendOwnerKey === input.ownerKey;
  const isAvailable =
    isBusy || ((global.isAvailable || !!input.recordingHandler) && !global.isBusy);
  const micVisible =
    isAvailable && !isBusy && input.ownerKey !== null && !input.hidden && !input.recordingHandler;
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useFocusEffect(
    useCallback(() => {
      if (micVisible && prewarmConnection) {
        prewarmVoiceDestination(prewarmConnection, () =>
          appAtomRegistry.get(voiceInputAvailableAtom),
        );
      }
    }, [micVisible, prewarmConnection]),
  );
  return {
    dictationEdit: {
      idFor: (value: string) => {
        const pending = transcript.current;
        return pending &&
          pending.ownerKey === input.ownerKey &&
          pending.generation === input.readResetGeneration?.() &&
          pending.text === value
          ? pending.id
          : undefined;
      },
      rebase: (event: {
        value: string;
        selection: VoiceDraftSnapshot["selection"];
        dictationId?: number;
      }) => {
        const pending = transcript.current;
        if (!pending) return;
        if (
          event.dictationId === undefined ||
          event.dictationId === pending.id ||
          pending.ownerKey !== input.ownerKey ||
          pending.generation !== input.readResetGeneration?.() ||
          pending.text !== input.readDraftMessage()
        ) {
          transcript.current = null;
          return;
        }
        const result = pending.rebase({
          ownerKey: pending.ownerKey,
          text: event.value,
          selection: event.selection,
        });
        if (result.kind !== "commit") return;
        pending.text = result.text;
        return { value: result.text, selection: result.selection };
      },
    },
    isAvailable,
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    draftHadText: owns && global.draftHadText,
    rawAudio: owns && global.rawAudio,
    isBusy,
    freezesEditor: isBusy && (!input.readResetGeneration || sendPending),
    blocksSubmission: isBusy,
    start,
    stop: global.stop,
    cancel: global.cancel,
    discard: useCallback(() => session.cancel(input.ownerKey), [session, input.ownerKey]),
    sendPending,
    /** Finishes dictation and calls `send` once the transcript is in the draft. */
    queueSend: (send: () => void) =>
      input.ownerKey !== null && session.queueSend(input.ownerKey, send),
  };
}
