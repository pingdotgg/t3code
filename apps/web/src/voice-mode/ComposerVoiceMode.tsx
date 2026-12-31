import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { VoiceModeView } from "@t3tools/client-runtime/voice-mode";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AudioLinesIcon, XIcon } from "lucide-react";
import { useEffect, useSyncExternalStore, type PointerEvent } from "react";

import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { VOICE_LEVEL_PILL_SURFACE } from "../components/chat/VoiceInputPill";
import { isSideChatShortcutTarget } from "../components/chat/useChatShortcuts";
import { useStableCallback } from "../hooks/useStableCallback";
import { useOwnerWindow } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { registerCommands } from "../shortcuts/dispatcher";
import { useVoiceTranscriptionDestination } from "../speech/useEnvironmentSpeechInput";
import type { VoiceInputSession } from "../speech/voiceInputSession";
import {
  disableVoiceMode,
  getVoiceModeView,
  registerVoiceModeHost,
  subscribeVoiceMode,
  toggleVoiceMode,
  voiceModeSessionChanged,
} from "./voiceModeStore";

const keepFocus = (event: PointerEvent) => event.preventDefault();

// No destination chosen, and none on this machine that the first press could grant.
function needsTranscriptionSetup(destination: ReturnType<typeof useVoiceTranscriptionDestination>) {
  return destination.grantId === null && !destination.localDefaultEnvironmentId;
}

type ComposerSpeech = {
  readonly available: boolean;
  readonly busyElsewhere: boolean;
  start(): Promise<void>;
  cancel(): void;
  readonly session: VoiceInputSession | null;
};

/**
 * Offers voice mode on the thread this composer shows. Voice mode listens and sends through the
 * composer's own dictation and Send, so every transcription setting applies to it.
 */
export function useVoiceModeHost(input: {
  /** Null where voice mode is not offered, such as a draft or a hidden thread. */
  readonly threadRef: ScopedThreadRef | null;
  readonly ownerKey: string;
  readonly speech: ComposerSpeech;
  /** Send while recording, as the Send button does. */
  readonly submit: () => void;
  /** A side chat's composer claims shortcuts pressed in its pane. */
  readonly embedded: boolean;
  readonly terminalOpen: boolean;
}) {
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const needsSetup = needsTranscriptionSetup(useVoiceTranscriptionDestination());
  const ownerKey = useStableCallback(() => input.ownerKey);
  const readSession = useStableCallback(() => input.speech.session);
  const startDictation = useStableCallback(async () => {
    if (input.speech.available) return input.speech.start();
    // Without a transcription destination the mic is hidden; voice mode opens its setup instead.
    if (needsSetup)
      await navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
  });
  const submit = useStableCallback(() => input.submit());
  const cancelDictation = useStableCallback(() => input.speech.cancel());
  const openVoiceSettings = useStableCallback((section: "transcription" | "read-aloud") => {
    void navigate({
      to: "/settings/voice",
      hash: section === "read-aloud" ? "read-aloud" : "voice-transcription-destination",
    });
  });
  const environmentId = input.threadRef?.environmentId ?? null;
  const threadId = input.threadRef?.threadId ?? null;
  const { embedded } = input;
  const shortcutContext = useStableCallback(() => ({ terminalOpen: input.terminalOpen }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers this thread to the voice mode store while its composer is mounted
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const threadRef = { environmentId, threadId };
    const unregister = registerVoiceModeHost({
      threadRef,
      ownerKey,
      session: readSession,
      startDictation,
      submit,
      cancelDictation,
      openVoiceSettings,
    });
    const unbind = registerCommands(
      {
        "composer.voiceMode": (event) => {
          event.preventDefault();
          if (!event.repeat) toggleVoiceMode(threadRef);
        },
      },
      {
        view,
        when: (event) => isSideChatShortcutTarget(event.target) === embedded,
        context: shortcutContext,
      },
    );
    return () => {
      unbind();
      unregister();
    };
  }, [
    environmentId,
    threadId,
    embedded,
    view,
    shortcutContext,
    ownerKey,
    readSession,
    startDictation,
    submit,
    cancelDictation,
    openVoiceSettings,
  ]);

  const { session } = input.speech;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the voice mode store which recording session to hear once the transcription destination changes
  useEffect(() => voiceModeSessionChanged(session), [session]);
}

/** Voice mode as the composer shows it; null when it runs on another thread or is off. */
export function useComposerVoiceMode(threadRef: ScopedThreadRef | null) {
  const view = useSyncExternalStore(subscribeVoiceMode, getVoiceModeView);
  if (view.phase === "off" || threadRef === null || view.threadKey !== scopedThreadKey(threadRef))
    return null;
  return { view, threadRef };
}

function controlLabel(gt: ReturnType<typeof useGT>, view: VoiceModeView | null) {
  if (view === null) return gt`Start voice mode`;
  if (view.phase === "speaking") return gt`Stop reading`;
  if (view.phase === "paused" && (view.reason === "failed" || view.reason === "interrupted"))
    return gt`Resume voice mode`;
  return gt`End voice mode`;
}

/** Turns voice mode on beside the mic; while on, it stops a reading, resumes, or ends it. */
export function ComposerVoiceModeButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly voiceMode: VoiceModeView | null;
  /** The mic shows, so dictation can record here. */
  readonly micShown: boolean;
  readonly disabled: boolean;
  readonly shortcutLabel: string | null;
}) {
  const gt = useGT();
  const destination = useVoiceTranscriptionDestination();
  const label = controlLabel(gt, props.voiceMode);
  const on = props.voiceMode !== null;
  // Without a destination the mic hides; voice mode stays, and its press opens the setup.
  const offered =
    on ||
    (typeof AudioWorkletNode !== "undefined" &&
      (props.micShown || needsTranscriptionSetup(destination)));
  if (!offered) return null;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant={on ? "secondary" : "ghost"}
          aria-label={label}
          aria-pressed={on}
          disabled={!on && props.disabled}
          onPointerDown={keepFocus}
          onClick={() => toggleVoiceMode(props.threadRef)}
        />
      }
      label={
        <>
          <div>
            {label}
            {props.shortcutLabel ? ` (${props.shortcutLabel})` : ""}
          </div>
          {on ? null : <div>{gt`Talk with the agent hands-free`}</div>}
        </>
      }
    >
      <AudioLinesIcon />
    </SharedTooltipTrigger>
  );
}

function statusText(gt: ReturnType<typeof useGT>, view: VoiceModeView) {
  switch (view.phase) {
    case "listening":
      return gt({ context: "voice mode status" })`Listening`;
    case "sending":
      return gt({ context: "voice mode status" })`Sending`;
    case "working":
      return gt({ context: "voice mode status, the agent is working" })`Working`;
    case "speaking":
      return gt({ context: "voice mode status" })`Reading the reply`;
    case "paused":
      switch (view.reason) {
        case "approval":
          return gt`Voice mode paused for an approval`;
        case "input":
          return gt`Voice mode paused for your answer`;
        case "failed":
          return gt`Voice mode paused: the turn failed`;
        case "interrupted":
          return gt`Voice mode paused: the turn stopped`;
      }
  }
}

/** Where voice mode is in its loop, beside the dictation meter above the composer, with a way out. */
export function ComposerVoiceModeStatus(props: {
  readonly threadRef: ScopedThreadRef;
  readonly voiceMode: VoiceModeView;
}) {
  const gt = useGT();
  if (props.voiceMode.phase === "off") return null;
  const resumable =
    props.voiceMode.phase === "paused" &&
    (props.voiceMode.reason === "failed" || props.voiceMode.reason === "interrupted");
  return (
    <div
      className={cn(
        VOICE_LEVEL_PILL_SURFACE,
        "pointer-events-auto flex min-h-9 min-w-0 max-w-full items-center gap-1.5 rounded-full p-0.5 sm:min-h-8",
      )}
    >
      <span role="status" className="flex min-w-0 items-center gap-2 ps-3">
        <AudioLinesIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 py-1 text-sm text-balance text-muted-foreground">
          {statusText(gt, props.voiceMode)}
        </span>
      </span>
      {resumable ? (
        <Button
          type="button"
          size="sm-pill"
          variant="ghost"
          onPointerDown={keepFocus}
          onClick={() => toggleVoiceMode(props.threadRef)}
        >
          {gt({ context: "verb, resumes voice mode" })`Resume`}
        </Button>
      ) : null}
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={gt`End voice mode`}
            onPointerDown={keepFocus}
            onClick={() => disableVoiceMode(props.threadRef)}
          />
        }
        label={gt`End voice mode`}
      >
        <XIcon />
      </SharedTooltipTrigger>
    </div>
  );
}
