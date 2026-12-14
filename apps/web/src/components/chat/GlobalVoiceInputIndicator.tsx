import { useGT, useMessages } from "gt-react";

import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import {
  IDLE_VOICE_STATE,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  useVoiceOwnerPresented,
} from "../../speech/voiceInputSession";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { resolveSpeechPresentation, StopGlyph, useQuietNoSpeech } from "./ComposerSpeechButton";
import { VoiceInputErrorPill } from "./VoiceInputErrorPill";
import { VoiceLevelLine } from "./VoiceLevelLine";

/**
 * Keeps the chosen destination's dictation alive across navigation and, while the draft it
 * records into is off screen, names that draft so it can be stopped or returned to.
 */
export function GlobalVoiceInputIndicator({ hidden = false }: { hidden?: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const { session } = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { state, target } = useVoiceInputSessionSnapshot(session);
  const presented = useVoiceOwnerPresented(target?.ownerKey ?? null);
  const { levels } = useVoiceInputSessionActivity(
    hidden || presented ? null : session,
    target?.ownerKey ?? null,
  );
  // The draft's own composer shows this note while it is on screen; off screen it shows here.
  const heardNothing = useQuietNoSpeech(
    hidden || presented || !session ? IDLE_VOICE_STATE : state,
    () => session?.cancel(),
  );
  if (hidden) return null;
  const recording = state.phase === "recording";
  const status =
    target?.attachRecording && state.phase === "transcribing"
      ? gt`Saving…`
      : (resolveSpeechPresentation(state, null, m).status ?? "");
  if (!session || !target || state.phase === "idle" || presented) {
    return (
      <span role="status" className="sr-only">
        {recording || state.phase === "transcribing" ? status : null}
      </span>
    );
  }
  const threadLabel = target.label ?? gt`Untitled thread`;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4">
      <div className="pointer-events-auto flex max-w-full items-center gap-1 rounded-full bg-popover p-0.5 shadow-lg/5 ring-1 ring-border [-webkit-app-region:no-drag]">
        {state.phase === "error" ? (
          <Button
            type="button"
            size="sm-pill"
            variant="ghost"
            disabled={!target.open}
            onClick={() => target.open?.()}
            className="min-w-0 shrink"
          >
            <span className="truncate">{threadLabel}</span>
          </Button>
        ) : (
          // The level is the whole face of the pill; the thread it records into is its tooltip.
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="sm-pill"
                variant="ghost"
                disabled={!target.open}
                onClick={() => target.open?.()}
                className="shrink-0"
              />
            }
            label={threadLabel}
          >
            <span className="sr-only">{threadLabel}</span>
            <VoiceLevelLine
              revision={levels}
              history={session.getLevelHistory()}
              className="h-4 w-16 shrink-0 text-foreground"
            />
          </SharedTooltipTrigger>
        )}
        {heardNothing ? (
          <span role="status" className="px-3 text-sm text-muted-foreground">
            {gt`No speech heard`}
          </span>
        ) : state.phase === "error" ? (
          <VoiceInputErrorPill
            error={state.error}
            errorAction={
              target.attachRecording && state.errorAction === "retry" ? null : state.errorAction
            }
            errorCode={state.errorCode}
            onRetry={() => void session.start(target)}
            onDismiss={() => session.cancel()}
          />
        ) : recording ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost"
                aria-label={gt`Stop voice input`}
                onClick={() => void session.stop()}
                className="shrink-0"
              />
            }
            label={gt`Stop voice input`}
          >
            <StopGlyph />
          </SharedTooltipTrigger>
        ) : (
          <span
            role="status"
            aria-label={status}
            className="flex size-8 shrink-0 items-center justify-center sm:size-7"
          >
            <Spinner aria-hidden size="sm" tone="muted" />
          </span>
        )}
        {state.phase === "post-processing" ? (
          <Button
            type="button"
            size="sm-pill"
            variant="ghost"
            onClick={() => session.skipPostProcessing()}
            className="shrink-0"
          >
            {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
