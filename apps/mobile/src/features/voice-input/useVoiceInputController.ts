import { StackActions, useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { use, useCallback, useEffect, useRef } from "react";
import {
  retriesKeptDictation,
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import * as Dialog from "../../components/ui/Dialog";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import { selectedIssueKeyOf } from "../issues/issueParams";
import { appAtomRegistry } from "../../state/atom-registry";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { useGlobalVoiceInput, voiceInputAvailableAtom } from "./VoiceInputProvider";
import { prewarmVoiceDestination, voicePrewarmConnectionAtom } from "./voiceDestination";
import { createVoiceInputTarget, type VoiceInputTarget } from "./voiceInputSession";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly label: string;
  readonly readDraftMessage: () => string | null;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly readResetGeneration?: () => number;
  readonly selection: ComposerEditorSelection;
  readonly readSelection?: () => ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly recordingHandler?: VoiceInputTarget["recordingHandler"];
  readonly onChangeDraftMessage: (value: string, selection: ComposerEditorSelection) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const global = useGlobalVoiceInput();
  const { session, disconnectedDestination } = global;
  const route = useRoute();
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
  const gt = useGT();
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
    if (
      !mounted.current ||
      !ownerKey ||
      ownerKey !== input.ownerKey ||
      captured.disabled ||
      captured.hidden ||
      !session.getSnapshot().focusedOwners.has(ownerKey)
    )
      return;
    // A kept recording is retried; choosing another place, as the alert suggests, would discard it.
    const retries = retriesKeptDictation(session.getSnapshot(), ownerKey);
    if (!captured.recordingHandler && disconnectedDestination !== null && !retries) {
      // Never another machine or this device: the person chose where their audio goes.
      const openVoice = () => navigation.navigate("SettingsVoice");
      Dialog.alert(
        gt`${{ environment: disconnectedDestination }} is not connected.`,
        gt`Reconnect it, or choose another place to transcribe in Voice settings.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          {
            text: gt`Voice settings`,
            onPress: () => (closeInspectorSheet ? closeInspectorSheet(openVoice) : openVoice()),
          },
        ],
      );
      return;
    }
    const ownsDraft = () => mounted.current && latestInput.current.ownerKey === ownerKey;
    void session.start({
      ...createVoiceInputTarget(
        ownerKey,
        captured.readDraftMessage,
        (text, selection) => {
          captured.onChangeDraftMessage(text, selection);
          if (ownsDraft()) {
            latestInput.current.onChangeSelection(selection);
          }
        },
        () =>
          (ownsDraft() ? latestInput.current : captured).readSelection?.() ?? captured.selection,
      ),
      readResetGeneration: captured.readResetGeneration,
      waitForDraft: captured.waitForDraft,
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
  }, [
    closeInspectorSheet,
    disconnectedDestination,
    gt,
    input.ownerKey,
    navigation,
    route.key,
    route.name,
    route.params,
    session,
  ]);
  const owns = global.ownerKey === input.ownerKey;
  const globalNote =
    !global.ownerFocused &&
    global.state.errorCode === "no-speech" &&
    global.silentBluetoothMicrophone === null;
  const state = owns && !globalNote ? global.state : IDLE_STATE;
  const isBusy = voiceInputBlocksSubmission(state);
  const sendPending =
    global.pendingSendOwnerKey !== null && global.pendingSendOwnerKey === input.ownerKey;
  const recordsRawAudio = !!input.recordingHandler && !retriesKeptDictation(global, input.ownerKey);
  const isAvailable =
    isBusy ||
    ((global.isAvailable || disconnectedDestination !== null || recordsRawAudio) && !global.isBusy);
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
    dictationEdit: session.dictationEditFor(input.ownerKey),
    isAvailable,
    state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    draftHadText: owns && global.draftHadText,
    rawAudio: owns && global.rawAudio,
    isBusy,
    freezesEditor: isBusy && (!input.readResetGeneration || sendPending),
    canApplySuggestion: () =>
      !latestInput.current.disabled &&
      latestInput.current.ownerKey === input.ownerKey &&
      session.getSnapshot().pendingSendOwnerKey !== input.ownerKey,
    blocksSubmission: isBusy,
    start,
    /** Sends the kept recording again; undefined when `start` would record a new one. */
    retry: state.hasRetainedRetry && isAvailable && !input.disabled ? start : undefined,
    stop: global.stop,
    cancel: global.cancel,
    silentBluetoothMicrophone: owns ? global.silentBluetoothMicrophone : null,
    switchToBuiltInMicrophone: global.switchToBuiltInMicrophone,
    discard: useCallback(() => session.cancel(input.ownerKey), [session, input.ownerKey]),
    sendPending,
    /** Finishes dictation and calls `send` once the transcript is in the draft. */
    queueSend: (send: () => void) =>
      input.ownerKey !== null && session.queueSend(input.ownerKey, send),
  };
}
