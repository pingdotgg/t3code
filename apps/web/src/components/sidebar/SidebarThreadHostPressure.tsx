import { useAtomValue } from "@effect/atom-react";
import {
  hostPressureMemoryDisplay,
  hostPressureMemorySummary,
  memoryStandingOutSince,
  memoryStopRunLabel,
} from "@t3tools/client-runtime/host-pressure-memory";
import { formatRelativeTimeSentence } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  hostPressureCulprit,
  hostPressureRanking,
  type HostPressureAgent,
} from "@t3tools/contracts/resourceTelemetry";
import { T, Var, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import type { SyntheticEvent, KeyboardEvent } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { formatBytes } from "../../lib/formatBytes";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { hostPressureAgentUsage } from "./SidebarHostPressureWarning";
import { useStopMemoryRun } from "./useStopMemoryRun";

/** Selects primitives and the server's own agent object, so only culprit rows re-render. */
function useThreadHostPressureNote(environmentId: EnvironmentId, threadId: ThreadId) {
  const gt = useGT();
  const m = useMessages();
  const agent = useAtomValue(environmentHostPressureAtom, (pressures) =>
    hostPressureCulprit(pressures.get(environmentId), threadId),
  );
  const rankedBy = useAtomValue(environmentHostPressureAtom, (pressures) => {
    const pressure = pressures.get(environmentId);
    return pressure === undefined ? "memory" : hostPressureRanking(pressure);
  });
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  if (agent === null || !connected) return null;
  const summary =
    rankedBy === "memory" || agent.memoryWarned === true
      ? hostPressureMemorySummary(agent, formatBytes)
      : null;
  if (summary !== null) return { agent, text: m(summary) };
  const usage = hostPressureAgentUsage(gt, agent, rankedBy);
  return {
    agent,
    text:
      rankedBy === "memory"
        ? gt`Using ${{ usage }} while this machine is low on memory. Stopping it helps the rest.`
        : gt`Using ${{ usage }} while this machine is overloaded. Stopping it helps the rest.`,
  };
}

/** The row opens a thread on click and starts a drag on press; neither is meant here. */
const keepFromRow = {
  onClick: (event: SyntheticEvent) => event.stopPropagation(),
  onDoubleClick: (event: SyntheticEvent) => event.stopPropagation(),
  onAuxClick: (event: SyntheticEvent) => event.stopPropagation(),
  onContextMenu: (event: SyntheticEvent) => event.stopPropagation(),
  onPointerDown: (event: SyntheticEvent) => event.stopPropagation(),
  onKeyDown: (event: KeyboardEvent) => {
    // Escape still has to reach the popover.
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  },
};

/** Marks a thread whose agent is among the heaviest on a machine short on memory or CPU. */
export function SidebarThreadHostPressureIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const note = useThreadHostPressureNote(props.environmentId, props.threadId);
  if (note === null) return null;
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={note.text}
                data-testid={`sidebar-host-pressure-${props.threadId}`}
                className="inline-flex shrink-0 cursor-pointer items-center rounded-sm text-warning-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                {...keepFromRow}
              />
            }
          />
        }
        label={note.text}
      >
        <TriangleAlertIcon aria-hidden className="size-3" />
      </SharedTooltipTrigger>
      <PopoverPopup side="right" align="start" padding="compact" width="md" {...keepFromRow}>
        <ThreadHostPressureDetails
          environmentId={props.environmentId}
          threadId={props.threadId}
          agent={note.agent}
          note={note.text}
        />
      </PopoverPopup>
    </Popover>
  );
}

/** Mounted only while open, so rows themselves never tick. */
function ThreadHostPressureDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly agent: HostPressureAgent;
  readonly note: string;
}) {
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const display = hostPressureMemoryDisplay(props.agent, now);
  const run = useStopMemoryRun(props.environmentId);
  const forceStop = useForceStopThread(props.environmentId);
  const target = display?.stopTarget ?? null;
  return (
    <>
      <PopoverTitle>
        <T>Heavy agent</T>
      </PopoverTitle>
      <p className="mt-1 text-xs wrap-break-word">{props.note}</p>
      {display === null ? null : (
        <>
          <p className="mt-1 text-2xs text-muted-foreground">
            {formatRelativeTimeSentence(
              new Date(display.since).toISOString(),
              memoryStandingOutSince,
              m,
              Math.max(now, display.since),
            )}
          </p>
          {display.lastAction === null ? null : (
            <p className="mt-1 text-2xs text-muted-foreground wrap-break-word">
              {display.lastAction}
            </p>
          )}
          <ul className="mt-2 flex flex-col gap-1">
            {display.runs.map((entry) => (
              <li key={entry.runId} className="text-xs">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate" dir="auto">
                    {entry.label}
                  </span>
                  <span className="shrink-0 tabular-nums">{formatBytes(entry.memoryBytes)}</span>
                </div>
                <div className="text-2xs text-muted-foreground">
                  {m(entry.kindLabel)}
                  {entry.growthBytesPerMinute === null ? null : (
                    <>
                      {" · "}
                      <T>
                        growing <Var>{formatBytes(entry.growthBytesPerMinute)}</Var> a minute
                      </T>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        {target !== null && run.canStopRun ? (
          <Button
            variant="outline"
            size="compact"
            disabled={run.stoppingRunId !== null}
            onClick={() => void run.stopMemoryRun(props.threadId, target.runId)}
          >
            {m(memoryStopRunLabel(target.kind))}
          </Button>
        ) : null}
        {forceStop.canForceStop ? (
          <Button
            variant="ghost"
            size="compact"
            disabled={forceStop.stoppingThreadId === props.threadId}
            onClick={() => void forceStop.forceStopThread(props.threadId)}
          >
            {forceStop.stoppingThreadId === props.threadId ? (
              <T>Force stopping...</T>
            ) : (
              <T>Force stop</T>
            )}
          </Button>
        ) : null}
      </div>
    </>
  );
}

export function SidebarThreadHostPressureLine(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const note = useThreadHostPressureNote(props.environmentId, props.threadId);
  if (note === null) return null;
  return (
    <div className="flex min-w-0 items-start gap-2 text-warning">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
      <div className="min-w-0 flex-1 wrap-break-word">{note.text}</div>
    </div>
  );
}
