import type { PointerEvent } from "react";
import type { VoiceCallSnapshot, VoiceCallStatus } from "@t3tools/client-runtime/voice-call";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { VoiceWaveform } from "./VoiceInputPill";

const keepFocus = (event: PointerEvent) => event.preventDefault();

type VoiceCallBarProps = {
  readonly snapshot: VoiceCallSnapshot;
  readonly onSendNow: () => void;
  readonly onBargeIn: () => void;
  readonly onToggleMute: () => void;
  readonly onHangUp: () => void;
  readonly onDismissError: () => void;
};

function statusDotClass(status: VoiceCallStatus): string {
  switch (status) {
    case "listening":
      return "bg-emerald-500";
    case "speaking":
      return "bg-sky-400";
    case "connecting":
    case "finalizing":
    case "thinking":
      return "bg-amber-500";
    case "error":
      return "bg-destructive";
    case "muted":
    case "idle":
      return "bg-muted-foreground";
  }
}

/**
 * Attached above the composer while a voice call is active (or showing a call startup error).
 * Displays call state, live audio level, partial transcript preview, and call controls.
 */
export function VoiceCallBar({
  snapshot,
  onSendNow,
  onBargeIn,
  onToggleMute,
  onHangUp,
  onDismissError,
}: VoiceCallBarProps) {
  const gt = useGT();
  if (!snapshot.active && !snapshot.error) return null;

  const statusLabel = (() => {
    switch (snapshot.status) {
      case "connecting":
        return gt`Connecting call…`;
      case "listening":
        return gt`Listening…`;
      case "finalizing":
        return gt`Transcribing…`;
      case "thinking":
        return gt`Thinking…`;
      case "speaking":
        return gt`Speaking…`;
      case "muted":
        return gt`Call muted`;
      case "error":
        return gt`Voice call error`;
      case "idle":
        return gt`Call`;
    }
  })();

  const bannerVariant = snapshot.status === "error" || snapshot.error ? "error" : "default";

  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root
        role="status"
        variant={bannerVariant}
        aria-label={gt`Voice call`}
        data-voice-call-bar="true"
      >
        <ComposerBanner.Row>
          <ComposerBanner.Content className="min-w-0 gap-2">
            <span
              aria-hidden="true"
              className={cn("size-2 shrink-0 rounded-full", statusDotClass(snapshot.status))}
            />
            <span className="shrink-0 font-medium text-foreground">{statusLabel}</span>
            {snapshot.status === "listening" ? (
              <div className="flex w-12 shrink-0 items-center">
                <VoiceWaveform level={snapshot.level} />
              </div>
            ) : null}
            {snapshot.error ? (
              <span className="min-w-0 truncate text-xs text-destructive">{snapshot.error}</span>
            ) : snapshot.transcriptPreview ? (
              <span className="min-w-0 truncate text-xs italic text-muted-foreground">
                {snapshot.transcriptPreview}
              </span>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap gap-1.5">
            {snapshot.active &&
            snapshot.status === "listening" &&
            snapshot.transcriptPreview.trim().length > 0 ? (
              <Button
                type="button"
                size="xs-pill"
                variant="secondary"
                onPointerDown={keepFocus}
                onClick={onSendNow}
              >
                {gt`Send`}
              </Button>
            ) : null}
            {snapshot.active &&
            (snapshot.status === "speaking" || snapshot.status === "thinking") ? (
              <Button
                type="button"
                size="xs-pill"
                variant="secondary"
                onPointerDown={keepFocus}
                onClick={onBargeIn}
              >
                {snapshot.status === "speaking" ? gt`Stop / Talk` : gt`Interrupt`}
              </Button>
            ) : null}
            {snapshot.active ? (
              <>
                <Button
                  type="button"
                  size="xs-pill"
                  variant="ghost"
                  onPointerDown={keepFocus}
                  onClick={onToggleMute}
                >
                  {snapshot.muted ? gt`Unmute` : gt`Mute`}
                </Button>
                <Button
                  type="button"
                  size="xs-pill"
                  variant="destructive-outline"
                  onPointerDown={keepFocus}
                  onClick={onHangUp}
                >
                  {gt`Hang up`}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="xs-pill"
                variant="ghost"
                onPointerDown={keepFocus}
                onClick={onDismissError}
              >
                {gt`Dismiss`}
              </Button>
            )}
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
