import { formatModelSlugName } from "@t3tools/shared/model";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  BellIcon,
  BotIcon,
  CornerLeftUpIcon,
  FileDiffIcon,
  GitBranchIcon,
  ServerIcon,
  SquareIcon,
  TriangleAlertIcon,
  WifiOffIcon,
} from "lucide-react";
import { useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "~/providerInstances";
import { textDirection } from "~/textDirection";
import { AgentElapsed } from "../chat/AgentElapsed";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import {
  formatWatchdogSilentMinutes,
  type CoordinatorWorkerCardModel,
} from "./coordinatorHub.logic";

function useWatchdogSilentMinutes(silentSince: string | null): number | null {
  const subscribe = (onChange: () => void) => {
    if (silentSince === null) return () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const sinceMs = Date.parse(silentSince);
      if (!Number.isFinite(sinceMs)) return;
      const elapsedMs = Math.max(0, Date.now() - sinceMs);
      const remainderMs = elapsedMs % 60_000;
      const delayMs = Math.max(1_000, 60_000 - remainderMs);
      timer = setTimeout(() => {
        onChange();
        schedule();
      }, delayMs);
    };
    schedule();
    return () => clearTimeout(timer);
  };
  const getSnapshot = () =>
    silentSince === null ? null : formatWatchdogSilentMinutes(silentSince, Date.now());
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export interface CoordinatorWorkerCardProps {
  readonly card: CoordinatorWorkerCardModel;
  readonly providerEntry: ProviderInstanceEntry | undefined;
  readonly selected: boolean;
  readonly stopping: boolean;
  readonly canOperate: boolean;
  readonly waking?: boolean;
  readonly canWakeCheck?: boolean;
  readonly remoteOriginLabel?: string | null;
  readonly onInspectDiff: (card: CoordinatorWorkerCardModel) => void;
  readonly onInspectThread: (card: CoordinatorWorkerCardModel) => void;
  readonly onOpenMainView: (card: CoordinatorWorkerCardModel) => void;
  readonly onStop: (card: CoordinatorWorkerCardModel) => void;
  readonly onWakeCheck?: (card: CoordinatorWorkerCardModel) => void;
}

export function CoordinatorWorkerCard(props: CoordinatorWorkerCardProps) {
  const { card, providerEntry, selected, stopping, canOperate, remoteOriginLabel } = props;
  const waking = props.waking === true;
  const canWakeCheck = props.canWakeCheck ?? canOperate;
  const gt = useGT();
  const silentMinutes = useWatchdogSilentMinutes(card.watchdogAlert?.silentSince ?? null);
  const modelLabel = card.modelSlug ? formatModelSlugName(card.modelSlug) : null;
  const canInspect = card.threadRef !== null;
  const remoteOffline = card.isRemote && card.remoteConnectionState === "offline";
  const hasWatchdogAlert = card.watchdogAlert !== null;
  const wakeCheckDisabled =
    remoteOffline || !canWakeCheck || waking || props.onWakeCheck === undefined;
  const wakeCheckTooltip = remoteOffline
    ? gt`Environment is offline`
    : !canWakeCheck
      ? gt`No permission to wake check`
      : gt`Send a non-destructive wake check without stopping background processes`;
  const liveElapsedAgent =
    card.active && !remoteOffline && card.startedAt !== null
      ? {
          status: "running" as const,
          startedAt: card.startedAt,
          completedAt: null,
        }
      : null;

  const statusDotClass = remoteOffline
    ? "bg-muted-foreground"
    : card.column === "needs_attention" || hasWatchdogAlert
      ? "bg-warning"
      : card.column === "running"
        ? "bg-info animate-status-pulse"
        : card.column === "failed"
          ? "bg-destructive"
          : "bg-success";

  return (
    <article
      data-testid="coordinator-worker-card"
      data-worker-column={card.column}
      data-watchdog-alert={hasWatchdogAlert ? "true" : undefined}
      className={cn(
        "group/worker-card relative flex flex-col gap-2 rounded-lg border bg-card/95 p-3 transition-[border-color,background-color]",
        selected
          ? "border-foreground/25 bg-card ring-1 ring-inset ring-foreground/10"
          : card.column === "needs_attention" || hasWatchdogAlert
            ? "border-warning/45 bg-warning/4 hover:border-warning/70 hover:bg-warning/7"
            : card.column === "failed"
              ? "border-destructive/35 bg-destructive/4 hover:border-destructive/60"
              : "border-border/65 hover:border-border hover:bg-card",
      )}
    >
      <div className="flex items-start gap-2.5">
        <span className="relative mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">
          {providerEntry ? (
            <ProviderInstanceIcon
              driverKind={providerEntry.driverKind}
              displayName={providerEntry.displayName}
              accentColor={providerEntry.accentColor}
              acpRegistryAgentId={providerEntry.acpRegistryAgentId}
              acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
              size="compact"
              iconClassName="size-4 shrink-0 text-muted-foreground"
              className="z-auto"
            />
          ) : (
            <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span
            aria-hidden
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2 rounded-full border-2 border-card",
              statusDotClass,
            )}
          />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!canInspect}
              onClick={() => props.onInspectThread(card)}
              className={cn(
                "min-w-0 flex-1 truncate text-left text-xs font-medium leading-snug text-foreground outline-none focus-visible:underline",
                canInspect
                  ? "cursor-pointer after:absolute after:inset-0 after:rounded-lg"
                  : "cursor-default",
              )}
              dir={textDirection(card.title)}
            >
              {card.title}
            </button>
            {liveElapsedAgent !== null ? (
              <span className="shrink-0 text-2xs font-medium tabular-nums text-info">
                <AgentElapsed agent={liveElapsedAgent} compact />
              </span>
            ) : card.updatedAt ? (
              <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                <RelativeTime timestamp={card.updatedAt} />
              </span>
            ) : null}
          </div>

          {card.isRemote && card.remoteEnvironmentLabel ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span
                data-testid="worker-remote-env-badge"
                className={cn(
                  "inline-flex max-w-full items-center gap-1 rounded-full px-1.5 py-0.5 text-3xs font-medium",
                  remoteOffline
                    ? "bg-muted text-muted-foreground ring-1 ring-inset ring-border/70"
                    : "bg-info/10 text-info-foreground ring-1 ring-inset ring-info/25",
                )}
              >
                {remoteOffline ? (
                  <WifiOffIcon aria-hidden className="size-2.5 shrink-0" />
                ) : (
                  <ServerIcon aria-hidden className="size-2.5 shrink-0" />
                )}
                <span className="truncate">{card.remoteEnvironmentLabel}</span>
                {remoteOffline ? (
                  <span className="shrink-0 opacity-85">
                    · <T>Offline</T>
                  </span>
                ) : null}
              </span>
            </div>
          ) : remoteOriginLabel ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span
                data-testid="worker-remote-origin-badge"
                className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted/80 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground ring-1 ring-inset ring-border/60"
              >
                <CornerLeftUpIcon aria-hidden className="size-2.5 shrink-0" />
                <span className="truncate">
                  <T>
                    Coordinator on <Var>{remoteOriginLabel}</Var>
                  </T>
                </span>
              </span>
            </div>
          ) : null}

          {card.attentionKind !== null ? (
            <div className="mt-1.5 flex items-center justify-between gap-2 rounded-md bg-warning/12 px-2 py-1 text-2xs font-medium text-warning-foreground">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <AlertCircleIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">
                  {card.attentionKind === "approval" ? <T>Needs approval</T> : <T>Needs input</T>}
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-0.5 text-3xs opacity-90">
                <T>Respond</T>
                <ArrowRightIcon aria-hidden className="size-2.5" />
              </span>
            </div>
          ) : null}

          {hasWatchdogAlert && silentMinutes !== null ? (
            <div
              data-testid="worker-watchdog-alert"
              className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 px-2 py-1 text-2xs font-medium text-warning-foreground"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <TriangleAlertIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">
                  <T>
                    Possibly stuck (silent for <Var>{silentMinutes}</Var>m)
                  </T>
                </span>
              </span>
              <div className="relative z-10 shrink-0">
                <SharedTooltipTrigger
                  render={
                    <Button
                      data-testid="worker-wake-check-button"
                      size="micro"
                      variant="outline"
                      disabled={wakeCheckDisabled}
                      aria-label={gt`Wake check ${{ title: card.title }}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        props.onWakeCheck?.(card);
                      }}
                    >
                      <BellIcon aria-hidden />
                      {waking ? <T>Waking…</T> : <T>Wake check</T>}
                    </Button>
                  }
                  label={wakeCheckTooltip}
                  side="top"
                />
              </div>
            </div>
          ) : null}

          {card.summary ? (
            <p
              className={cn(
                "mt-1.5 line-clamp-2 text-xs leading-relaxed",
                card.column === "failed"
                  ? "text-destructive-foreground/90"
                  : "text-muted-foreground",
              )}
            >
              {card.summary}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-2xs text-muted-foreground">
          {modelLabel || providerEntry?.displayName ? (
            <span className="min-w-12 truncate">{modelLabel ?? providerEntry?.displayName}</span>
          ) : null}
          {card.branch ? (
            <>
              {modelLabel || providerEntry?.displayName ? (
                <span aria-hidden className="text-muted-foreground/45">
                  ·
                </span>
              ) : null}
              <span className="inline-flex min-w-0 max-w-24 shrink items-center gap-1 font-mono text-3xs text-muted-foreground/90">
                <GitBranchIcon aria-hidden className="size-2.5 shrink-0 opacity-75" />
                <MiddleTruncate value={card.branch} showTitle={false} />
              </span>
            </>
          ) : null}
          {card.pullRequestCount > 0 ? (
            <>
              <span aria-hidden className="text-muted-foreground/45">
                ·
              </span>
              <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-foreground/80">
                <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
                <T>
                  PR <Var>{card.pullRequestCount}</Var>
                </T>
              </span>
            </>
          ) : null}
        </div>

        {canInspect ? (
          <div className="relative z-10 flex shrink-0 items-center gap-1">
            {card.hasDiffTarget ? (
              <Button
                size="micro"
                variant={selected ? "default" : "outline"}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onInspectDiff(card);
                }}
              >
                <FileDiffIcon aria-hidden />
                <T>Diff</T>
              </Button>
            ) : null}
            {card.active && canOperate ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-destructive"
                    aria-label={gt`Stop worker ${{ title: card.title }}`}
                    disabled={stopping}
                    onClick={(event) => {
                      event.stopPropagation();
                      props.onStop(card);
                    }}
                  >
                    {stopping ? (
                      <Spinner size="xs" />
                    ) : (
                      <SquareIcon aria-hidden className="fill-current" />
                    )}
                  </Button>
                }
                label={gt`Stop worker`}
                side="top"
              />
            ) : null}
            <span className="inline-flex opacity-65 transition-opacity group-hover/worker-card:opacity-100 focus-within:opacity-100">
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt`Open ${{ title: card.title }} in main view`}
                    onClick={(event) => {
                      event.stopPropagation();
                      props.onOpenMainView(card);
                    }}
                  >
                    <ArrowUpRightIcon aria-hidden />
                  </Button>
                }
                label={gt`Open in main view`}
                side="top"
              />
            </span>
          </div>
        ) : null}
      </div>
    </article>
  );
}
