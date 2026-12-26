import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { AudioLinesIcon, SquareIcon } from "lucide-react";
import { type CSSProperties, useEffect, useSyncExternalStore } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatBytes } from "../../lib/formatBytes";
import { usePreparedConnection } from "../../state/session";
import {
  liveVoiceController,
  type LiveVoicePhase,
  type LiveVoiceSnapshot,
} from "../../voiceLive/liveVoice";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";

function useLiveVoice() {
  return useSyncExternalStore(liveVoiceController.subscribe, liveVoiceController.getSnapshot);
}

/** Starts or ends a live voice conversation, which follows the chat on screen. Labs only. */
export function LiveVoiceButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  const gt = useGT();
  const enabled = useClientSettings((settings) => settings.localLiveVoiceEnabled);
  const prepared = usePreparedConnection(props.environmentId);
  const live = useLiveVoice();
  const active = live !== null && live.phase !== "error";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- points the app-wide voice conversation at the chat on screen
  useEffect(() => {
    if (active) liveVoiceController.focus(props.environmentId, props.threadId);
  }, [active, props.environmentId, props.threadId]);
  if (!enabled || Option.isNone(prepared)) return null;
  const label = active ? gt`End live voice` : gt`Live voice`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          aria-pressed={active}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() =>
            active
              ? liveVoiceController.stop()
              : liveVoiceController.start(prepared.value, props.environmentId, props.threadId)
          }
          className="shrink-0"
        />
      }
      label={label}
    >
      <AudioLinesIcon className={active ? "text-primary" : undefined} />
    </SharedTooltipTrigger>
  );
}

// Levels skip React: the orb's size follows a CSS variable set straight on its node.
function followLevel(node: HTMLSpanElement | null) {
  if (!node) return;
  return liveVoiceController.subscribeLevel((level) =>
    node.style.setProperty("--live-voice-level", level.toFixed(3)),
  );
}

const ORB_SIZE = {
  "--live-voice-level": 0,
  transform: "scale(calc(0.85 + var(--live-voice-level) * 0.6))",
} as CSSProperties;
const ORB_GLOW = { opacity: "calc(0.25 + var(--live-voice-level) * 0.75)" };
const orbBody = (color: string) => ({
  backgroundImage: `radial-gradient(circle at 30% 25%, rgb(255 255 255 / 0.7), ${color} 60%)`,
});
const ORB_BODY = orbBody("var(--primary)");
const ORB_BODY_ERROR = orbBody("var(--destructive)");

const RING_RADIUS = 18;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/** Grows with your voice and with the reply, pulses while it thinks or works. */
function LiveVoiceOrb(props: { readonly live: LiveVoiceSnapshot }) {
  const { phase, download } = props.live;
  const progress = download && download.total > 0 ? download.downloaded / download.total : null;
  const busy = phase === "thinking" || phase === "working";
  return (
    <span aria-hidden className="relative grid size-10 shrink-0 place-items-center">
      {progress !== null ? (
        <svg viewBox="0 0 40 40" className="absolute inset-0 -rotate-90">
          <circle
            cx="20"
            cy="20"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="2.5"
            className="stroke-border"
          />
          <circle
            cx="20"
            cy="20"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={RING_LENGTH}
            strokeDashoffset={RING_LENGTH * (1 - progress)}
            className="stroke-primary transition-[stroke-dashoffset] duration-500 ease-out motion-reduce:transition-none"
          />
        </svg>
      ) : null}
      <span
        ref={followLevel}
        style={ORB_SIZE}
        className={cn(
          "relative size-6 rounded-full transition-transform duration-100 ease-out motion-reduce:transition-none",
          phase === "connecting" && "opacity-40",
          busy && "animate-pulse motion-reduce:animate-none",
        )}
      >
        <span
          style={ORB_GLOW}
          className={cn(
            "absolute -inset-1 rounded-full blur-md",
            phase === "error" ? "bg-destructive" : "bg-primary",
          )}
        />
        <span
          style={phase === "error" ? ORB_BODY_ERROR : ORB_BODY}
          className="absolute inset-0 rounded-full"
        />
      </span>
    </span>
  );
}

/** Above the composer during a live voice conversation: what it is doing and what it says. */
export function LiveVoiceBar() {
  const gt = useGT();
  const live = useLiveVoice();
  if (!live) return null;
  const status: Record<LiveVoicePhase, string> = {
    connecting: live.download
      ? gt`Downloading voice model ${{ percent: Math.floor((live.download.downloaded / Math.max(1, live.download.total)) * 100) }}%`
      : gt`Starting live voice…`,
    listening: gt`Listening`,
    hearing: gt`Hearing you`,
    thinking: gt`Thinking…`,
    speaking: gt({ context: "live voice status" })`Speaking`,
    working: gt`Working on it`,
    error: live.error ?? gt`Live voice stopped`,
  };
  const detail =
    live.phase === "connecting" && live.download
      ? gt`${{ downloaded: formatBytes(live.download.downloaded) }} of ${{ total: formatBytes(live.download.total) }}. Only the first start downloads it.`
      : live.phase === "working" && live.task !== null
        ? live.task
        : live.phase === "error"
          ? null
          : live.caption || null;
  const stop = gt`End live voice`;
  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root role="toolbar" aria-label={gt`Live voice`}>
        <ComposerBanner.Row>
          <ComposerBanner.Content className="min-w-0 gap-3">
            <LiveVoiceOrb live={live} />
            <span className="flex min-w-0 flex-col items-start gap-0.5">
              <span
                role="status"
                className={live.phase === "error" ? "font-medium text-destructive" : "font-medium"}
              >
                {status[live.phase]}
              </span>
              {detail ? (
                <span className="line-clamp-2 min-w-0 text-muted-foreground">{detail}</span>
              ) : null}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={stop}
                    onClick={liveVoiceController.stop}
                  >
                    <SquareIcon className="fill-current" />
                  </Button>
                }
              />
              <TooltipPopup>{stop}</TooltipPopup>
            </Tooltip>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
