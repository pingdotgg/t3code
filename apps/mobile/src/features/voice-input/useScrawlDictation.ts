import type { EnvironmentId } from "@t3tools/contracts";
import { useFocusEffect } from "@react-navigation/native";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useCallback, useId } from "react";

import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { createVoiceInputTarget, type VoiceTranscriptFinalizer } from "./voiceInputSession";

const SCRAWL_MAX_DURATION_MS = 5 * 60_000;

const IDLE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useScrawlDictation(input: {
  readonly ownerKey: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly finalizeTranscript?: VoiceTranscriptFinalizer;
}) {
  const voice = useGlobalVoiceInput();
  const { session } = voice;
  const ownerKey = `scrawl:${useId()}:${input.ownerKey}`;
  const owns = voice.ownerKey === ownerKey;
  const isBusy = owns && voice.isBusy;
  const isAvailable = isBusy || (voice.isAvailable && !voice.isBusy);
  useFocusEffect(
    useCallback(() => {
      session.setOwnerFocused(ownerKey, true);
      return () => {
        session.cancel(ownerKey);
        session.setOwnerFocused(ownerKey, false);
      };
    }, [ownerKey, session]),
  );

  function start() {
    if (
      !voice.isAvailable ||
      voiceInputBlocksSubmission(session.controller.currentState) ||
      !session.getSnapshot().focusedOwners.has(ownerKey)
    )
      return false;
    // A private, empty target keeps the composer's text, attachments and queued sends out of this turn.
    void session.start({
      ...createVoiceInputTarget(
        ownerKey,
        () => "",
        () => {},
        { start: 0, end: 0 },
      ),
      environmentId: input.environmentId,
      label: input.label,
      ...(input.finalizeTranscript ? { finalizeTranscript: input.finalizeTranscript } : {}),
      timeline: { maxDurationMs: SCRAWL_MAX_DURATION_MS },
    });
    return (
      session.ownerKey === ownerKey && voiceInputBlocksSubmission(session.controller.currentState)
    );
  }

  return {
    state: owns ? voice.state : IDLE,
    isAvailable,
    isBusy,
    audioLevels: voice.audioLevels,
    ownerKey,
    captureConfirmed: owns && voice.captureConfirmed,
    start,
    stop: () => {
      if (session.ownerKey === ownerKey) void session.controller.stop();
    },
    cancel: () => session.cancel(ownerKey),
  };
}
