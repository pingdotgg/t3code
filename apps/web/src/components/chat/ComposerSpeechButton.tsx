import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { mSource, msg, useGT, useMessages } from "gt-react";
import { MicIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, type PointerEvent, type MouseEvent } from "react";

import { VoiceInputErrorPill } from "./VoiceInputErrorPill";
import { VoiceLevelLine } from "./VoiceLevelLine";
import { VOICE_LEVEL_PILL_METER, VOICE_LEVEL_PILL_SURFACE, VoiceInputPill } from "./VoiceInputPill";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  type useEnvironmentSpeechInput,
  useVoiceTranscriptionDestination,
} from "~/speech/useEnvironmentSpeechInput";
import {
  IDLE_VOICE_STATE,
  SILENT_LEVEL_HISTORY,
  useRetainedVoiceInputSession,
  useVoiceInputSessionSnapshot,
} from "~/speech/voiceInputSession";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type DownloadProgress = { downloaded: number; total: number } | null;

const keepFocus = (event: PointerEvent) => event.preventDefault();

/** One short status line per phase; also mirrored into the preview annotation editor. */
export function resolveSpeechPresentation(
  state: VoiceInputState,
  progress: DownloadProgress,
  resolve: MessageResolver = mSource,
): { status: string | null; active: boolean } {
  switch (state.phase) {
    case "idle":
      return { status: null, active: false };
    case "error":
      return { status: state.error ?? resolve(msg("Voice input failed")), active: false };
    case "preparing":
      return {
        status: progress
          ? resolve(
              msg`Downloading model ${{
                percent: speechModelDownloadPercent(
                  progress.downloaded,
                  Math.max(1, progress.total),
                ),
              }}%`,
            )
          : resolve(msg("Starting…")),
        active: true,
      };
    case "recording":
      return {
        status: resolve(msg({ context: "voice input status" })`Recording`),
        active: true,
      };
    case "transcribing":
      return { status: resolve(msg("Transcribing…")), active: true };
    case "post-processing":
      return { status: resolve(msg("Cleaning up…")), active: true };
  }
}

/** The recording-stop square, the same shape as the composer's Interrupt glyph. */
export function StopGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      className="size-3 text-destructive"
    >
      <rect x="2" y="2" width="8" height="8" rx="1.5" />
    </svg>
  );
}

type SpeechControlsProps = {
  state: VoiceInputState;
  rawAudio?: boolean | undefined;
  shortcutLabel?: string | null | undefined;
  disabled?: boolean | undefined;
  /** Compact matches the `xs` buttons beside text-field editors. */
  size?: "default" | "compact" | undefined;
  /**
   * Errors, a model download and transcript cleanup report in `ComposerSpeechNotice`, floating
   * beside this control, so the control keeps one size in every state.
   */
  floatingStatus?: boolean | undefined;
  /** A first-use model download in progress: the mic waits as a spinner until it ends. */
  download?: DownloadProgress | undefined;
  onStart(): void;
  onStop(): void;
  /** Called when the pointer or focus reaches the idle mic, so the model loads before a press. */
  onPrewarm?: (() => void) | undefined;
  microphoneHover?: ReturnType<typeof useEnvironmentSpeechInput>["microphoneHover"];
};

/**
 * The one dictation control: a mic that becomes Stop while it records and a spinner while
 * dictation starts or the transcript is on its way. It never moves or grows.
 */
function ComposerSpeechButton(props: SpeechControlsProps) {
  const gt = useGT();
  const m = useMessages();
  const { phase } = props.state;
  const pressed = useRef(false);
  const mouseRecording = useRef<{ ownerKey: string; stopped: boolean } | null>(null);
  const hover = props.microphoneHover;
  const attach = useStableCallback((button: HTMLButtonElement | null) => {
    if (!button || !hover) return;
    // Stop turns back into the mic under a stationary mouse, without a new pointerenter.
    const take = mouseRecording.current;
    mouseRecording.current = null;
    if (take?.stopped && take.ownerKey === hover.ownerKey && button.matches(":hover"))
      hover.enter("repeat");
    return hover.leave;
  });
  const leave = () => {
    mouseRecording.current = null;
    hover?.leave();
  };
  if (phase === "error" && !props.floatingStatus) return null;
  const download = props.rawAudio ? null : (props.download ?? null);
  const recording = phase === "recording";
  // With its notice floating, a failed dictation leaves the mic ready to record again.
  const idle = (phase === "idle" || phase === "error") && download === null;
  // A failed transcription keeps its audio, so the next press retries it instead of recording.
  const retries =
    !props.rawAudio && phase === "error" && props.state.errorCode === "transcription-failed";
  const label = idle
    ? retries
      ? gt`Retry transcription`
      : props.rawAudio
        ? gt`Record audio`
        : gt`Start voice input`
    : recording
      ? gt`Stop voice input`
      : phase === "transcribing" && props.rawAudio
        ? gt`Saving…`
        : (resolveSpeechPresentation(
            download ? { ...props.state, phase: "preparing" } : props.state,
            download,
            m,
          ).status ?? "");
  const showsShortcut = (idle || recording) && props.shortcutLabel;
  const onClick = (event: MouseEvent) => {
    if (pressed.current && event.detail > 0) {
      pressed.current = false;
      return;
    }
    if (recording) {
      if (mouseRecording.current) mouseRecording.current.stopped = event.detail > 0;
      props.onStop();
    } else if (idle && !props.disabled) props.onStart();
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          ref={hover ? attach : undefined}
          type="button"
          size={props.size === "compact" ? "icon-xs" : "icon-sm"}
          variant="ghost"
          aria-label={label}
          aria-busy={!idle && !recording ? true : undefined}
          aria-disabled={!idle && !recording ? true : undefined}
          disabled={idle && props.disabled}
          onPointerDown={(event) => {
            keepFocus(event);
            pressed.current =
              event.pointerType === "mouse" && event.button === 0 && hover?.press() === true;
            if (pressed.current && hover)
              mouseRecording.current = { ownerKey: hover.ownerKey, stopped: false };
          }}
          onPointerEnter={(event) => {
            if (idle) props.onPrewarm?.();
            if (event.pointerType === "mouse" && event.buttons === 0) hover?.enter("pointer");
          }}
          onPointerLeave={leave}
          onPointerCancel={leave}
          onFocus={idle ? props.onPrewarm : undefined}
          onClick={onClick}
          className="shrink-0"
        />
      }
      label={
        <>
          <div>
            {label}
            {showsShortcut ? ` (${props.shortcutLabel})` : ""}
          </div>
          {recording ? <div>{gt`Esc discards the recording`}</div> : null}
        </>
      }
    >
      {idle ? <MicIcon /> : recording ? <StopGlyph /> : <Spinner aria-hidden size="sm" />}
    </SharedTooltipTrigger>
  );
}

/** Every dictation state for one editor: the mic, its error, and Skip while a transcript is cleaned up. */
export function ComposerSpeechControls(
  props: SpeechControlsProps & { onCancel(): void; onSkipPostProcessing(): void },
) {
  const gt = useGT();
  // With a floating status, ComposerSpeechNotice shows (and clears) the note instead.
  const heardNothing = useQuietNoSpeech(
    props.floatingStatus ? IDLE_VOICE_STATE : props.state,
    props.onCancel,
  );
  if (props.floatingStatus) return <ComposerSpeechButton {...props} />;
  if (heardNothing) {
    return (
      <VoiceInputPill size={props.size}>
        <span role="status" className="px-3 text-sm text-muted-foreground">
          {gt`No speech heard`}
        </span>
      </VoiceInputPill>
    );
  }
  if (props.state.phase === "error") {
    return (
      <VoiceInputErrorPill
        size={props.size}
        error={props.state.error}
        errorAction={props.state.errorAction}
        errorCode={props.state.errorCode}
        disabled={props.disabled ?? false}
        cancelShortcutLabel="Esc"
        onRetry={props.onStart}
        onDismiss={props.onCancel}
      />
    );
  }
  return (
    <>
      {props.state.phase !== "post-processing" ? null : (
        <Button
          type="button"
          size={props.size === "compact" ? "xs-pill" : "sm-pill"}
          variant="ghost"
          onPointerDown={keepFocus}
          onClick={props.onSkipPostProcessing}
          className="shrink-0"
        >
          {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
        </Button>
      )}
      <ComposerSpeechButton {...props} />
    </>
  );
}

/** A first-use model download, reported where the mic sits until dictation can start. */
function ComposerSpeechDownload(props: {
  progress: NonNullable<DownloadProgress>;
  onCancel(): void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { status } = resolveSpeechPresentation(
    { phase: "preparing", error: null, errorAction: null },
    props.progress,
    m,
  );
  return (
    <VoiceInputPill>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={gt`Cancel download`}
            onPointerDown={keepFocus}
            onClick={props.onCancel}
            className="shrink-0"
          />
        }
        label={gt`Cancel download`}
      >
        <XIcon />
      </SharedTooltipTrigger>
      <div role="status" className="flex min-w-0 items-center gap-2 pe-2.5">
        <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
        <span className="min-w-0 truncate text-sm text-muted-foreground">{status}</span>
      </div>
    </VoiceInputPill>
  );
}

/** Subscribe here so microphone levels never re-render the editor. */
export function ComposerDictationLevel(props: {
  ownerKey: string;
  live: boolean;
  /**
   * `row` fills an empty draft; `pill` is the capsule's meter that floats above the editor.
   * `compact` shares the controls row.
   */
  size?: "row" | "pill" | "compact";
}) {
  const { session } = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { target } = useVoiceInputSessionSnapshot(session);
  const owns = session !== null && target?.ownerKey === props.ownerKey;
  // After Stop the bars hold their last shape, dimmed, until the transcript takes their place.
  return (
    <VoiceLevelLine
      subscribe={owns ? session.subscribeLevel : undefined}
      history={session?.getLevelHistory() ?? SILENT_LEVEL_HISTORY}
      fadeEdges={props.size === "pill" ? "symmetric" : true}
      className={cn(
        "text-foreground",
        props.size === "pill"
          ? cn(VOICE_LEVEL_PILL_METER, "mx-0.5 w-48")
          : props.size === "compact"
            ? "h-5 min-w-6 flex-1"
            : "h-8 w-full",
        !props.live && "opacity-50",
      )}
    />
  );
}

export function ComposerDictationLevelPill(props: { ownerKey: string; live: boolean }) {
  return (
    <div
      className={cn(
        VOICE_LEVEL_PILL_SURFACE,
        "flex h-8 items-center rounded-full px-0.75",
        // Rises into place from the composer below it.
        "origin-bottom transition-[opacity,translate,scale] duration-260 ease-out starting:translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
      )}
    >
      <ComposerDictationLevel size="pill" ownerKey={props.ownerKey} live={props.live} />
    </div>
  );
}

/**
 * Silence is not a failure: its note is quiet and clears itself. True while `state` is that note,
 * which `onDismiss` ends after a moment.
 */
export function useQuietNoSpeech(state: VoiceInputState, onDismiss: () => void): boolean {
  const heardNothing = state.phase === "error" && state.errorCode === "no-speech";
  const dismiss = useEffectEvent(onDismiss);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer clears the "no speech" note
  useEffect(() => {
    if (!heardNothing) return;
    const timer = window.setTimeout(dismiss, 2_500);
    return () => window.clearTimeout(timer);
  }, [heardNothing]);
  return heardNothing;
}

/**
 * What dictation has to say while its control stays put: a failure and how to recover, a model
 * download with its cancel, or transcript cleanup with Skip. Null when there is nothing to say.
 */
export function ComposerSpeechNotice(props: {
  state: VoiceInputState;
  download: DownloadProgress;
  disabled?: boolean;
  onStart(): void;
  onCancel(): void;
  onCancelDownload(): void;
  onSkipPostProcessing(): void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { phase } = props.state;
  const heardNothing = useQuietNoSpeech(props.state, props.onCancel);

  const content =
    phase === "idle" && props.download ? (
      <ComposerSpeechDownload progress={props.download} onCancel={props.onCancelDownload} />
    ) : heardNothing ? (
      <VoiceInputPill>
        <span role="status" className="px-3 text-sm text-muted-foreground">
          {gt`No speech heard`}
        </span>
      </VoiceInputPill>
    ) : phase === "error" ? (
      <VoiceInputErrorPill
        error={props.state.error}
        errorAction={props.state.errorAction}
        errorCode={props.state.errorCode}
        disabled={props.disabled ?? false}
        cancelShortcutLabel="Esc"
        onRetry={props.onStart}
        onDismiss={props.onCancel}
      />
    ) : phase === "post-processing" ? (
      <VoiceInputPill>
        <div role="status" className="flex min-w-0 items-center gap-2 ps-3">
          <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
          <span className="min-w-0 truncate text-sm text-muted-foreground">
            {resolveSpeechPresentation(props.state, null, m).status}
          </span>
        </div>
        <Button
          type="button"
          size="sm-pill"
          variant="ghost"
          onPointerDown={keepFocus}
          onClick={props.onSkipPostProcessing}
          className="shrink-0"
        >
          {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
        </Button>
      </VoiceInputPill>
    ) : null;
  // The capsules are translucent; this backs them so text under the notice does not show through.
  return content ? (
    <div className="absolute end-0 bottom-full z-20 mb-2 w-max max-w-[min(22rem,100%)] rounded-full bg-popover shadow-lg">
      {content}
    </div>
  ) : null;
}
