import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  compareBotSupervisionLanes,
  hasQueueDockContent,
  resolveBotSupervisionLaneHeadline,
  summarizeBotSupervisionLanes,
} from "@t3tools/client-runtime/bot-inbox";
import type { BotRouterInboxItem, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { useState } from "react";

import { botLaneDotClass } from "../../lib/bot";
import { cn } from "../../lib/utils";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { BotInboxActions } from "./useBotInboxActions";

function inboxPriority(item: BotRouterInboxItem): number {
  if (item.kind === "watchdog_circuit_open") return 0;
  if (item.kind === "watchdog_confirmation") return 1;
  return 2;
}

/**
 * One-line fallback queue attached to the top of the Bot composer when the right panel is
 * collapsed or narrow. Clicking opens the full Bot right panel (or expands inline when used
 * standalone without `onOpenPanel`).
 */
export function BotQueueDock({
  inbox,
  onOpenPanel,
  onFocusItem,
  onOpenLane,
}: {
  readonly inbox: BotInboxActions;
  readonly onOpenPanel?: () => void;
  readonly onFocusItem?: (itemId: string) => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const { needsYou, updates } = inbox.buckets;
  const lanes = inbox.lanes;
  const totalInboxCount = needsYou.length + updates.length;
  if (!hasQueueDockContent({ items: totalInboxCount, lanes: lanes.length })) return null;

  const sortedNeeds = [...needsYou].toSorted((a, b) => inboxPriority(a) - inboxPriority(b));
  const sortedLanes = [...lanes].toSorted(compareBotSupervisionLanes);
  const laneHeadline = resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes(sortedLanes));

  const hasCircuit = sortedNeeds.some((item) => item.kind === "watchdog_circuit_open");
  const bannerVariant = sortedNeeds.length > 0 ? (hasCircuit ? "error" : "warning") : "default";
  const dotClass =
    sortedNeeds.length > 0
      ? hasCircuit
        ? "text-destructive"
        : "text-warning"
      : laneHeadline?.state === "failed"
        ? "text-destructive"
        : laneHeadline?.state === "attention"
          ? "text-warning"
          : laneHeadline?.state === "running"
            ? "text-success"
            : "text-muted-foreground";

  const parts = [
    sortedNeeds.length > 0
      ? gt`${plural(
          { count: sortedNeeds.length },
          {
            one: part`${{ count: sortedNeeds.length }} needing a decision`,
            other: part`${{ count: sortedNeeds.length }} needing a decision`,
          },
        )}`
      : null,
    sortedNeeds.length === 0 && updates.length > 0
      ? gt`${plural(
          { count: updates.length },
          {
            one: part`${{ count: updates.length }} update`,
            other: part`${{ count: updates.length }} updates`,
          },
        )}`
      : null,
    laneHeadline === null
      ? null
      : laneHeadline.state === "running"
        ? gt`${plural(
            { count: laneHeadline.count },
            {
              one: part`${{ count: laneHeadline.count }} task running`,
              other: part`${{ count: laneHeadline.count }} tasks running`,
            },
          )}`
        : laneHeadline.state === "failed"
          ? gt`${plural(
              { count: laneHeadline.count },
              {
                one: part`${{ count: laneHeadline.count }} task failed`,
                other: part`${{ count: laneHeadline.count }} tasks failed`,
              },
            )}`
          : laneHeadline.state === "attention"
            ? gt`${plural(
                { count: laneHeadline.count },
                {
                  one: part`${{ count: laneHeadline.count }} task needs input`,
                  other: part`${{ count: laneHeadline.count }} tasks need input`,
                },
              )}`
            : gt`${plural(
                { count: laneHeadline.count },
                {
                  one: part`${{ count: laneHeadline.count }} supervised task`,
                  other: part`${{ count: laneHeadline.count }} supervised tasks`,
                },
              )}`,
  ].filter((value): value is string => value !== null);

  const summary =
    sortedNeeds[0]?.targetTitle ?? updates[0]?.targetTitle ?? sortedLanes[0]?.targetTitle ?? "";
  const directOpenMode = onOpenPanel !== undefined;
  const showSectionHeaders =
    [sortedNeeds.length > 0, updates.length > 0, sortedLanes.length > 0].filter(Boolean).length > 1;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root data-bot-queue-dock="true" variant={bannerVariant} density="comfortable">
        <ComposerBanner.Row
          render={<button type="button" />}
          aria-expanded={directOpenMode ? undefined : expanded}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            if (directOpenMode) {
              onOpenPanel();
              return;
            }
            setExpanded((value) => !value);
          }}
        >
          <ComposerBanner.Icon>
            <ComposerBanner.Dot className={dotClass} />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="shrink-0 font-semibold tabular-nums text-foreground">
              {parts.join(" · ")}
            </span>
            {summary !== "" ? (
              <>
                <ComposerBanner.Separator />
                <span data-privacy="title" className="min-w-0 truncate text-muted-foreground">
                  {summary}
                </span>
              </>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            {directOpenMode ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-foreground/80">
                {gt`Open panel`}
                <ArrowUpRightIcon className="size-3.5" aria-hidden />
              </span>
            ) : (
              <ComposerBanner.ToggleIcon expanded={expanded} />
            )}
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        {!directOpenMode && expanded ? (
          <ComposerBanner.Scroll className="mt-1 max-h-[min(16rem,36dvh)] border-t border-border/50 pt-1">
            <div className="flex flex-col gap-0.5 px-1 pb-0.5">
              {showSectionHeaders && sortedNeeds.length > 0 ? (
                <div className="px-1.5 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground">
                  {gt`Needs decision`}
                </div>
              ) : null}
              {sortedNeeds.map((item) => {
                const primary = inbox.resolvePrimaryAction(item);
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-foreground/5"
                  >
                    <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                      {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
                    </span>
                    <button
                      type="button"
                      data-privacy="title"
                      onClick={() => {
                        setExpanded(false);
                        onFocusItem?.(item.id);
                      }}
                      className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs text-foreground"
                    >
                      {item.targetTitle}
                    </button>
                    {primary !== null ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={primary.disabled}
                        onClick={primary.run}
                      >
                        {primary.busy ? <Spinner size="xs" /> : null}
                        {primary.label}
                      </Button>
                    ) : null}
                  </div>
                );
              })}
              {showSectionHeaders && updates.length > 0 ? (
                <div className="px-1.5 pt-1.5 pb-0.5 text-2xs font-medium text-muted-foreground">
                  {gt({ context: "bot inbox low-priority notifications bucket" })`Updates`}
                </div>
              ) : null}
              {updates.map((group) => (
                <div
                  key={group.key}
                  className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-foreground/5"
                >
                  <span
                    data-privacy="title"
                    className="min-w-0 flex-1 truncate text-xs text-foreground"
                  >
                    {group.targetTitle}
                  </span>
                  {group.items.length > 1 ? (
                    <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground">
                      ×{group.items.length}
                    </span>
                  ) : null}
                  {group.targetThreadId !== null ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setExpanded(false);
                        inbox.openThread(group.targetThreadId!);
                      }}
                    >
                      {gt`Open thread`}
                    </Button>
                  ) : null}
                </div>
              ))}
              {showSectionHeaders && sortedLanes.length > 0 ? (
                <div className="px-1.5 pt-1.5 pb-0.5 text-2xs font-medium text-muted-foreground">
                  {gt`Supervised tasks`}
                </div>
              ) : null}
              {sortedLanes.map((lane) => (
                <div
                  key={String(lane.targetThreadId)}
                  className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-foreground/5"
                >
                  <span
                    aria-hidden
                    className={cn("size-1.5 shrink-0 rounded-full", botLaneDotClass(lane))}
                  />
                  <span
                    data-privacy="title"
                    className="min-w-0 flex-1 truncate text-xs text-foreground"
                  >
                    {lane.targetTitle}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setExpanded(false);
                      onOpenLane(lane.laneThreadId);
                    }}
                  >
                    {gt({ context: "verb, open a supervision lane" })`View`}
                  </Button>
                </div>
              ))}
            </div>
          </ComposerBanner.Scroll>
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
