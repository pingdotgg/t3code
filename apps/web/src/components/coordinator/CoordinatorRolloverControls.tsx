import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FlameIcon, RefreshCwIcon, SnowflakeIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import {
  coordinatorRolloverEnvironment,
  useCoordinatorRolloverStatus,
} from "~/state/coordinatorRollover";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 100) / 10}k`;
  return `${tokens}`;
}

export function CoordinatorRolloverControls(props: {
  readonly coordinatorRef: ScopedThreadRef;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const statusQuery = useCoordinatorRolloverStatus(props.coordinatorRef);
  const triggerCommand = useAtomCommand(coordinatorRolloverEnvironment.trigger, {
    reportFailure: false,
  });
  const [triggering, setTriggering] = useState(false);

  const status = statusQuery.data;
  if (status == null || !status.isCoordinator) return null;

  const isArmed = status.pendingManualRollover;
  const usedLabel =
    status.usedTokens === null
      ? null
      : status.maxTokens !== null
        ? `${status.tokenUsageEstimated ? "~" : ""}${formatCompactTokens(status.usedTokens)} / ${formatCompactTokens(status.maxTokens)}`
        : `${status.tokenUsageEstimated ? "~" : ""}${formatCompactTokens(status.usedTokens)}`;
  const cacheHitPercent =
    status.cacheHitRatio === null ? null : Math.round(status.cacheHitRatio * 100);

  const statusTooltipLines = [
    usedLabel !== null
      ? gt`Context: ${{ usage: usedLabel }}`
      : gt`Context size will appear after the first turn.`,
    status.cacheState === "warm"
      ? cacheHitPercent !== null
        ? gt`Prompt cache: warm (${{ pct: cacheHitPercent }}% hit)`
        : gt`Prompt cache: warm`
      : status.cacheState === "cold"
        ? cacheHitPercent !== null
          ? gt`Prompt cache: cold (last hit ${{ pct: cacheHitPercent }}%)`
          : gt`Prompt cache: cold`
        : gt`Prompt cache: unknown`,
    status.hasRollingSummary
      ? gt`Rolling handoff summary ready (through turn #${{ turn: status.lastSummarizedRunOrdinal }}).`
      : gt`Rolling handoff summary will update after the next reply.`,
    ...(isArmed
      ? [gt`Fresh session armed: the next message starts a clean session with the handoff seed.`]
      : status.rolloverReason === "cold_cache_threshold"
        ? [gt`Cache is cold above threshold: the next message will automatically roll over.`]
        : status.rolloverReason === "hard_limit"
          ? [gt`Near context limit: the next message will automatically roll over.`]
          : status.blockedByBackgroundWork
            ? [gt`Rollover paused while native background work or a prompt request is active.`]
            : []),
  ];

  const handleToggleRollover = async () => {
    if (!props.canOperate || triggering) return;
    setTriggering(true);
    const nextArmed = !isArmed;
    const result = await triggerCommand({
      environmentId: props.coordinatorRef.environmentId,
      input: {
        threadId: props.coordinatorRef.threadId,
        armed: nextArmed,
        refreshSummary: nextArmed,
      },
    });
    setTriggering(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update Coordinator session rollover`,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: nextArmed
        ? gt`Fresh Coordinator session armed for next message`
        : gt`Cancelled pending fresh session rollover`,
    });
  };

  return (
    <div className="flex shrink-0 items-center gap-1">
      {usedLabel !== null || status.cacheState !== "unknown" ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={() => statusQuery.refresh()}
              className={cn(
                "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-1.5 text-2xs font-medium tabular-nums transition-colors @min-[36rem]/hub-main:px-2",
                status.rolloverReason === "hard_limit"
                  ? "border-destructive/35 bg-destructive/10 text-destructive-foreground"
                  : status.cacheState === "cold"
                    ? "border-warning/35 bg-warning/10 text-warning-foreground"
                    : "border-border/60 bg-card/70 text-muted-foreground hover:text-foreground",
              )}
            >
              {status.cacheState === "warm" ? (
                <FlameIcon aria-hidden className="size-3 shrink-0 text-success-foreground" />
              ) : status.cacheState === "cold" ? (
                <SnowflakeIcon aria-hidden className="size-3 shrink-0 text-warning-foreground" />
              ) : null}
              {usedLabel !== null ? <span>{usedLabel}</span> : null}
              {status.cacheState === "warm" ? (
                <span className="hidden @min-[48rem]/hub-main:inline">
                  <T>Warm</T>
                </span>
              ) : status.cacheState === "cold" ? (
                <span className="hidden @min-[48rem]/hub-main:inline">
                  <T>Cold</T>
                </span>
              ) : null}
            </button>
          }
          label={statusTooltipLines.join("\n")}
          side="bottom"
        />
      ) : null}

      <SharedTooltipTrigger
        render={
          <Button
            size="xs-pill"
            variant={isArmed ? "warning-outline" : "ghost-muted"}
            aria-label={isArmed ? gt`Fresh next` : gt`Fresh session`}
            disabled={!props.canOperate || triggering}
            onClick={() => void handleToggleRollover()}
          >
            {triggering ? <Spinner size="xs" /> : <RefreshCwIcon aria-hidden className="size-3" />}
            <span className="hidden @min-[40rem]/hub-main:inline">
              {isArmed ? <T>Fresh next</T> : <T>Fresh session</T>}
            </span>
          </Button>
        }
        label={
          isArmed
            ? gt`Click to cancel: the next message is set to roll over into a fresh Coordinator session.`
            : gt`Refresh rolling summary now and switch to a fresh underlying session on your next message (keeps full history and running workers).`
        }
        side="bottom"
      />
    </div>
  );
}
