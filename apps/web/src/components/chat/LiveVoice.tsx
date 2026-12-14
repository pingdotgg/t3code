import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { AudioLinesIcon, SquareIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { usePreparedConnection } from "../../state/session";
import { liveVoiceController, type LiveVoicePhase } from "../../voiceLive/liveVoice";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";

function useLiveVoice() {
  return useSyncExternalStore(liveVoiceController.subscribe, liveVoiceController.getSnapshot);
}

/** Starts or ends a live voice conversation about this thread. Labs only. */
export function LiveVoiceButton(props: { readonly thread: ScopedThreadRef | null }) {
  const gt = useGT();
  const enabled = useClientSettings((settings) => settings.localLiveVoiceEnabled);
  const prepared = usePreparedConnection(props.thread?.environmentId ?? null);
  const live = useLiveVoice();
  const threadId = props.thread?.threadId ?? null;
  if (!enabled || threadId === null || Option.isNone(prepared)) return null;
  const active = live?.threadId === threadId && live.phase !== "error";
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
              : liveVoiceController.start(prepared.value, threadId)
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

/** Above the composer during a live voice conversation: what it is doing and what it says. */
export function LiveVoiceBar() {
  const gt = useGT();
  const live = useLiveVoice();
  if (!live) return null;
  const status: Record<LiveVoicePhase, string> = {
    connecting: gt`Starting live voice…`,
    listening: gt`Listening`,
    hearing: gt`Hearing you`,
    thinking: gt`Thinking…`,
    speaking: gt({ context: "live voice status" })`Speaking`,
    working: gt`Working on it`,
    error: live.error ?? gt`Live voice stopped`,
  };
  const detail =
    live.phase === "working" && live.task !== null
      ? live.task
      : live.phase === "error"
        ? null
        : live.caption || null;
  const stop = gt`End live voice`;
  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root role="toolbar" aria-label={gt`Live voice`}>
        <ComposerBanner.Row>
          <ComposerBanner.Content className="min-w-0 flex-col items-start gap-0.5">
            <span
              role="status"
              className={live.phase === "error" ? "font-medium text-destructive" : "font-medium"}
            >
              {status[live.phase]}
            </span>
            {detail ? (
              <span className="line-clamp-2 min-w-0 text-muted-foreground">{detail}</span>
            ) : null}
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
