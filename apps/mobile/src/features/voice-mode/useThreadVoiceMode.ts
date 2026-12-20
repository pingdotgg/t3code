import { useFocusEffect } from "@react-navigation/native";
import type { VoiceModeController, VoiceModeState } from "@t3tools/client-runtime/voice-mode";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { useStableCallback } from "../../lib/useStableCallback";
import { appVoiceModePlatform } from "./appVoiceModePlatform";
import {
  createThreadVoiceMode,
  suspendForAppState,
  type ThreadComposerVoiceMode,
} from "./threadVoiceMode";

type ComposerInput = Omit<ThreadComposerVoiceMode, "onStateChange">;

export type ThreadVoiceMode = {
  readonly controller: VoiceModeController;
  readonly state: VoiceModeState;
};

function createComposerVoiceMode(composer: ComposerInput) {
  const listeners = new Set<() => void>();
  const controller = createThreadVoiceMode(
    {
      ...composer,
      onStateChange: () => {
        for (const listener of listeners) listener();
      },
    },
    appVoiceModePlatform,
  );
  return {
    controller,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Voice Mode for the composer of `threadRef`. It ends when the composer shows another thread or
 * unmounts, and pauses, until the person resumes, whenever they can no longer follow it: the app
 * goes to the background, they leave the screen, or the environment disconnects.
 */
export function useThreadVoiceMode(input: {
  readonly threadRef: ScopedThreadRef;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly hidden: boolean;
  readonly composer: ComposerInput;
}): ThreadVoiceMode {
  // Voice Mode reads and sends the draft after awaits, so it must reach the latest composer.
  const openMicrophone = useStableCallback(input.composer.openMicrophone);
  const readComposer = useStableCallback(input.composer.readComposer);
  const submit = useStableCallback(input.composer.submit);
  const [voiceMode] = useState(() =>
    createComposerVoiceMode({ openMicrophone, readComposer, submit }),
  );
  const { controller } = voiceMode;
  const state = useSyncExternalStore(voiceMode.subscribe, () => controller.state);
  const { environmentId, threadId } = input.threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone and playback when the composer shows another thread
  useEffect(() => {
    if (!input.enabled) controller.end();
    else controller.targetChanged({ environmentId, threadId });
  }, [controller, environmentId, threadId, input.enabled]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone and playback when the composer unmounts
  useEffect(() => () => controller.end(), [controller]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a message sent while disconnected would wait in the outbox, and its reply could not be heard
  useEffect(() => {
    if (!input.connected) controller.suspend("disconnected");
  }, [controller, input.connected]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops capture and playback while the composer is out of view
  useEffect(() => {
    if (input.hidden) controller.suspend("screen-left");
  }, [controller, input.hidden]);
  useFocusEffect(useCallback(() => () => controller.suspend("screen-left"), [controller]));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to app backgrounding, which Voice Mode must not listen or speak through
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (appState) =>
      suspendForAppState(controller, appState),
    );
    return () => subscription.remove();
  }, [controller]);
  return { controller, state };
}
