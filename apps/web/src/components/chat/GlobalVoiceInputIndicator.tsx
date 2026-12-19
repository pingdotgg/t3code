import { useGT, useMessages } from "gt-react";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import {
  IDLE_VOICE_STATE,
  useRetainedVoiceInputSession,
  useVoiceInputSessionSnapshot,
  useVoiceOwnerPresented,
} from "../../speech/voiceInputSession";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { DiscardRecording, VoiceScopeStatus } from "./VoiceScopeStatus";
import { resolveSpeechPresentation, StopGlyph, useQuietNoSpeech } from "./ComposerSpeechButton";
import { VoiceInputErrorPill } from "./VoiceInputErrorPill";
import { VOICE_LEVEL_PILL_SURFACE } from "./VoiceInputPill";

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
  // The draft's own composer shows this note while it is on screen; off screen it shows here.
  const heardNothing = useQuietNoSpeech(
    hidden || presented || !session ? IDLE_VOICE_STATE : state,
    () => session?.cancel(),
  );
  if (hidden || !session || !target || state.phase === "idle" || presented) return null;
  const recording = state.phase === "recording";
  const threadLabel = target.label ?? gt`Untitled thread`;
  const status =
    target.attachRecording && state.phase === "transcribing"
      ? gt`Saving…`
      : (resolveSpeechPresentation(state, null, m).status ?? "");

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4">
      <div
        className={cn(
          VOICE_LEVEL_PILL_SURFACE,
          "flex max-w-full items-center gap-1 rounded-full p-0.5 [-webkit-app-region:no-drag] [&_button:enabled]:pointer-events-auto [&_[tabindex='0']]:pointer-events-auto",
        )}
      >
        {state.phase !== "error" ? (
          <DiscardRecording
            onCancel={() => {
              if (session.ownerKey === target.ownerKey) session.cancel();
            }}
          />
        ) : null}
        {state.phase === "error" ? (
          <Button
            type="button"
            size="sm-pill"
            variant="ghost"
            disabled={!target.open}
            onClick={() => target.open?.()}
            className="min-w-0 shrink"
          >
            <span className="truncate" dir={textDirection(threadLabel)}>
              {threadLabel}
            </span>
          </Button>
        ) : (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="sm-pill"
                variant="ghost"
                disabled={!target.open}
                onClick={() => target.open?.()}
                aria-label={threadLabel}
                onPointerDown={(event) => event.preventDefault()}
                className="min-w-0 shrink"
              />
            }
            label={threadLabel}
          >
            <VoiceScopeStatus
              session={session}
              phase={state.phase}
              status={status}
              compact
              announceStatus={false}
            />
          </SharedTooltipTrigger>
        )}
        {state.phase !== "error" ? (
          <span role="status" className="sr-only">
            {status}
          </span>
        ) : null}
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
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => void session.stop()}
                className="shrink-0"
              />
            }
            label={gt`Stop voice input`}
          >
            <StopGlyph />
          </SharedTooltipTrigger>
        ) : null}
        {state.phase === "post-processing" ? (
          <Button
            type="button"
            size="sm-pill"
            variant="ghost"
            onPointerDown={(event) => event.preventDefault()}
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
