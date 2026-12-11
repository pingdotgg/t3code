import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatThreadStatus, threadStatusSummary } from "@t3tools/shared/threadStatus";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { fleetCardActions, fleetPullRequestStatus, type FleetCard } from "./fleetBoard.logic";
import {
  ATTENTION_LABELS,
  PULL_REQUEST_STATUS_LABELS,
  STAGE_LABELS,
  STATE_LABELS,
  attentionDetail,
  silentForLabel,
} from "./fleetBoardCopy";
import {
  ATTENTION_BADGE_VARIANTS,
  FleetLiveDot,
  FleetStagePipe,
  PULL_REQUEST_BADGE_VARIANTS,
} from "./FleetBoardCards";
import type { FleetBoardActions } from "./useFleetBoardActions";

function CardActionButtons({
  card,
  actions,
  openLabel,
}: {
  readonly card: FleetCard;
  readonly actions: FleetBoardActions;
  readonly openLabel: ReactNode;
}) {
  const allowed = fleetCardActions(card);
  return (
    <>
      <Button size="xs" onClick={() => actions.open(card.thread)}>
        {openLabel}
      </Button>
      {allowed.stop ? (
        <Button
          size="xs"
          variant="destructive-outline"
          onClick={() => void actions.stop(card.thread)}
        >
          <T context="verb, stops a running thread">Stop</T>
        </Button>
      ) : null}
      {allowed.settle ? (
        <Button size="xs" variant="outline" onClick={() => void actions.settle(card.thread)}>
          <T context="verb, marks a thread done">Settle</T>
        </Button>
      ) : null}
    </>
  );
}

export function FleetNeedsYouRail({
  cards,
  total,
  selectedKey,
  onSelect,
  actions,
}: {
  readonly cards: ReadonlyArray<FleetCard>;
  readonly total: number;
  readonly selectedKey: string | null;
  readonly onSelect: (card: FleetCard) => void;
  readonly actions: FleetBoardActions;
}) {
  const gt = useGT();
  const resolve = useMessages();
  if (cards.length === 0) return null;
  return (
    <section
      aria-label={gt`Needs you`}
      data-fleet-needs-you
      className="flex flex-col gap-2 rounded-xl border border-warning/32 bg-warning/8 p-2.5"
    >
      <header className="flex items-center justify-between gap-2 px-0.5">
        <h2 className="font-semibold text-warning-foreground text-xs uppercase tracking-wide">
          <T context="list of threads waiting on the user">Needs you</T>
        </h2>
        <span className="text-muted-foreground text-xs tabular-nums">
          <T>
            <Var>{cards.length}</Var> of <Var>{total}</Var> threads
          </T>
        </span>
      </header>
      <ul className="flex flex-col gap-1.5">
        {cards.map((card) => {
          const reason = card.attention[0]!;
          const stalledChild = card.children.find((child) => child.stalled);
          return (
            <li
              key={card.key}
              data-fleet-attention={card.key}
              className={cn(
                "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border bg-card px-2.5 py-2",
                card.key === selectedKey ? "border-primary" : "border-border",
              )}
            >
              <button
                type="button"
                onClick={() => onSelect(card)}
                onDoubleClick={() => actions.open(card.thread)}
                className="flex min-w-0 flex-1 basis-60 cursor-pointer flex-col items-start gap-0.5 rounded-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                  <span className="truncate font-semibold text-foreground text-xs">
                    {card.thread.title}
                  </span>
                  <Badge size="sm" variant="outline">
                    {card.box.label}
                  </Badge>
                  {card.attention.map((attention) => (
                    <Badge key={attention} size="sm" variant={ATTENTION_BADGE_VARIANTS[attention]}>
                      {resolve(ATTENTION_LABELS[attention])}
                    </Badge>
                  ))}
                </span>
                <span className="text-muted-foreground text-xs wrap-anywhere">
                  {attentionDetail(card, reason, resolve)}
                </span>
              </button>
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                {stalledChild === undefined ? null : (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => actions.open(stalledChild.thread)}
                    >
                      <T>Open subagent</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      onClick={() => void actions.stop(stalledChild.thread)}
                    >
                      <T>Stop subagent</T>
                    </Button>
                  </>
                )}
                <CardActionButtons
                  card={card}
                  actions={actions}
                  openLabel={<T context="verb, opens a thread">Open</T>}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function InspectorBox({
  label,
  meta,
  children,
  className,
}: {
  readonly label: ReactNode;
  readonly meta?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5 rounded-lg bg-muted/50 p-2.5", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="font-semibold text-muted-foreground text-xs uppercase tracking-wide">
          {label}
        </span>
        {meta}
      </div>
      {children}
    </div>
  );
}

export function FleetInspector({
  card,
  nowMs,
  actions,
}: {
  readonly card: FleetCard;
  readonly nowMs: number;
  readonly actions: FleetBoardActions;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { digest, thread } = card;
  const allowed = fleetCardActions(card);
  const brief = thread.source.brief;
  const statusText = digest.status ?? threadStatusSummary(digest);
  return (
    <section
      aria-label={gt`Selected thread`}
      data-fleet-inspector={card.key}
      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3"
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1.5">
          <h2 className="font-semibold text-foreground text-sm wrap-anywhere">{thread.title}</h2>
          <div className="flex flex-wrap items-center gap-1">
            <FleetLiveDot card={card} />
            <Badge size="sm" variant={card.box.connected ? "outline" : "warning"}>
              {card.box.connected ? (
                card.box.label
              ) : (
                <T>
                  <Var>{card.box.label}</Var> (offline)
                </T>
              )}
            </Badge>
            {(card.repository ?? card.projectName) ? (
              <Badge size="sm" variant="outline">
                {card.repository ?? card.projectName}
              </Badge>
            ) : null}
            <Badge size="sm" variant="secondary">
              {thread.modelSelection.model}
            </Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <CardActionButtons
            card={card}
            actions={actions}
            openLabel={<T context="verb, opens a thread's chat">Open chat</T>}
          />
          {allowed.archive ? (
            <Button size="xs" variant="outline" onClick={() => void actions.archive(thread)}>
              <T context="verb, archives a thread">Archive</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void actions.copy(formatThreadStatus(digest))}
          >
            <T>Copy status</T>
          </Button>
        </div>
      </header>

      {digest.stalled ? (
        <p
          className="rounded-lg border border-destructive/32 bg-destructive/8 px-2.5 py-1.5 text-destructive-foreground text-xs"
          data-fleet-hanging
        >
          {digest.stalledReason === "thread_silent" && digest.silentMs !== null ? (
            <T>
              Possibly hanging: working, but nothing has happened for{" "}
              <Var>{silentForLabel(digest.silentMs, resolve)}</Var>. Open the chat to see where it
              stopped, or stop it.
            </T>
          ) : (
            gt`${plural(
              { count: digest.children.stalled },
              {
                one: part`${{ count: digest.children.stalled }} subagent works but has gone silent. Open it below.`,
                other: part`${{ count: digest.children.stalled }} subagents work but have gone silent. Open them below.`,
              },
            )}`
          )}
        </p>
      ) : null}

      <div className="grid gap-2 md:grid-cols-3">
        <InspectorBox label={<T context="what the thread is for">Goal</T>}>
          <p className="text-foreground text-xs wrap-anywhere">
            {digest.goal ?? <T>The agent has not set a goal.</T>}
          </p>
          {digest.next === null ? null : (
            <p className="text-muted-foreground text-xs wrap-anywhere">
              <T>
                Next: <Var>{digest.next}</Var>
              </T>
            </p>
          )}
        </InspectorBox>
        <InspectorBox
          label={<T context="what the thread is doing now">Live status</T>}
          meta={
            brief == null ? null : (
              <span
                className={cn(
                  "text-xs",
                  digest.briefStale || digest.briefAged
                    ? "text-warning-foreground"
                    : "text-muted-foreground",
                )}
              >
                {formatRelativeTimeLabel(
                  brief.updatedAt,
                  toServerClock(thread.environmentId, nowMs),
                  resolve,
                )}
                {digest.briefStale ? (
                  <>
                    {" · "}
                    <T>out of date</T>
                  </>
                ) : digest.briefAged ? (
                  <>
                    {" · "}
                    <T>brief aged</T>
                  </>
                ) : null}
              </span>
            )
          }
        >
          <p className="line-clamp-6 whitespace-pre-wrap text-foreground text-xs wrap-anywhere">
            {statusText.length > 0 ? statusText : resolve(STATE_LABELS[digest.state])}
          </p>
        </InspectorBox>
        <InspectorBox
          label={<T context="delivery stage of the thread's work">Delivery</T>}
          meta={
            <span className="text-muted-foreground text-xs">
              <T>
                Stage <Var>{card.stage}</Var>/5: <Var>{resolve(STAGE_LABELS[card.stage])}</Var>
              </T>
            </span>
          }
        >
          <FleetStagePipe stage={card.stage} />
          {card.pullRequests.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              <T>No pull requests yet</T>
            </p>
          ) : (
            <div className="flex flex-wrap gap-1">
              {card.pullRequests.map((pullRequest) => {
                const status = fleetPullRequestStatus(pullRequest);
                return (
                  <Badge
                    key={pullRequest.key}
                    size="sm"
                    variant={PULL_REQUEST_BADGE_VARIANTS[status]}
                    render={<a href={pullRequest.url} target="_blank" rel="noreferrer noopener" />}
                  >
                    {pullRequest.label} {resolve(PULL_REQUEST_STATUS_LABELS[status])}
                  </Badge>
                );
              })}
            </div>
          )}
        </InspectorBox>
      </div>

      {card.children.length === 0 ? null : (
        <InspectorBox
          label={<T>Subagents</T>}
          meta={
            <span className="text-muted-foreground text-xs tabular-nums">
              <T>
                <Var>{digest.children.running}</Var> running, <Var>{digest.children.done}</Var>{" "}
                done, <Var>{digest.children.failed}</Var> failed,{" "}
                <Var>{digest.children.stalled}</Var> hanging
              </T>
            </span>
          }
        >
          <ul className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
            {card.children.map((child) => (
              <li
                key={scopedThreadKey(scopeThreadRef(child.thread.environmentId, child.thread.id))}
              >
                <button
                  type="button"
                  data-fleet-child={child.thread.id}
                  onClick={() => actions.open(child.thread)}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    child.stalled && "bg-destructive/8",
                  )}
                >
                  <span className="truncate text-foreground">{child.thread.title}</span>
                  {child.stalled && child.silentMs !== null ? (
                    <Badge size="sm" variant="error">
                      <T>
                        Hanging, silent <Var>{silentForLabel(child.silentMs, resolve)}</Var>
                      </T>
                    </Badge>
                  ) : (
                    <span className="shrink-0 text-muted-foreground">
                      {resolve(STATE_LABELS[child.state])}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </InspectorBox>
      )}
    </section>
  );
}
