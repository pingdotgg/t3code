import { VoiceLevelLine } from "./VoiceLevelLine";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import {
  SILENT_LEVEL_HISTORY,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
} from "~/speech/voiceInputSession";
import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { useNavigate } from "@tanstack/react-router";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { msg, useGT, useMessages } from "gt-react";
import { CircleAlertIcon, XIcon, MicIcon } from "lucide-react";
import {
  useEffectEvent,
  useEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";

import {
  COMPOSER_PILL_SLOT_BUTTON_ACTIVE_CLASS_NAME,
  COMPOSER_PILL_SLOT_BUTTON_CLASS_NAME,
  COMPOSER_PILL_SLOT_BUTTON_UNAVAILABLE_CLASS_NAME,
} from "./ComposerPrimaryActions";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { m, type MessageResolver } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { cn } from "~/lib/utils";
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

// Each bar reads the level a sample apart, so the three never move in lockstep, and the
// middle bar reaches highest so loud speech reads as a wave rather than a flat block.
const SPEECH_BAR_SAMPLE_OFFSETS = [1, 0, 2] as const;
const SPEECH_BAR_GAINS = [0.7, 1, 0.85] as const;
const SPEECH_BAR_RESTING_SCALE = 0.25;
const SPEECH_BAR_STATIC_SCALE = 0.6;

/** The mic glyph while recording: three bars whose heights follow the microphone level. */
function ComposerSpeechBars(props: { level: number; inPill: boolean }) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);
  const historyRef = useRef([0, 0, 0]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes microphone levels to the bar transforms; mounted only while recording
  useEffect(() => {
    const history = historyRef.current;
    history.copyWithin(0, 1);
    history[2] = props.level;
    barsRef.current.forEach((bar, index) => {
      if (!bar) return;
      const value = Math.min(1, history[2 - SPEECH_BAR_SAMPLE_OFFSETS[index]!] ?? 0);
      // The curve spreads the loud end, where speech levels bunch up.
      const scale = prefersReducedMotion
        ? SPEECH_BAR_STATIC_SCALE
        : SPEECH_BAR_RESTING_SCALE +
          (1 - SPEECH_BAR_RESTING_SCALE) * value ** 1.5 * SPEECH_BAR_GAINS[index]!;
      bar.style.transform = `scaleY(${scale})`;
    });
  }, [prefersReducedMotion, props.level]);

  return (
    <span
      aria-hidden
      className={cn(
        "flex items-center justify-center gap-0.5 text-foreground",
        props.inPill ? "size-3.5" : "size-4",
      )}
    >
      {SPEECH_BAR_SAMPLE_OFFSETS.map((offset, index) => (
        <span
          key={offset}
          ref={(bar) => {
            barsRef.current[index] = bar;
          }}
          className="h-full w-0.5 origin-center rounded-full bg-current transition-transform duration-100 ease-out motion-reduce:transition-none"
          style={{
            transform: `scaleY(${prefersReducedMotion ? SPEECH_BAR_STATIC_SCALE : SPEECH_BAR_RESTING_SCALE})`,
          }}
        />
      ))}
    </span>
  );
}

/**
 * The one dictation control. Its own glyph and tone show the phase: mic, spinner, level bars,
 * or an alert. Clicking it starts, finishes, skips cleanup or retries; Esc and its context menu
 * cancel or dismiss. In the send pill it is one 32px slot; elsewhere a quiet icon button.
 */
export function ComposerSpeechButton(props: {
  inPill?: boolean;
  state: VoiceInputState;
  shortcutLabel?: string | null;
  disabled?: boolean;
  /** Compact matches the `xs` buttons beside text-field editors. */
  size?: "default" | "compact";
  /** Set when voice input cannot start here yet: the mic shows dimmed and the tooltip says why. */
  unavailableReason?: string | null | undefined;
  dictation: ({ level: number } | { ownerKey: string }) & {
    onStop(): void;
    onCancel(): void;
    onSkipPostProcessing(): void;
  };
  onStart(): void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const inPill = props.inPill ?? false;
  const { state, dictation } = props;
  const { phase } = state;

  const unavailable = phase === "idle" ? (props.unavailableReason ?? null) : null;
  const heardNothing = useQuietNoSpeech(state, dictation.onCancel);
  const isError = phase === "error";
  const isRecording = phase === "recording";
  const isBusy = phase === "preparing" || phase === "transcribing";
  const isActive = phase !== "idle" && !isError;
  const openSettings = isError && state.errorAction === "settings";
  const errorMessage = heardNothing ? gt`No speech heard` : (state.error ?? gt`Voice input failed`);

  const label = isRecording
    ? gt`Finish voice input`
    : phase === "preparing"
      ? gt`Preparing voice input`
      : phase === "transcribing"
        ? gt`Transcribing`
        : phase === "post-processing"
          ? gt`Skip post-processing`
          : openSettings
            ? gt`Open voice settings`
            : isError
              ? state.errorCode === "transcription-failed"
                ? gt`Retry transcription`
                : gt`Record again`
              : gt`Start voice input`;
  const showsShortcut = (phase === "idle" || isRecording) && !unavailable;
  const cancelLabel = isError ? gt`Dismiss voice input error` : gt`Cancel voice input`;

  const glyph = isRecording ? (
    "ownerKey" in dictation ? (
      <LiveSpeechBars ownerKey={dictation.ownerKey} inPill={inPill} />
    ) : (
      <ComposerSpeechBars level={dictation.level} inPill={inPill} />
    )
  ) : isError ? (
    <CircleAlertIcon
      aria-hidden
      className={cn(
        heardNothing ? "text-muted-foreground" : "text-destructive-foreground",
        inPill ? "size-3.5" : "size-4",
      )}
    />
  ) : phase === "idle" ? (
    <MicIcon aria-hidden className={cn("text-composer-icon", inPill && "size-3.5")} />
  ) : (
    // The spinner draws in currentColor, so the wrapper gives it the mic glyph's colour.
    <span aria-hidden className="flex text-composer-icon">
      <Spinner size={inPill ? "sm" : "md"} />
    </span>
  );
  const accessibilityProps = unavailable
    ? ({ "aria-disabled": true, "aria-label": unavailable } as const)
    : isBusy
      ? ({ "aria-disabled": true, "aria-label": label } as const)
      : { "aria-label": label };
  const onClick = () => {
    if (isRecording) dictation.onStop();
    else if (phase === "post-processing") dictation.onSkipPostProcessing();
    else if (openSettings) {
      dictation.onCancel();
      void navigate({ to: "/settings/voice" });
    } else if ((phase === "idle" || isError) && !props.disabled && !unavailable) props.onStart();
  };
  // Right-click or long-press reaches cancel without a second button in the pill.
  const onContextMenu = async (event: MouseEvent) => {
    if (phase === "idle") return;
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const clicked = await api.contextMenu.show(
      [
        ...(isRecording
          ? ([{ id: "finish", label: gt`Finish voice input`, icon: "check" }] as const)
          : []),
        { id: "cancel", label: cancelLabel, icon: "x" },
      ] as const,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    if (clicked === "finish") dictation.onStop();
    else if (clicked === "cancel") dictation.onCancel();
  };
  const disabled = (phase === "idle" || isError) && props.disabled;
  // Focus on the mic itself keeps Esc meaningful wherever it sits, even without a window shortcut.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || phase === "idle") return;
    event.preventDefault();
    event.stopPropagation();
    dictation.onCancel();
  };

  return (
    <>
      <SharedTooltipTrigger
        render={
          inPill ? (
            <button
              type="button"
              {...accessibilityProps}
              aria-pressed={isActive}
              data-voice-phase={phase}
              disabled={disabled}
              onPointerDown={keepFocus}
              onClick={onClick}
              onContextMenu={(event) => void onContextMenu(event)}
              onKeyDown={onKeyDown}
              className={
                unavailable
                  ? COMPOSER_PILL_SLOT_BUTTON_UNAVAILABLE_CLASS_NAME
                  : isActive
                    ? COMPOSER_PILL_SLOT_BUTTON_ACTIVE_CLASS_NAME
                    : COMPOSER_PILL_SLOT_BUTTON_CLASS_NAME
              }
            />
          ) : (
            <Button
              type="button"
              size={props.size === "compact" ? "icon-xs" : "icon-sm"}
              variant={isActive ? "secondary" : "ghost"}
              {...accessibilityProps}
              aria-pressed={isActive}
              data-voice-phase={phase}
              disabled={disabled}
              onPointerDown={keepFocus}
              onClick={onClick}
              onContextMenu={(event) => void onContextMenu(event)}
              onKeyDown={onKeyDown}
              className="shrink-0"
            />
          )
        }
        label={
          <>
            {isError ? <div>{errorMessage}</div> : null}
            <div>
              {unavailable ?? label}
              {showsShortcut && props.shortcutLabel ? ` (${props.shortcutLabel})` : ""}
            </div>
            {phase !== "idle" ? (
              <div>{isError ? gt`Dismiss (${{ shortcut: "Esc" }})` : `${cancelLabel} (Esc)`}</div>
            ) : null}
          </>
        }
      >
        {glyph}
      </SharedTooltipTrigger>
      {/* The button's name says what a click does; this says what is happening. */}
      <span role="status" className="sr-only">
        {isError
          ? errorMessage
          : isBusy || phase === "post-processing"
            ? resolveSpeechPresentation(state, null, messages).status
            : ""}
      </span>
    </>
  );
}

/** A first-use model download, reported where the mic sits until dictation can start. */
export function ComposerSpeechDownload(props: {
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
        <span className="min-w-0 truncate text-meta text-muted-foreground">{status}</span>
      </div>
    </>
  );
  return (
    <div className="flex h-8 items-center gap-1.5 rounded-control surface-popover">{content}</div>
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
    <div className="flex h-8 items-center rounded-control surface-popover">
      <span className="flex items-center px-3">
        <ComposerDictationLevel size="pill" ownerKey={props.ownerKey} live={props.live} />
      </span>
    </div>
  );
}

/**
 * Silence is not a failure: its note is quiet and clears itself. True while `state` is that note,
 * which `onDismiss` ends after a moment.
 */
function useQuietNoSpeech(state: VoiceInputState, onDismiss: () => void): boolean {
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

export function ComposerVoicePreview({ ownerKey }: { ownerKey: string }) {
  const gt = useGT();
  const session = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { preview } = useVoiceInputSessionActivity(session, ownerKey);
  return preview ? (
    // column-reverse pins the scroll to the bottom; the single inner div keeps the text in normal order.
    <div
      aria-label={gt`Live transcription`}
      className="mx-3 mb-3 flex max-h-32 flex-col-reverse overflow-y-auto rounded-control surface-well px-3 py-2 text-body leading-relaxed break-words whitespace-pre-wrap sm:mx-4"
    >
      <div>
        <span>{preview.committed}</span>
        <span className="text-muted-foreground">{preview.tentative}</span>
      </div>
    </div>
  ) : null;
}

function LiveSpeechBars({ ownerKey, inPill }: { ownerKey: string; inPill: boolean }) {
  const session = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { level } = useVoiceInputSessionActivity(session, ownerKey);
  return <ComposerSpeechBars level={level} inPill={inPill} />;
}
