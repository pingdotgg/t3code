import { formatModelSlugName } from "@t3tools/shared/model";
import { T, useGT, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  FileDiffIcon,
  GitBranchIcon,
  MessageSquareIcon,
  SquareIcon,
  XCircleIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Spinner } from "../ui/spinner";
import type { CoordinatorWorkerCardModel } from "./coordinatorHub.logic";

export interface CoordinatorWorkerCardProps {
  readonly card: CoordinatorWorkerCardModel;
  readonly providerLabel: string | null;
  readonly selected: boolean;
  readonly stopping: boolean;
  readonly canOperate: boolean;
  readonly onInspectDiff: (card: CoordinatorWorkerCardModel) => void;
  readonly onInspectThread: (card: CoordinatorWorkerCardModel) => void;
  readonly onOpenMainView: (card: CoordinatorWorkerCardModel) => void;
  readonly onStop: (card: CoordinatorWorkerCardModel) => void;
}

export function CoordinatorWorkerCard(props: CoordinatorWorkerCardProps) {
  const { card, providerLabel, selected, stopping, canOperate } = props;
  const gt = useGT();
  const modelLabel = card.modelSlug ? formatModelSlugName(card.modelSlug) : null;
  const canInspect = card.threadRef !== null;

  return (
    <article
      data-testid="coordinator-worker-card"
      data-worker-column={card.column}
      className={cn(
        "group/worker-card flex flex-col gap-2 rounded-lg border bg-card/80 p-2.5 transition-colors",
        selected
          ? "border-primary/60 bg-accent/40"
          : card.column === "needs_attention"
            ? "border-warning/50 bg-warning/5 hover:border-warning/80"
            : card.column === "failed"
              ? "border-destructive/40 bg-destructive/5 hover:border-destructive/70"
              : "border-border/70 hover:border-border hover:bg-accent/30",
      )}
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
          {card.column === "needs_attention" ? (
            <AlertCircleIcon aria-hidden className="size-3.5 text-warning-foreground" />
          ) : card.column === "running" ? (
            <Spinner size="xs" />
          ) : card.column === "failed" ? (
            <XCircleIcon aria-hidden className="size-3.5 text-destructive" />
          ) : (
            <CheckCircle2Icon aria-hidden className="size-3.5 text-success-foreground" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!canInspect}
              onClick={() => props.onInspectThread(card)}
              className={cn(
                "min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground outline-none focus-visible:underline",
                canInspect ? "cursor-pointer hover:underline" : "cursor-default",
              )}
            >
              {card.title}
            </button>
            {card.updatedAt ? (
              <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                <RelativeTime timestamp={card.updatedAt} />
              </span>
            ) : null}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
            {card.attentionKind === "approval" ? (
              <Badge size="sm" variant="warning">
                <T>Needs approval</T>
              </Badge>
            ) : card.attentionKind === "user_input" ? (
              <Badge size="sm" variant="warning">
                <T>Needs input</T>
              </Badge>
            ) : null}
            {providerLabel || modelLabel ? (
              <Badge size="sm" variant="secondary">
                {providerLabel && modelLabel
                  ? `${providerLabel} · ${modelLabel}`
                  : (modelLabel ?? providerLabel)}
              </Badge>
            ) : null}
            {card.branch ? (
              <span className="inline-flex min-w-0 max-w-36 items-center gap-1 rounded-sm bg-muted/70 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                <GitBranchIcon aria-hidden className="size-2.5 shrink-0" />
                <MiddleTruncate value={card.branch} showTitle={false} />
              </span>
            ) : null}
            {card.pullRequestCount > 0 ? (
              <Badge size="sm" variant="outline">
                <PullRequestGlyph.pullRequest aria-hidden />
                <T>
                  PR <Var>{card.pullRequestCount}</Var>
                </T>
              </Badge>
            ) : null}
          </div>
        </div>
      </div>

      {card.summary ? (
        <p
          className={cn(
            "line-clamp-2 text-xs leading-relaxed",
            card.column === "failed" ? "text-destructive-foreground/90" : "text-muted-foreground",
          )}
        >
          {card.summary}
        </p>
      ) : null}

      {canInspect ? (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {card.hasDiffTarget ? (
            <Button
              size="micro"
              variant={selected ? "default" : "outline"}
              onClick={() => props.onInspectDiff(card)}
            >
              <FileDiffIcon aria-hidden />
              <T>Diff</T>
            </Button>
          ) : null}
          <Button size="micro" variant="ghost" onClick={() => props.onInspectThread(card)}>
            <MessageSquareIcon aria-hidden />
            <T>Inspect</T>
          </Button>
          <div className="ml-auto flex items-center gap-1">
            {card.active && canOperate ? (
              <Button
                size="icon-micro"
                variant="ghost-destructive"
                aria-label={gt`Stop worker ${{ title: card.title }}`}
                disabled={stopping}
                onClick={() => props.onStop(card)}
              >
                {stopping ? <Spinner size="xs" /> : <SquareIcon aria-hidden />}
              </Button>
            ) : null}
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Open ${{ title: card.title }} in main view`}
              onClick={() => props.onOpenMainView(card)}
            >
              <ArrowUpRightIcon aria-hidden />
            </Button>
          </div>
        </div>
      ) : null}
    </article>
  );
}
