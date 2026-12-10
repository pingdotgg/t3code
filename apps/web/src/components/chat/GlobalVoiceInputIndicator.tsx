import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, type ReactNode } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import {
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  useVoiceOwnerPresented,
} from "../../speech/voiceInputSession";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { resolveSpeechPresentation } from "./ComposerSpeechButton";
import { VoiceInputErrorPill } from "./VoiceInputErrorPill";

const SCOPE_COLUMNS = 34;
const SCOPE_ROWS = 7;
const SCOPE_PITCH = 4;
const SCOPE_DOT_RADIUS = 1.1;
const SCOPE_WIDTH = SCOPE_COLUMNS * SCOPE_PITCH;
const SCOPE_HEIGHT = SCOPE_ROWS * SCOPE_PITCH;

/**
 * A dot matrix that scrolls the microphone level from right to left. It draws only when a
 * level arrives, so it costs nothing while silent or hidden.
 */
function VoiceDotScope(props: { level: number; live: boolean }) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const historyRef = useRef(Array<number>(SCOPE_COLUMNS).fill(0));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws each microphone level on the canvas as it arrives
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const history = historyRef.current;
    history.copyWithin(0, 1);
    // The curve spreads the loud end, where speech levels bunch up.
    history[SCOPE_COLUMNS - 1] = props.live ? Math.min(1, props.level) ** 1.8 : 0;
    const scale = window.devicePixelRatio || 1;
    if (canvas.width !== SCOPE_WIDTH * scale) {
      canvas.width = SCOPE_WIDTH * scale;
      canvas.height = SCOPE_HEIGHT * scale;
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, SCOPE_WIDTH, SCOPE_HEIGHT);
    const middle = (SCOPE_ROWS - 1) / 2;
    for (let column = 0; column < SCOPE_COLUMNS; column++) {
      // Reduced motion holds every column at the current level instead of scrolling.
      const amplitude = prefersReducedMotion
        ? (history[SCOPE_COLUMNS - 1] ?? 0)
        : (history[column] ?? 0);
      const reach = amplitude * (middle + 1);
      for (let row = 0; row < SCOPE_ROWS; row++) {
        const distance = Math.abs(row - middle);
        const lit = props.live && (distance === 0 || distance < reach);
        context.fillStyle = `rgba(255,255,255,${lit ? 0.95 - distance * 0.12 : 0.14})`;
        context.beginPath();
        context.arc(
          column * SCOPE_PITCH + SCOPE_PITCH / 2,
          row * SCOPE_PITCH + SCOPE_PITCH / 2,
          SCOPE_DOT_RADIUS,
          0,
          Math.PI * 2,
        );
        context.fill();
      }
    }
  }, [prefersReducedMotion, props.level, props.live]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      style={{ width: SCOPE_WIDTH, height: SCOPE_HEIGHT }}
      className="block"
    />
  );
}

const overlayButtonClassName =
  "flex h-8 shrink-0 items-center justify-center rounded-full text-white outline-none enabled:cursor-pointer enabled:hover:bg-white/12 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60 [&_svg]:pointer-events-none";

function Overlay(props: { children: ReactNode; dark?: boolean }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4">
      <div
        className={
          props.dark
            ? "pointer-events-auto flex max-w-full items-center gap-0.5 rounded-full bg-black p-1 text-white shadow-lg ring-1 ring-white/14 [-webkit-app-region:no-drag]"
            : "pointer-events-auto flex max-w-full items-center gap-1 rounded-full bg-popover p-0.5 shadow-lg/5 [-webkit-app-region:no-drag]"
        }
      >
        {props.children}
      </div>
    </div>
  );
}

/**
 * Keeps the chosen destination's dictation alive across navigation and, while the draft it
 * records into is off screen, shows it so it can be stopped or returned to.
 */
export function GlobalVoiceInputIndicator({ hidden = false }: { hidden?: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const session = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const { state, target } = useVoiceInputSessionSnapshot(session);
  const presented = useVoiceOwnerPresented(target?.ownerKey ?? null);
  const { level } = useVoiceInputSessionActivity(
    hidden || presented ? null : session,
    target?.ownerKey ?? null,
  );
  if (hidden || !session || !target || state.phase === "idle" || presented) return null;
  const threadLabel = target.label ?? gt`Untitled thread`;

  if (state.phase === "error") {
    return (
      <Overlay>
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
        <VoiceInputErrorPill
          error={state.error}
          errorAction={state.errorAction}
          errorCode={state.errorCode}
          onRetry={() => void session.start(target)}
          onDismiss={() => session.cancel()}
        />
      </Overlay>
    );
  }

  const recording = state.phase === "recording";
  const status = resolveSpeechPresentation(state, null, m).status ?? "";
  return (
    <Overlay dark>
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            disabled={!target.open}
            onClick={() => target.open?.()}
            className={`${overlayButtonClassName} px-2.5`}
          />
        }
        label={threadLabel}
      >
        <span className="sr-only">{threadLabel}</span>
        <VoiceDotScope level={level} live={recording} />
      </SharedTooltipTrigger>
      {recording ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt`Stop voice input`}
              onClick={() => void session.stop()}
              className={`${overlayButtonClassName} w-8`}
            />
          }
          label={gt`Stop voice input`}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="currentColor"
            aria-hidden="true"
            className="text-destructive"
          >
            <rect x="2" y="2" width="8" height="8" rx="1.5" />
          </svg>
        </SharedTooltipTrigger>
      ) : (
        <span
          role="status"
          aria-label={status}
          className="flex h-8 w-8 items-center justify-center"
        >
          <Spinner aria-hidden size="sm" />
        </span>
      )}
      {state.phase === "post-processing" ? (
        <button
          type="button"
          onClick={() => session.skipPostProcessing()}
          className={`${overlayButtonClassName} px-2.5 text-sm`}
        >
          {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
        </button>
      ) : null}
    </Overlay>
  );
}
