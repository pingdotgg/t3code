import type {
  PluginAgentRole,
  PluginAgentRun,
  PluginAgentRunsSoFar,
  PluginInitiativeBoard,
} from "@t3tools/contracts";
import { useGT, useMessages, part as gtPart, plural } from "gt-react";
import { SignpostIcon } from "lucide-react";
import { useId, useState } from "react";

import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { UsageRow } from "~/components/chat/ThreadDetailsUsage";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import {
  agentModelName,
  engineDriverKind,
  groupByModel,
  type AgentModelCatalog,
  type AgentModelRef,
} from "../agentModels.logic";
import {
  PART_BUCKET_ORDER,
  partBucket,
  partBucketLabel,
  type PartBucket,
} from "../initiativeProgress.logic";
import { PART_STATUS_LOOK, type BoardLook } from "./boardLook";

const BUCKET_LOOK: Readonly<Record<PartBucket, BoardLook & { readonly segment: string }>> = {
  merged: { ...PART_STATUS_LOOK.merged, segment: "bg-success" },
  review: { ...PART_STATUS_LOOK["mr-open"], segment: "bg-info/40" },
  progress: { ...PART_STATUS_LOOK.running, segment: "bg-info" },
  waiting: {
    icon: SignpostIcon,
    className: "text-warning-foreground",
    segment: "bg-warning",
  },
  notStarted: { ...PART_STATUS_LOOK.planned, segment: "bg-muted-foreground/22" },
};

export function PartsBar({
  board,
  answered,
  paused,
}: {
  readonly board: PluginInitiativeBoard;
  readonly answered: ReadonlySet<string>;
  readonly paused: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [unconfirmed, setUnconfirmed] = useState<ReadonlySet<string>>(() => new Set());
  if (paused) {
    if (unconfirmed !== answered) setUnconfirmed(answered);
  } else if (unconfirmed.size > 0) {
    // The refreshed board can report an open decision while its answer request is still settling.
    const pending = new Set(
      board.needsYou
        .map(({ cardId }) => cardId)
        .filter((id) => unconfirmed.has(id) && answered.has(id)),
    );
    if (pending.size < unconfirmed.size) setUnconfirmed(pending);
  }
  const waiting = new Set(
    board.needsYou
      .filter(({ cardId }) => paused || unconfirmed.has(cardId) || !answered.has(cardId))
      .map(({ part }) => part),
  );
  const parts = board.waves.flatMap((wave) => wave.parts);
  if (parts.length === 0) return null;

  const partsByBucket: Record<PartBucket, string[]> = {
    merged: [],
    review: [],
    progress: [],
    waiting: [],
    notStarted: [],
  };
  for (const { id, status } of parts) partsByBucket[partBucket(status, waiting.has(id))].push(id);
  const buckets = PART_BUCKET_ORDER.filter((bucket) => partsByBucket[bucket].length > 0).map(
    (bucket) => ({
      bucket,
      parts: partsByBucket[bucket],
      label: partBucketLabel(bucket, partsByBucket[bucket].length, m),
      ...BUCKET_LOOK[bucket],
    }),
  );

  return (
    <div className="flex flex-col gap-1.5">
      <div
        role="img"
        aria-label={gt`${plural({ count: parts.length }, { one: gtPart`${{ count: parts.length }} part`, other: gtPart`${{ count: parts.length }} parts` })}: ${{ states: buckets.map(({ label }) => label).join(", ") }}`}
        className="flex gap-0.5"
      >
        {buckets.flatMap(({ parts, segment }) =>
          parts.map((id) => <span key={id} className={cn("h-1.5 flex-1 rounded-full", segment)} />),
        )}
      </div>
      <p aria-hidden className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {buckets.map(({ bucket, label, icon: Icon, className }) => (
          <span key={bucket} className="inline-flex items-center gap-1 tabular-nums">
            <Icon className={cn("size-3.5", className)} />
            {label}
          </span>
        ))}
      </p>
    </div>
  );
}

function ModelCount({
  model,
  agents,
  catalog,
  partTitles,
}: {
  readonly model: AgentModelRef;
  readonly agents: ReadonlyArray<PluginAgentRun>;
  readonly catalog: AgentModelCatalog;
  readonly partTitles: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const m = useMessages();
  const tooltipId = useId();
  const name = agentModelName(model, catalog, m);
  const driverKind = engineDriverKind(model.engine);
  const roleLabels = {
    executor: gt`Executor`,
    reviewer: gt`Reviewer`,
    fixer: gt`Fixer`,
    judge: gt`Judge`,
    other: gt`Agent`,
  };
  const details = agents.map(({ role, part }) => {
    if (role === "driver") return gt`Driving the initiative`;
    if (role === "supervisor") return gt`Supervising the initiative`;
    return part === null
      ? roleLabels[role]
      : gt`${{ role: roleLabels[role] }} on ${{ part: partTitles.get(part) || part }}`;
  });

  return (
    <Tooltip>
      <TooltipTrigger
        aria-describedby={tooltipId}
        render={
          <span
            tabIndex={0}
            className="inline-flex min-w-0 items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {driverKind === null ? null : (
          <ProviderInstanceIcon
            driverKind={driverKind}
            displayName={name}
            size="compact"
            showBadge={false}
          />
        )}
        <span className="wrap-anywhere text-foreground/80">{name}</span>
        {agents.length > 1 ? (
          <span className="tabular-nums">{gt`×${{ count: agents.length }}`}</span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup id={tooltipId} role="tooltip" side="bottom">
        <div className="flex flex-col gap-0.5">
          {details.map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- identical agent runs have no distinct identity in the snapshot
            <span key={index}>{line}</span>
          ))}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

export function RunningNow({
  running,
  waves,
  catalog,
}: {
  readonly running: ReadonlyArray<PluginAgentRun>;
  readonly waves: PluginInitiativeBoard["waves"];
  readonly catalog: AgentModelCatalog;
}) {
  const gt = useGT();
  if (running.length === 0) return <span>{gt`Nothing running now`}</span>;

  const partTitles = new Map(
    waves.flatMap(({ parts }) => parts.map(({ id, title }) => [id, title])),
  );
  return (
    <>
      <span>{gt`Running now`}</span>
      {groupByModel(running).map(({ ref, items }, index) => (
        <span
          key={JSON.stringify([ref.engine, ref.model])}
          className="inline-flex min-w-0 items-center gap-2"
        >
          {index > 0 ? <span aria-hidden>·</span> : null}
          <ModelCount model={ref} agents={items} catalog={catalog} partTitles={partTitles} />
        </span>
      ))}
    </>
  );
}

export function RunsSoFar({
  soFar,
  catalog,
}: {
  readonly soFar: PluginAgentRunsSoFar;
  readonly catalog: AgentModelCatalog;
}) {
  const gt = useGT();
  const m = useMessages();
  const title = gt`Agent runs so far`;
  const largest = soFar.byModel.reduce((max, { runs }) => Math.max(max, runs), 0);
  const tallies = soFar.byModel.toSorted(
    (left, right) => Number(left.model === null) - Number(right.model === null),
  );
  const roleLabels = {
    driver: gt`driver`,
    supervisor: gt`supervisor`,
    executor: gt`executor`,
    reviewer: gt`reviewer`,
    fixer: gt`fixer`,
    judge: gt`judge`,
    other: gt`other`,
  } satisfies Record<PluginAgentRole, string>;

  return (
    <Popover>
      <PopoverTrigger render={<Button size="xs" variant="ghost-muted" />}>
        {soFar.complete
          ? gt`${plural({ count: soFar.runs }, { one: gtPart`${{ count: soFar.runs }} run so far`, other: gtPart`${{ count: soFar.runs }} runs so far` })}`
          : gt`${plural({ count: soFar.runs }, { one: gtPart`${{ count: soFar.runs }} run seen`, other: gtPart`${{ count: soFar.runs }} runs seen` })}`}
      </PopoverTrigger>
      <PopoverPopup aria-label={title} align="start" width="sm" padding="compact">
        <div className="flex flex-col gap-2 text-xs">
          <div className="flex items-baseline justify-between gap-3">
            <span className="font-medium text-foreground">{title}</span>
            <span className="text-muted-foreground tabular-nums">{soFar.runs}</span>
          </div>
          <div className="-mx-2.5 grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3">
            {tallies.map((tally) => (
              <UsageRow
                key={JSON.stringify([tally.engine, tally.model])}
                label={
                  tally.model === null ? gt`Model not recorded` : agentModelName(tally, catalog, m)
                }
                fill={largest === 0 ? 0 : (tally.runs / largest) * 100}
                tone={null}
                value={String(tally.runs)}
                ariaValue={gt`${plural({ count: tally.runs }, { one: gtPart`${{ count: tally.runs }} run`, other: gtPart`${{ count: tally.runs }} runs` })}`}
                tooltip={tally.roles
                  .map(({ role, runs }) => gt`${{ role: roleLabels[role] }} ${{ count: runs }}`)
                  .join(" · ")}
              />
            ))}
          </div>
          <p className="text-muted-foreground">
            {gt`Counts every executor, reviewer, fixer and judge run, plus the driver and supervisor.`}
          </p>
          {soFar.complete ? null : (
            <p className="text-muted-foreground">
              {gt`Runs from removed worktrees aren't counted.`}
            </p>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
