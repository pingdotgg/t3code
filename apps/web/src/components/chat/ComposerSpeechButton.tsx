import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { msg, useGT, useMessages } from "gt-react";
import { MicIcon, XIcon } from "lucide-react";
import { createContext, use, useEffect, useEffectEvent, type PointerEvent } from "react";

import { VoiceInputErrorPill } from "./VoiceInputErrorPill";
import { VoiceLevelLine } from "./VoiceLevelLine";
import { VoiceInputPill } from "./VoiceInputPill";
import { m, type MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import {
  SILENT_LEVEL_HISTORY,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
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
  resolve: MessageResolver = m,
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
export function StopGlyph(props: { tone?: "destructive" | "current" }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="currentColor"
      aria-hidden="true"
      className={props.tone === "current" ? "size-3" : "size-3 text-destructive"}
    >
      <rect x="2" y="2" width="8" height="8" rx="1.5" />
    </svg>
  );
}

type SpeechControlsProps = {
  state: VoiceInputState;
  shortcutLabel?: string | null | undefined;
  disabled?: boolean | undefined;
  /** Compact matches the `xs` buttons beside text-field editors. */
  size?: "default" | "compact" | undefined;
  /** Inside the capsule shared with the send button: round, so it nests in the capsule's end. */
  joined?: boolean | undefined;
  /**
   * Errors, a model download and transcript cleanup report in `ComposerSpeechNotice`, floating
   * beside this control, so the control keeps one size in every state.
   */
  floatingStatus?: boolean | undefined;
  /** A first-use model download in progress: the mic waits as a spinner until it ends. */
  download?: DownloadProgress | undefined;
  onStart(): void;
  onStop(): void;
};

/**
 * The one dictation control: a mic that becomes Stop while it records and a spinner while
 * dictation starts or the transcript is on its way. It never moves or grows.
 */
/** True inside the composer's filled pill, where the pill's own color and fill replace a button's. */
export const ComposerFilledPillContext = createContext(false);

// A slot of the filled pill: no fill or border of its own, only the pill's text color and a hover wash.
const FILLED_PILL_SLOT_CLASS_NAME =
  "flex size-9 shrink-0 items-center justify-center rounded-full text-current outline-none transition-colors duration-150 enabled:cursor-pointer enabled:hover:bg-white/16 focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-inset forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid forced-colors:focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-default aria-disabled:hover:bg-transparent sm:size-8 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4";

function ComposerSpeechButton(props: SpeechControlsProps) {
  const gt = useGT();
  const m = useMessages();
  const inFilledPill = use(ComposerFilledPillContext);
  const { phase } = props.state;
  if (phase === "error" && !props.floatingStatus) return null;
  const download = props.download ?? null;
  const recording = phase === "recording";
  // With its notice floating, a failed dictation leaves the mic ready to record again.
  const idle = (phase === "idle" || phase === "error") && download === null;
  // A failed transcription keeps its audio, so the next press retries it instead of recording.
  const retries = phase === "error" && props.state.errorCode === "transcription-failed";
  const label = idle
    ? retries
      ? gt`Retry transcription`
      : gt`Start voice input`
    : recording
      ? gt`Stop voice input`
      : (resolveSpeechPresentation(
          download ? { ...props.state, phase: "preparing" } : props.state,
          download,
          m,
        ).status ?? "");
  const showsShortcut = (idle || recording) && props.shortcutLabel;
  const onClick = () => {
    if (recording) props.onStop();
    else if (idle && !props.disabled) props.onStart();
  };

  return (
    <SharedTooltipTrigger
      render={
        inFilledPill ? (
          <button
            type="button"
            aria-label={label}
            aria-busy={!idle && !recording ? true : undefined}
            aria-disabled={!idle && !recording ? true : undefined}
            disabled={idle && props.disabled}
            onPointerDown={keepFocus}
            onClick={onClick}
            className={FILLED_PILL_SLOT_CLASS_NAME}
          />
        ) : (
          <Button
            type="button"
            size={props.joined ? "icon-sm-pill" : props.size === "compact" ? "icon-xs" : "icon-sm"}
            variant="ghost"
            aria-label={label}
            aria-busy={!idle && !recording ? true : undefined}
            aria-disabled={!idle && !recording ? true : undefined}
            disabled={idle && props.disabled}
            onPointerDown={keepFocus}
            onClick={onClick}
            className="shrink-0"
          />
        )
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
      {idle ? (
        <MicIcon />
      ) : recording ? (
        <StopGlyph tone={inFilledPill ? "current" : "destructive"} />
      ) : (
        <Spinner aria-hidden size="sm" />
      )}
    </SharedTooltipTrigger>
  );
}

/** Every dictation state for one editor: the mic, its error, and Skip while a transcript is cleaned up. */
export function ComposerSpeechControls(
  props: SpeechControlsProps & { onCancel(): void; onSkipPostProcessing(): void },
) {
  const gt = useGT();
  const inFilledPill = use(ComposerFilledPillContext);
  if (props.floatingStatus) return <ComposerSpeechButton {...props} />;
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
      {props.state.phase !== "post-processing" ? null : inFilledPill ? (
        <button
          type="button"
          onPointerDown={keepFocus}
          onClick={props.onSkipPostProcessing}
          className="flex h-9 shrink-0 cursor-pointer items-center rounded-full px-3 text-sm font-medium text-current outline-none transition-colors duration-150 hover:bg-white/16 focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-inset forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid forced-colors:focus-visible:-outline-offset-2 sm:h-8"
        >
          {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
        </button>
      ) : (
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
  /** Inside the capsule shared with the send button, which already draws the outline. */
  joined?: boolean;
  onCancel(): void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { status } = resolveSpeechPresentation(
    { phase: "preparing", error: null, errorAction: null },
    props.progress,
    m,
  );
  const content = (
    <>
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
    </>
  );
  return props.joined ? (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">{content}</div>
  ) : (
    <VoiceInputPill>{content}</VoiceInputPill>
  );
}

/**
 * While a draft records, a full row of level bars stands in for its text. It subscribes to the
 * level itself, so the editor around it does not re-render many times a second.
 */
export function ComposerDictationLevel(props: {
  ownerKey: string;
  live: boolean;
  /** `row` fills an empty draft; `pill` is the short meter that floats above a draft with text. */
  size?: "row" | "pill";
}) {
  const session = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { levels } = useVoiceInputSessionActivity(session, props.ownerKey);
  // After Stop the bars hold their last shape, dimmed, until the transcript takes their place.
  return (
    <VoiceLevelLine
      revision={levels}
      history={session?.getLevelHistory() ?? SILENT_LEVEL_HISTORY}
      fadeEdges
      className={cn(
        "text-foreground",
        props.size === "pill" ? "h-5 w-40 shrink-0" : "h-8 w-full",
        !props.live && "opacity-50",
      )}
    />
  );
}

/**
 * The level meter for a draft that already had text when dictation began. It floats above the
 * composer, so the text stays readable while its transcript is on the way.
 */
export function ComposerDictationLevelPill(props: { ownerKey: string; live: boolean }) {
  return (
    // The capsule is translucent; this backs it so the conversation under it does not show through.
    <div className="rounded-full bg-popover shadow-lg">
      <VoiceInputPill>
        <span className="flex items-center px-3">
          <ComposerDictationLevel size="pill" ownerKey={props.ownerKey} live={props.live} />
        </span>
      </VoiceInputPill>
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
  return content ? <div className="rounded-full bg-popover shadow-lg">{content}</div> : null;
}
