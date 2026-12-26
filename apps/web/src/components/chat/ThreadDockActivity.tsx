import { SubagentIcon } from "~/icons/lucideReplacement";
import { useAtomValue } from "@effect/atom-react";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { promptTitle } from "@t3tools/client-runtime/state/subagentRuntime";
import type { TurnChanges } from "@t3tools/client-runtime/state/thread-repositories";
import type { ThreadSubagentsOverview } from "@t3tools/client-runtime/state/thread-subagents";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { workEntryIconName } from "@t3tools/client-runtime/work-log/entry-icon";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, CircleAlertIcon, FileDiffIcon, TerminalIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type CSSProperties } from "react";

import { tickTextContent } from "~/lib/tickTextContent";
import { useQuietThreadVisibleTurnItemsValue } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { AgentElapsed } from "./AgentElapsed";
import { useCloseOnOutsidePress } from "./StatusDockCard";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { liveWorkEntryLabel } from "./MessagesTimeline.logic";
import { type ThreadDockStep, threadDockStep } from "./ThreadDockActivity.logic";
import {
  ThreadBackgroundLabel,
  ThreadBackgroundRows,
  threadBackgroundView,
  type ThreadBackgroundWork,
} from "./ThreadDockBackground";
import { selectRunningTurnRows, selectTurnWaitsOnSubagents } from "./threadSelections";
import { toSubagentElapsedInput } from "./threadSubagentsPanel.logic";
import { TraceSignal } from "./TraceSignal";
import { tracePattern } from "./TraceSignal.logic";
import { formatWorkingTimerNow } from "./TimelineWorkGroupRows.logic";

/** What the thread is busy with, and what its latest run has made so far. */
export interface ThreadDockActivity {
  readonly working: boolean;
  /** Named instead of "Working", such as the provider that is starting. */
  readonly label: string | null;
  readonly startedAt: string | null;
  readonly completed: boolean;
  readonly runId: RunId | null;
  readonly workspaceRoot: string | undefined;
  readonly agents: ThreadSubagentsOverview["rows"];
  readonly changes: TurnChanges | null;
  /** What it waits on, or keeps running, besides the current step. */
  readonly background: ThreadBackgroundWork | null;
  readonly onAgents: () => void;
  readonly onOpenThread?: ThreadBackgroundWork["onOpenThread"];
  readonly onChanges: (() => void) | undefined;
}

const MAX_AGENT_ROWS = 4;

const STEP_DWELL_MS = 700;

/**
 * Holds each step long enough to read, then moves to whatever runs by then, so a burst of quick
 * calls does not flicker by. The gap between two calls keeps the former one.
 */
function useSettledStep(step: ThreadDockStep | null): ThreadDockStep | null {
  const [shown, setShown] = useState({ step, at: 0 });
  const id = step?.id ?? null;
  const shownId = shown.step?.id ?? null;
  const show = useEffectEvent(() => setShown({ step, at: performance.now() }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the timer paces steps that change faster than they can be read
  useEffect(() => {
    if (id === shownId) return;
    const held = performance.now() - shown.at;
    const timer = window.setTimeout(
      show,
      id === null ? STEP_DWELL_MS : Math.max(0, STEP_DWELL_MS - held),
    );
    return () => window.clearTimeout(timer);
  }, [id, shownId, shown.at]);
  return id === shownId ? step : shown.step;
}

function Diff({ totals }: { totals: TurnChanges["totals"] }) {
  return (
    <span className="flex shrink-0 gap-1 tabular-nums" dir="ltr">
      <span className="text-success">+{totals.additions}</span>
      <span className="text-destructive">−{totals.deletions}</span>
    </span>
  );
}

/**
 * The working pill: what the agent does and for how long. A press opens the command it runs, the
 * files it changed and its agents. Waiting, it names what for. Once done, it sums the run up for a
 * moment.
 */
export function ThreadDockActivityFace({
  activity,
  environmentId,
  threadRef,
  done,
}: {
  activity: ThreadDockActivity;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  done: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = useRef<HTMLDivElement>(null);
  const [toggled, setToggled] = useState(false);
  const [closedWidth, setClosedWidth] = useState(0);
  const trigger = useSideThreadTrigger();
  const { agents, changes } = activity;
  const windowsHost = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.platform.os === "windows",
  );
  const rows = useQuietThreadVisibleTurnItemsValue(threadRef, selectRunningTurnRows);
  const settled = useSettledStep(threadDockStep(rows, activity.runId, m));
  const turnWaits = useQuietThreadVisibleTurnItemsValue(threadRef, selectTurnWaitsOnSubagents);
  const background = activity.background
    ? threadBackgroundView(activity.background, m, windowsHost)
    : null;
  // A live run waits only when nothing else of it runs, except for work that needs the user.
  const waiting =
    background !== null &&
    activity.label === null &&
    (!activity.working ||
      background.forUser ||
      (turnWaits && settled === null && background.agents.length > 0))
      ? background
      : null;
  const step = done || waiting || activity.label !== null ? null : settled;
  const startedAt = waiting ? waiting.startedAt : activity.startedAt;
  const showChanges = changes !== null && (activity.working || done);
  const tool = step?.kind === "tool" ? step.entry : null;
  const command =
    tool?.itemType === "command_execution" && tool.command
      ? commandDisplayText(tool.command)
      : null;
  const detail =
    command !== null ||
    showChanges ||
    background !== null ||
    (activity.working && agents.length > 0) ||
    (done && agents.length > 0);
  const open = toggled && detail;
  useCloseOnOutsidePress(ref, open, () => setToggled(false));

  const runAgents = activity.working || done ? agents : [];
  const openThread = activity.onOpenThread;
  const files = changes?.totals.count ?? 0;
  const fileLabel = files === 1 ? gt`1 file changed` : gt`${{ count: files }} files changed`;
  const working =
    activity.label ??
    (tool
      ? liveWorkEntryLabel(tool, activity.workspaceRoot, true, m, windowsHost)
      : step?.kind === "thinking"
        ? gt`Thinking`
        : step?.kind === "writing"
          ? gt`Writing`
          : gt({ context: "the agent is working" })`Working`);
  const label = !done
    ? working
    : changes
      ? fileLabel
      : agents.length === 1
        ? gt`1 agent`
        : gt`${{ count: agents.length }} agents`;
  const stop = open && waiting && !activity.working ? activity.background : null;
  const stopLabel = stop?.stopping
    ? gt`Stopping...`
    : gt({ context: "verb, stops background work" })`Stop`;
  return (
    <div
      ref={ref}
      data-thread-status={done ? "done" : waiting ? "waiting" : "working"}
      data-expanded={
        open
          ? command !== null || (background !== null && background.commands.length > 0)
            ? "wide"
            : ""
          : undefined
      }
      style={{ "--closed-width": `${closedWidth}px` } as CSSProperties}
    >
      {open ? (
        <div data-activity="details">
          {command === null ? null : (
            <div data-activity="command">
              <TerminalIcon aria-hidden />
              <SharedTooltipTrigger
                render={
                  <code dir="ltr" className="truncate">
                    {command}
                  </code>
                }
                label={
                  <code className="line-clamp-6 whitespace-pre-wrap wrap-anywhere">{command}</code>
                }
              />
            </div>
          )}
          {background && activity.background ? (
            <ThreadBackgroundRows
              work={activity.background}
              view={background}
              showAgents={runAgents.length === 0}
              onAgents={activity.onAgents}
            />
          ) : null}
          {showChanges ? (
            <button
              type="button"
              data-activity="row"
              disabled={!activity.onChanges}
              onClick={activity.onChanges}
            >
              <FileDiffIcon aria-hidden />
              <span className="truncate">
                {files === 1 ? (changes.rootFiles[0]?.path ?? fileLabel) : fileLabel}
              </span>
              <span className="ms-auto">
                <Diff totals={changes.totals} />
              </span>
            </button>
          ) : null}
          {runAgents
            .slice(0, runAgents.length > MAX_AGENT_ROWS ? MAX_AGENT_ROWS - 1 : MAX_AGENT_ROWS)
            .map((row) => {
              const agent = row.subagent;
              const childThreadId = agent?.remoteChild?.threadId ?? row.childThreadId;
              const childEnvironmentId = agent?.remoteChild?.environmentId;
              const title = formatSubagentDisplayTitle(
                row.workflowGroup?.workflow.workflowName ||
                  row.childShell?.title?.trim() ||
                  agent?.title?.trim() ||
                  (agent?.prompt.trim() && promptTitle(agent.prompt)) ||
                  gt`Subagent`,
              );
              return (
                <button
                  key={row.key}
                  type="button"
                  data-activity="row"
                  {...(childThreadId && openThread
                    ? trigger((intent) => openThread(childThreadId, childEnvironmentId, intent), {
                        reference: {
                          environmentId: childEnvironmentId ?? environmentId,
                          threadId: childThreadId,
                          title,
                        },
                      })
                    : { onClick: activity.onAgents })}
                >
                  {agent?.driver ? (
                    <ProviderInstanceIcon
                      driverKind={agent.driver}
                      displayName={agent.driver}
                      showBadge={false}
                      size="compact"
                    />
                  ) : (
                    <SubagentIcon aria-hidden />
                  )}
                  <span className="truncate">{title}</span>
                  <span className="ms-auto shrink-0 text-2xs text-muted-foreground">
                    <AgentElapsed
                      environmentId={environmentId}
                      agent={toSubagentElapsedInput(row)}
                    />
                  </span>
                  {row.active ? (
                    <Spinner size="xs" />
                  ) : row.status === "completed" ? (
                    <CheckIcon aria-hidden />
                  ) : (
                    <CircleAlertIcon aria-label={row.status} />
                  )}
                </button>
              );
            })}
          {runAgents.length > MAX_AGENT_ROWS ? (
            <button
              type="button"
              data-activity="row"
              className="text-muted-foreground"
              onClick={activity.onAgents}
            >
              {gt`View all ${{ count: runAgents.length }} agents`}
            </button>
          ) : null}
        </div>
      ) : null}
      <div data-activity="summary">
        {/* As wide as Stop, so the label stays centered while the pill opens around it. */}
        {stop ? (
          <span aria-hidden className="invisible shrink-0 ps-3">
            {stopLabel}
          </span>
        ) : null}
        <button
          type="button"
          data-activity="main"
          disabled={!detail}
          aria-expanded={detail ? open : undefined}
          onClick={() => {
            if (!open) setClosedWidth(ref.current?.offsetWidth ?? 0);
            setToggled(!open);
          }}
        >
          {!done ? (
            <TraceSignal
              className={waiting?.forUser ? "text-info-foreground" : undefined}
              pattern={
                waiting
                  ? waiting.forUser
                    ? "ask"
                    : waiting.waiting
                      ? "wait"
                      : "work"
                  : tool
                    ? tracePattern(workEntryIconName(tool))
                    : step?.kind === "thinking"
                      ? "think"
                      : step?.kind === "writing"
                        ? "work"
                        : "busy"
              }
              live={waiting === null || waiting.waiting}
            />
          ) : changes ? (
            <FileDiffIcon aria-hidden />
          ) : (
            <SubagentIcon aria-hidden />
          )}
          {waiting ? (
            <span
              className="max-w-96 truncate"
              role={waiting.forUser ? "alert" : undefined}
              dir="auto"
            >
              <ThreadBackgroundLabel view={waiting} open={open} />
            </span>
          ) : (
            <span key={label} className="max-w-72 truncate">
              {label}
            </span>
          )}
          {done ? (
            changes ? (
              <Diff totals={changes.totals} />
            ) : null
          ) : startedAt ? (
            <span
              key={startedAt}
              ref={tickTextContent(() => formatWorkingTimerNow(startedAt, environmentId, m), true)}
              data-activity="elapsed"
              className="text-muted-foreground tabular-nums"
            />
          ) : null}
        </button>
        {stop ? (
          <span data-dock-stop="" className="flex h-8 shrink-0 items-center pe-3">
            <InlineButton tone="muted" disabled={stop.stopDisabled} onClick={stop.onStop}>
              {stopLabel}
            </InlineButton>
          </span>
        ) : null}
      </div>
    </div>
  );
}
