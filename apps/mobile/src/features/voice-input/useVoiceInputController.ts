import { StackActions, useFocusEffect, useRoute, useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { use, useCallback, useEffect, useRef } from "react";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import { selectedIssueKeyOf } from "../issues/issueParams";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { useGlobalVoiceInput, voiceInputAvailableAtom } from "./VoiceInputProvider";
import { prewarmVoiceDestination, voicePrewarmConnectionAtom } from "./voiceDestination";
import { createVoiceInputTarget } from "./voiceInputSession";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly recording?:
    | {
        readonly selected: boolean;
        readonly save: (uri: string, signal: AbortSignal) => Promise<boolean>;
      }
    | undefined;
  readonly label: string;
  readonly readDraftMessage: () => string | null;
  readonly selection: ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const global = useGlobalVoiceInput();
  const { session } = global;
  const route = useRoute();
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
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
    const { ownerKey } = captured;
    if (!ownerKey || captured.disabled) return;
    const ownsDraft = () => mounted.current && latestInput.current.ownerKey === ownerKey;
    const recording = captured.recording;
    if (recording && !recording.selected && !appAtomRegistry.get(voiceInputAvailableAtom)) {
      const openVoice = () => navigation.navigate("SettingsVoice");
      if (closeInspectorSheet) closeInspectorSheet(openVoice);
      else openVoice();
      return;
    }
    void session.start(
      {
        ...createVoiceInputTarget(
          ownerKey,
          captured.readDraftMessage,
          (text, selection) => {
            captured.onChangeDraftMessage(text);
            if (ownsDraft()) {
              latestInput.current.onChangeSelection(selection);
            }
          },
          captured.selection,
        ),
        label: captured.label,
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
      },
      recording?.selected ? { kind: "record", save: recording.save } : undefined,
    );
  }, [closeInspectorSheet, navigation, route.key, route.name, route.params, session]);
  const owns = global.ownerKey === input.ownerKey;
  const globalNote = !global.ownerFocused && global.state.errorCode === "no-speech";
  const state = owns && !globalNote ? global.state : IDLE_STATE;
  const isBusy = voiceInputBlocksSubmission(state);
  const isAvailable = isBusy || ((global.isAvailable || !!input.recording) && !global.isBusy);
  const micVisible = isAvailable && !isBusy && input.ownerKey !== null && !input.hidden;
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useFocusEffect(
    useCallback(() => {
      if (micVisible && !input.recording?.selected && prewarmConnection) {
        prewarmVoiceDestination(prewarmConnection, () =>
          appAtomRegistry.get(voiceInputAvailableAtom),
        );
      }
    }, [micVisible, input.recording?.selected, prewarmConnection]),
  );
  return {
    isAvailable,
    transcribingClip: owns && global.action === "transcribe",
    recordingClip: owns && global.action === "record" && isBusy,
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    draftHadText: owns && global.draftHadText,
    isBusy,
    freezesEditor: isBusy,
    blocksSubmission: isBusy,
    start,
    stop: global.stop,
    cancel: global.cancel,
    discard: useCallback(() => session.cancel(input.ownerKey), [session, input.ownerKey]),
    sendPending:
      global.pendingSendOwnerKey !== null && global.pendingSendOwnerKey === input.ownerKey,
    /** Finishes dictation and calls `send` once the transcript is in the draft. */
    queueSend: (send: () => void) =>
      input.ownerKey !== null && session.queueSend(input.ownerKey, send),
  };
}
