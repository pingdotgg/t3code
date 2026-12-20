import { VOICE_MODE_PAUSE_REASONS, type VoiceModeState } from "@t3tools/client-runtime/voice-mode";
import { useGT, useMessages } from "gt-react";
import {
  AudioLinesIcon,
  MicIcon,
  MicOffIcon,
  SendHorizontalIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useId, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { type ComposerVoiceMode, useVoiceModeState } from "~/speech/voiceMode";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { VOICE_LEVEL_PILL_SURFACE } from "./VoiceInputPill";

const keepFocus = (event: { preventDefault(): void }) => event.preventDefault();

/** The opt-in control beside the mic: starts Voice Mode in this thread, or ends it. */
export function VoiceModeButton(props: {
  voiceMode: ComposerVoiceMode;
  /** Why Voice Mode cannot start here; the button explains it instead of starting. */
  unavailableReason: string | null;
  onStart(): void;
}) {
  const gt = useGT();
  const reasonId = useId();
  const active = useVoiceModeState(props.voiceMode, (state) => state.phase !== "off");
  const unavailable = !active && props.unavailableReason !== null;
  const label = active ? gt`Exit Voice Mode` : gt`Start Voice Mode`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant={unavailable ? "ghost-muted" : "ghost"}
          aria-label={label}
          aria-pressed={active}
          data-pressed={active ? "" : undefined}
          aria-disabled={unavailable ? true : undefined}
          aria-describedby={unavailable ? reasonId : undefined}
          data-voice-mode-toggle="true"
          onPointerDown={keepFocus}
          onClick={() => {
            if (active) props.voiceMode.controller.end();
            else if (!unavailable) props.onStart();
          }}
          className="shrink-0"
        />
      }
      label={
        <>
          <div>{label}</div>
          {unavailable ? <div id={reasonId}>{props.unavailableReason}</div> : null}
        </>
      }
    >
      <AudioLinesIcon />
    </SharedTooltipTrigger>
  );
}

function statusOf(state: Exclude<VoiceModeState, { phase: "off" }>, gt: ReturnType<typeof useGT>) {
  switch (state.phase) {
    case "starting":
      return gt`Starting the microphone…`;
    case "listening":
      return gt`Listening. Pause to send.`;
    case "finalizing":
      return gt`Transcribing…`;
    case "submitting":
      return gt`Sending…`;
    case "waiting":
      return gt`Waiting for the reply…`;
    case "speaking":
      return gt`Reading the reply aloud`;
    case "paused":
      return null;
  }
}

function PanelAction(props: { label: string; icon: ReactNode; onClick(): void }) {
  return (
    <Button
      type="button"
      size="xs-pill"
      variant="ghost"
      onPointerDown={keepFocus}
      onClick={props.onClick}
      className="shrink-0"
    >
      {props.icon}
      {props.label}
    </Button>
  );
}

/**
 * What Voice Mode is doing, above the composer while a session lasts, with the one action that
 * fits each moment and a way out. `meter` shows the microphone while it listens.
 */
export function VoiceModePanel(props: { voiceMode: ComposerVoiceMode; meter: ReactNode }) {
  const gt = useGT();
  const m = useMessages();
  const state = useVoiceModeState(props.voiceMode, (current) => current);
  if (state.phase === "off") return null;
  const { controller } = props.voiceMode;
  const status =
    state.phase === "paused" ? m(VOICE_MODE_PAUSE_REASONS[state.reason]) : statusOf(state, gt);
  const transcript =
    state.phase === "listening"
      ? state.transcript.trim() || null
      : state.phase === "paused" && state.transcript
        ? state.reason === "send-uncertain"
          ? gt`May not have been sent: ${{ transcript: state.transcript }}`
          : state.reason === "no-reply"
            ? gt`Sent: ${{ transcript: state.transcript }}`
            : gt`Not sent: ${{ transcript: state.transcript }}`
        : null;
  const capturing =
    state.phase === "starting" || state.phase === "listening" || state.phase === "finalizing";
  return (
    <div
      role="group"
      aria-label={gt`Voice Mode`}
      data-voice-mode-panel="true"
      className={cn(
        VOICE_LEVEL_PILL_SURFACE,
        "pointer-events-auto flex w-max max-w-[min(34rem,100%)] flex-col gap-0.5 rounded-2xl p-1 ps-2.5",
        "origin-bottom transition-[opacity,translate,scale] duration-260 ease-out starting:translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <AudioLinesIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span role="status" className="min-w-0 flex-1 text-sm">
          {status}
        </span>
        {state.phase === "listening" ? (
          <div className="flex w-16 shrink-0 items-center">{props.meter}</div>
        ) : null}
        <div className="flex shrink-0 items-center gap-0.5">
          {state.phase === "listening" ? (
            <PanelAction
              label={gt({ context: "verb, sends what was said so far" })`Send now`}
              icon={<SendHorizontalIcon aria-hidden />}
              onClick={() => controller.finish()}
            />
          ) : null}
          {capturing ? (
            <PanelAction
              label={gt({ context: "verb, stops the microphone" })`Mute`}
              icon={<MicOffIcon aria-hidden />}
              onClick={() => controller.mute()}
            />
          ) : null}
          {state.phase === "speaking" ? (
            <PanelAction
              label={gt`Stop reading`}
              icon={<SquareIcon aria-hidden />}
              onClick={() => controller.stopReading()}
            />
          ) : null}
          {state.phase === "paused" ? (
            <PanelAction
              label={
                state.reason === "muted"
                  ? gt({ context: "verb, turns the microphone back on" })`Unmute`
                  : gt({ context: "verb, listens again" })`Resume`
              }
              icon={<MicIcon aria-hidden />}
              onClick={() => void controller.resume()}
            />
          ) : null}
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs-pill"
                variant="ghost"
                aria-label={gt`Exit Voice Mode`}
                onPointerDown={keepFocus}
                onClick={() => controller.end()}
                className="shrink-0"
              />
            }
            label={gt`Exit Voice Mode`}
          >
            <XIcon />
          </SharedTooltipTrigger>
        </div>
      </div>
      {transcript ? (
        <p className="line-clamp-3 min-w-0 select-text pe-2 ps-6 pb-0.5 text-sm text-muted-foreground">
          {transcript}
        </p>
      ) : null}
    </div>
  );
}
