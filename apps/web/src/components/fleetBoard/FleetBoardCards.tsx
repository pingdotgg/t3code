import { threadStatusRowText } from "@t3tools/shared/threadStatus";
import { T, useGT, useMessages, Var } from "gt-react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import {
  fleetPullRequestStatus,
  type FleetAttentionReason,
  type FleetCard,
  type FleetDeliveryStage,
  type FleetPullRequestStatus,
} from "./fleetBoard.logic";
import { ATTENTION_LABELS, STAGE_LABELS, STATE_LABELS, silentForLabel } from "./fleetBoardCopy";

const STAGES: ReadonlyArray<FleetDeliveryStage> = [1, 2, 3, 4, 5];

export const PULL_REQUEST_BADGE_VARIANTS: Record<
  FleetPullRequestStatus,
  "error" | "warning" | "success" | "info" | "outline"
> = {
  draft: "outline",
  merged: "success",
  closed: "outline",
  conflicting: "error",
  failing: "error",
  pending: "warning",
  changes_requested: "warning",
  ready: "success",
  open: "info",
};

// A run that stopped or went silent is red; something waiting on the user is amber.
export const ATTENTION_BADGE_VARIANTS: Record<FleetAttentionReason, "error" | "warning"> = {
  approval: "warning",
  question: "warning",
  sign_in: "warning",
  guest_request: "warning",
  hanging: "error",
  hanging_child: "error",
  failed: "error",
  pr_failing: "warning",
  pr_conflicting: "warning",
};

type FleetLiveState = keyof typeof STATE_LABELS;

const LIVE_DOT_CLASSES: Record<FleetLiveState, string> = {
  working: "bg-success",
  waiting: "bg-info",
  needs_you: "bg-warning",
  hanging: "bg-destructive",
  failed: "bg-destructive",
  stopped: "bg-muted-foreground/60",
  idle: "bg-muted-foreground/60",
};

function fleetLiveState(card: FleetCard): FleetLiveState {
  return card.digest.stalledReason === "thread_silent" ? "hanging" : card.digest.state;
}

export function FleetLiveDot({ card }: { readonly card: FleetCard }) {
  const resolve = useMessages();
  const state = fleetLiveState(card);
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground text-xs">
      <span aria-hidden className={cn("size-1.5 rounded-full", LIVE_DOT_CLASSES[state])} />
      {resolve(STATE_LABELS[state])}
    </span>
  );
}

/** Code, verify, land, merge, done: filled up to where the thread's delivery is. */
export function FleetStagePipe({ stage }: { readonly stage: FleetDeliveryStage }) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <div
      className="flex gap-0.5"
      role="img"
      aria-label={gt`Stage ${{ stage }} of 5: ${{ label: resolve(STAGE_LABELS[stage]) }}`}
    >
      {STAGES.map((step) => (
        <span
          key={step}
          className={cn(
            "h-1 flex-1 rounded-full",
            step < stage || stage === 5
              ? "bg-success/70"
              : step === stage
                ? "bg-primary"
                : "bg-border",
          )}
        />
      ))}
    </div>
  );
}

function liveLine(card: FleetCard): string {
  return threadStatusRowText(card.digest) || card.digest.goal || "";
}

function FleetCardButton({
  card,
  selected,
  onSelect,
  onOpen,
}: {
  readonly card: FleetCard;
  readonly selected: boolean;
  readonly onSelect: (card: FleetCard) => void;
  readonly onOpen: (card: FleetCard) => void;
}) {
  const resolve = useMessages();
  const line = liveLine(card);
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-fleet-card={card.key}
      onClick={() => onSelect(card)}
      onDoubleClick={() => onOpen(card)}
      className={cn(
        "flex w-full cursor-pointer flex-col gap-1.5 rounded-lg border bg-card p-2.5 text-left outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "border-primary" : "border-border hover:border-primary/40",
        card.digest.stalled && !selected && "border-destructive/40",
      )}
    >
      <span className="flex min-w-0 items-start justify-between gap-2">
        <span className="line-clamp-2 min-w-0 font-medium text-foreground text-xs leading-snug">
          {card.thread.title}
        </span>
        <FleetLiveDot card={card} />
      </span>
      {line.length === 0 ? null : (
        <span className="line-clamp-2 text-muted-foreground text-xs leading-snug wrap-anywhere">
          {line}
        </span>
      )}
      <FleetStagePipe stage={card.stage} />
      <span className="flex flex-wrap items-center gap-1">
        <Badge size="sm" variant="outline">
          {card.box.label}
        </Badge>
        {card.openPullRequests.length === 0 ? null : (
          <Badge size="sm" variant="info">
            {card.openPullRequests.length === 1 ? (
              card.openPullRequests[0]!.label
            ) : (
              <T>
                <Var>{card.openPullRequests.length}</Var> open PRs
              </T>
            )}
          </Badge>
        )}
        {card.attention.slice(0, 2).map((reason) => (
          <Badge key={reason} size="sm" variant={ATTENTION_BADGE_VARIANTS[reason]}>
            {resolve(ATTENTION_LABELS[reason])}
          </Badge>
        ))}
        {card.digest.stalledReason === "thread_silent" && card.digest.silentMs !== null ? (
          <Badge size="sm" variant="error">
            {silentForLabel(card.digest.silentMs, resolve)}
          </Badge>
        ) : null}
      </span>
    </button>
  );
}

export interface FleetColumnModel {
  readonly key: string;
  readonly label: string;
  readonly cards: ReadonlyArray<FleetCard>;
  /** Tints the Needs you column, so it reads apart from the flow. */
  readonly tone?: "warning";
}

export function FleetColumns({
  columns,
  cap,
  expanded,
  onToggleExpanded,
  selectedKey,
  onSelect,
  onOpen,
}: {
  readonly columns: ReadonlyArray<FleetColumnModel>;
  /** Cards each column shows before "+N more"; null shows every card. */
  readonly cap: number | null;
  readonly expanded: ReadonlySet<string>;
  readonly onToggleExpanded: (key: string) => void;
  readonly selectedKey: string | null;
  readonly onSelect: (card: FleetCard) => void;
  readonly onOpen: (card: FleetCard) => void;
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-1 items-start gap-2 sm:grid-cols-2",
        columns.length === 5 ? "xl:grid-cols-5" : "lg:grid-cols-4",
      )}
    >
      {columns.map((column) => {
        const open = cap === null || expanded.has(column.key);
        const shown = open ? column.cards : column.cards.slice(0, cap);
        const hidden = column.cards.length - shown.length;
        return (
          <section
            key={column.key}
            aria-label={column.label}
            data-fleet-column={column.key}
            className={cn(
              "flex min-w-0 flex-col gap-2 rounded-xl border p-2",
              column.tone === "warning"
                ? "border-warning/32 bg-warning/8"
                : "border-border bg-muted/40",
            )}
          >
            <header className="flex items-center justify-between gap-2 px-1 pt-0.5">
              <h3 className="font-semibold text-foreground text-xs">{column.label}</h3>
              <Badge size="sm" variant="outline">
                {column.cards.length}
              </Badge>
            </header>
            {shown.map((card) => (
              <FleetCardButton
                key={card.key}
                card={card}
                selected={card.key === selectedKey}
                onSelect={onSelect}
                onOpen={onOpen}
              />
            ))}
            {cap !== null && column.cards.length > cap ? (
              <Button size="xs" variant="ghost-muted" onClick={() => onToggleExpanded(column.key)}>
                {hidden > 0 ? (
                  <T>
                    + <Var>{hidden}</Var> more
                  </T>
                ) : (
                  <T>Show fewer</T>
                )}
              </Button>
            ) : null}
            {column.cards.length === 0 ? (
              <p className="px-1 pb-1 text-muted-foreground text-xs">
                <T>Nothing here</T>
              </p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

export function FleetTable({
  cards,
  selectedKey,
  onSelect,
  onOpen,
}: {
  readonly cards: ReadonlyArray<FleetCard>;
  readonly selectedKey: string | null;
  readonly onSelect: (card: FleetCard) => void;
  readonly onOpen: (card: FleetCard) => void;
}) {
  const resolve = useMessages();
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>
              <T>Thread</T>
            </TableHead>
            <TableHead>
              <T context="a connected machine that runs threads">Box</T>
            </TableHead>
            <TableHead>
              <T context="delivery stage column">Stage</T>
            </TableHead>
            <TableHead>
              <T>Open PRs</T>
            </TableHead>
            <TableHead>
              <T context="what the thread is doing now">Live status</T>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {cards.map((card) => (
            <TableRow
              key={card.key}
              data-fleet-row={card.key}
              data-state={card.key === selectedKey ? "selected" : undefined}
              onClick={() => onSelect(card)}
              onDoubleClick={() => onOpen(card)}
            >
              <TableCell className="max-w-72">
                <button
                  type="button"
                  aria-pressed={card.key === selectedKey}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelect(card);
                  }}
                  className="flex min-w-0 max-w-full cursor-pointer flex-col items-start gap-0.5 rounded-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="truncate font-medium text-foreground">{card.thread.title}</span>
                  <span className="truncate text-muted-foreground">
                    {[card.repository ?? card.projectName, card.thread.modelSelection.model]
                      .filter((part) => part !== null)
                      .join(" · ")}
                  </span>
                </button>
              </TableCell>
              <TableCell>
                <Badge size="sm" variant="outline">
                  {card.box.label}
                </Badge>
              </TableCell>
              <TableCell className="min-w-28">
                <div className="flex flex-col gap-1">
                  <span className="text-muted-foreground">{resolve(STAGE_LABELS[card.stage])}</span>
                  <FleetStagePipe stage={card.stage} />
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {card.openPullRequests.map((pullRequest) => (
                    <Badge
                      key={pullRequest.key}
                      size="sm"
                      variant={PULL_REQUEST_BADGE_VARIANTS[fleetPullRequestStatus(pullRequest)]}
                    >
                      {pullRequest.label}
                    </Badge>
                  ))}
                </div>
              </TableCell>
              <TableCell className="w-full">
                <div className="flex min-w-48 items-center gap-2">
                  <FleetLiveDot card={card} />
                  <span className="line-clamp-1 whitespace-normal text-muted-foreground wrap-anywhere">
                    {liveLine(card)}
                  </span>
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
