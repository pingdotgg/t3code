import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";
import { promptTitle } from "./subagentRuntime.ts";
import { formatModelSelectionEffort, formatSelectedEffort } from "./threadExecution.ts";
import {
  deriveThreadSubagentsOverview,
  type OverviewSubagentStopTarget,
  type ThreadSubagentOverviewRow,
} from "./threadSubagents.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";

type Run = OrchestrationV2ThreadProjection["runs"][number];

export type AgentSwimlaneStepState =
  | "pending"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "stopped";

export interface AgentSwimlaneStep {
  readonly id: string;
  readonly lane: number;
  readonly label: string;
  readonly state: AgentSwimlaneStepState;
  /** When a pending agent has not started yet, when it was requested. */
  readonly startMs: number;
  /** Null while the step is open. */
  readonly endMs: number | null;
  readonly attention: "approval" | "user_input" | null;
  /** The agent's overview row; null for the orchestrator's own steps. */
  readonly row: ThreadSubagentOverviewRow | null;
}

export interface AgentSwimlaneAgent {
  readonly id: string;
  readonly name: string;
  readonly lane: number;
  readonly started: boolean;
  readonly active: boolean;
}

export interface AgentSwimlaneHandoff {
  readonly id: string;
  readonly kind: "delegate" | "return";
  readonly fromStepId: string;
  /** Null when the result has no orchestrator step to land on yet. */
  readonly toStepId: string | null;
  readonly reached: boolean;
}

export type AgentSwimlaneEffortLevel = 1 | 2 | 3 | 4;

export interface AgentSwimlane {
  readonly title: string;
  readonly agents: ReadonlyArray<AgentSwimlaneAgent>;
  readonly steps: ReadonlyArray<AgentSwimlaneStep>;
  readonly handoffs: ReadonlyArray<AgentSwimlaneHandoff>;
  /** Server time. Elapsed time comes from `agentSwimlaneElapsedMs`, so a tick derives nothing. */
  readonly runStartMs: number;
  readonly runEndMs: number | null;
  readonly running: boolean;
  /** How the latest run ended; null while anything still works. */
  readonly outcome: "completed" | "failed" | "stopped" | null;
  /** 0 to 1. Settled steps over known steps, so only a settled run reads as complete. */
  readonly progress: number;
  readonly doneSteps: number;
  readonly totalSteps: number;
  readonly doneHandoffs: number;
  readonly totalHandoffs: number;
  readonly effort: {
    readonly label: string | null;
    readonly level: AgentSwimlaneEffortLevel | null;
  };
}

function runOutcome(run: Run | undefined): NonNullable<AgentSwimlane["outcome"]> {
  if (run?.status === "failed") return "failed";
  return run?.status === "interrupted" || run?.status === "cancelled" ? "stopped" : "completed";
}

/** A gap between two agents this short is hand-over latency, not a step of the orchestrator. */
const MIN_ORCHESTRATOR_GAP_MS = 500;

const millis = (value: DateTime.Utc | null | undefined): number | null =>
  value == null ? null : DateTime.toEpochMillis(value);

/** Whether `run` carries on the work of an earlier run instead of answering a new message. */
function isContinuationRun(
  run: Run,
  messages: OrchestrationV2ThreadProjection["messages"],
): boolean {
  if (
    run.delegatedCompletion !== undefined ||
    run.restartContinuationOfRunId !== undefined ||
    run.manualContinuationOfRunId !== undefined ||
    run.usageLimitContinuationOfRunId !== undefined
  ) {
    return true;
  }
  const message = messages.findLast((candidate) => candidate.id === run.userMessageId);
  return message?.createdBy === "system" || message?.delegatedCompletion !== undefined;
}

/** The latest run that owns one of these agents, plus the runs that carried on after it. */
function resolveSwimlaneRuns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
): { readonly runs: ReadonlyArray<Run>; readonly latest: boolean } {
  const owners = new Set(rows.map((row) => row.rawSubagent?.runId ?? null));
  const started = copySorted(
    projection.runs.filter((run) => run.status !== "rolled_back" && run.startedAt !== null),
    (left, right) => left.ordinal - right.ordinal,
  );
  const first = started.findLastIndex((run) => owners.has(run.id));
  if (first === -1) return { runs: [], latest: false };
  let end = first + 1;
  while (end < started.length && isContinuationRun(started[end]!, projection.messages)) end += 1;
  return { runs: started.slice(first, end), latest: end === started.length };
}

function stepState(row: ThreadSubagentOverviewRow): AgentSwimlaneStepState {
  switch (row.status) {
    case "pending":
      return row.startedAt === null ? "pending" : "running";
    case "running":
    case "waiting":
    case "failed":
      return row.status;
    case "cancelled":
    case "interrupted":
      return "stopped";
    case "idle":
      return row.rawSubagent?.parked === true ? "waiting" : "done";
    case "completed":
      return "done";
  }
}

function rowName(row: ThreadSubagentOverviewRow, resolve: M): string {
  const title =
    row.workflowGroup?.workflow.workflowName?.trim() ||
    row.childShell?.title.trim() ||
    row.subagent?.title?.trim();
  if (title) return formatSubagentDisplayTitle(title);
  const prompt = row.subagent?.prompt.trim();
  return prompt ? promptTitle(prompt) : resolve(msg("Subagent"));
}

/** Where the orchestrator worked: its runs, minus the time an agent it started was working. */
function orchestratorSpans(
  runs: ReadonlyArray<Run>,
  activeRunId: Run["id"] | null,
  busy: ReadonlyArray<readonly [number, number]>,
): ReadonlyArray<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  const push = (start: number, end: number) => {
    // The first step always shows, even at zero length: every delegation starts from it.
    if (spans.length === 0 || end - start >= MIN_ORCHESTRATOR_GAP_MS) spans.push([start, end]);
  };
  for (const run of runs) {
    const start = millis(run.startedAt)!;
    const end =
      millis(run.completedAt) ?? (run.id === activeRunId ? Number.POSITIVE_INFINITY : start);
    let cursor = start;
    for (const [busyStart, busyEnd] of busy) {
      if (busyEnd <= cursor) continue;
      if (busyStart >= end) break;
      if (busyStart >= cursor) push(cursor, busyStart);
      cursor = Math.max(cursor, busyEnd);
    }
    if (cursor < end) push(cursor, end);
  }
  return spans;
}

const EFFORT_LEVELS: Readonly<Record<string, AgentSwimlaneEffortLevel>> = {
  none: 1,
  off: 1,
  minimal: 1,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  extrahigh: 4,
  max: 4,
  ultra: 4,
  ultracode: 4,
  ultrathink: 4,
};

function resolveEffort(
  run: Run | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>,
): AgentSwimlane["effort"] {
  if (run === undefined) return { label: null, level: null };
  const raw = formatSelectedEffort(run.modelSelection);
  const models = providers.find(
    (provider) => provider.instanceId === run.modelSelection.instanceId,
  )?.models;
  const label = formatModelSelectionEffort(run.modelSelection, models) ?? raw;
  if (label === null) return { label: null, level: null };
  const levelOf = (value: string | null) =>
    EFFORT_LEVELS[(value ?? "").toLowerCase().replaceAll(/[^a-z]/gu, "")];
  return {
    label: label.charAt(0).toUpperCase() + label.slice(1),
    level: levelOf(raw) ?? levelOf(label) ?? null,
  };
}

/**
 * The swimlane of a thread's current subagent turn, or null when it has none to show: no agents,
 * or only settled ones that a later message has moved past.
 */
export function deriveAgentSwimlane(input: {
  readonly title: string;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> | null;
  /** `primaryRows` of the thread's overview: parents precede their children. */
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  readonly environmentId: EnvironmentId;
  /** Child threads with a request waiting on the user. */
  readonly childInputs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly hasPendingApprovals: boolean;
  }>;
  readonly providers?: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">> | undefined;
  readonly resolve?: M;
}): AgentSwimlane | null {
  const { projection } = input;
  const resolve = input.resolve ?? mSource;
  if (projection === null || input.rows.length === 0) return null;
  const { runs, latest } = resolveSwimlaneRuns(projection, input.rows);
  const anyActive = input.rows.some((row) => row.active);
  if (!latest && !anyActive) return null;

  const parentKeys = new Map<string, string>();
  const ancestors: string[] = [];
  const entries = input.rows.flatMap((row) => {
    ancestors.length = row.depth;
    const parentKey = ancestors[row.depth - 1];
    if (parentKey !== undefined) parentKeys.set(row.key, parentKey);
    ancestors[row.depth] = row.key;
    const startMs = millis(row.startedAt ?? row.rawSubagent?.updatedAt ?? row.updatedAt);
    return startMs === null ? [] : [{ row, startMs }];
  });
  // Start order keeps every agent in its lane as others settle; the overview lists active first.
  const ordered = copySorted(
    entries,
    (left, right) =>
      Number(left.row.startedAt === null) - Number(right.row.startedAt === null) ||
      left.startMs - right.startMs ||
      (left.row.key < right.row.key ? -1 : 1),
  );
  if (ordered.length === 0) return null;

  const agentSteps = ordered.map(({ row, startMs }, index): AgentSwimlaneStep => {
    const remote = row.subagent?.remoteChild;
    const childId = remote?.threadId ?? row.childThreadId;
    const childEnvironmentId = remote?.environmentId ?? input.environmentId;
    const request = input.childInputs?.find(
      (child) => child.id === childId && child.environmentId === childEnvironmentId,
    );
    const state = stepState(row);
    const open = state === "pending" || state === "running" || state === "waiting";
    return {
      id: row.key,
      lane: index + 1,
      label: rowName(row, resolve),
      state,
      startMs,
      endMs: open
        ? null
        : Math.max(
            startMs,
            millis(row.completedAt ?? row.rawSubagent?.updatedAt ?? row.updatedAt) ?? startMs,
          ),
      attention:
        request === undefined ? null : request.hasPendingApprovals ? "approval" : "user_input",
      row,
    };
  });

  const activeRun = resolveActiveThreadRun(projection);
  const activeRunId = runs.some((run) => run.id === activeRun?.id) ? activeRun!.id : null;
  const running = activeRunId !== null || anyActive;
  const busy = agentSteps
    .filter((step) => step.row?.depth === 0 && step.state !== "pending")
    .map((step) => [step.startMs, step.endMs ?? Number.POSITIVE_INFINITY] as const);
  const orchestratorSteps = orchestratorSpans(runs, activeRunId, busy).map(
    ([startMs, endMs], index): AgentSwimlaneStep => ({
      id: `orchestrator:${index}`,
      lane: 0,
      label:
        index === 0
          ? resolve(msg({ context: "swimlane step: the main agent plans the work" })`Plan`)
          : resolve(
              msg({
                context: "swimlane step: the main agent carries on with its agents' results",
              })`Resume`,
            ),
      state: Number.isFinite(endMs) ? "done" : "running",
      startMs,
      endMs: Number.isFinite(endMs) ? endMs : null,
      attention: null,
      row: null,
    }),
  );
  const steps = [...orchestratorSteps, ...agentSteps];

  const handoffs = agentSteps.flatMap((step): AgentSwimlaneHandoff[] => {
    const parentKey = parentKeys.get(step.id);
    const from =
      parentKey !== undefined && agentSteps.some((candidate) => candidate.id === parentKey)
        ? parentKey
        : (
            orchestratorSteps.findLast((candidate) => candidate.startMs <= step.startMs) ??
            orchestratorSteps[0]
          )?.id;
    const settled = step.endMs !== null;
    const resumed = settled
      ? orchestratorSteps.find((candidate, index) => index > 0 && candidate.startMs >= step.endMs!)
      : undefined;
    return [
      ...(from === undefined
        ? []
        : [
            {
              id: `delegate:${step.id}`,
              kind: "delegate" as const,
              fromStepId: from,
              toStepId: step.id,
              reached: step.state !== "pending",
            },
          ]),
      ...(step.row?.depth === 0 && orchestratorSteps.length > 0
        ? [
            {
              id: `return:${step.id}`,
              kind: "return" as const,
              fromStepId: step.id,
              toStepId: resumed?.id ?? null,
              reached: settled,
            },
          ]
        : []),
    ];
  });

  const doneSteps = steps.filter((step) => step.endMs !== null).length;
  const runStartMs = Math.min(...steps.map((step) => step.startMs));
  return {
    title: input.title,
    agents: [
      {
        id: "orchestrator",
        name: resolve(msg("Orchestrator")),
        lane: 0,
        started: orchestratorSteps.length > 0,
        active: orchestratorSteps.some((step) => step.endMs === null),
      },
      ...agentSteps.map((step) => ({
        id: step.id,
        name: step.label,
        lane: step.lane,
        started: step.state !== "pending",
        active: step.state === "running" || step.state === "waiting",
      })),
    ],
    steps,
    handoffs,
    runStartMs,
    runEndMs: running ? null : Math.max(...steps.map((step) => step.endMs ?? step.startMs)),
    running,
    outcome: running ? null : runOutcome(runs.at(-1)),
    progress: running ? doneSteps / steps.length : 1,
    doneSteps,
    totalSteps: steps.length,
    doneHandoffs: handoffs.filter((handoff) => handoff.reached).length,
    totalHandoffs: handoffs.length,
    effort: resolveEffort(runs.at(-1), input.providers ?? []),
  };
}

/** More settled agents than this and a lane chart stops being readable. */
const MAX_SETTLED_LANES = 24;

/** `deriveAgentSwimlane` from the thread state every client holds. */
export function deriveThreadAgentSwimlane({
  threadRef,
  projection,
  ...input
}: Pick<
  Parameters<typeof deriveAgentSwimlane>[0],
  "title" | "childInputs" | "providers" | "resolve"
> &
  Pick<
    Parameters<typeof deriveThreadSubagentsOverview>[0],
    "shells" | "childShellsComplete" | "reopenedRemoteTaskIds" | "isThreadHidden"
  > & {
    readonly threadRef: ScopedThreadRef;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "messages" | "subagents"
    > | null;
  }): AgentSwimlane | null {
  const { primaryRows } = deriveThreadSubagentsOverview({
    ...input,
    currentThreadId: threadRef.threadId,
    projection,
    includeEarlier: false,
    focusedSettledLimit: MAX_SETTLED_LANES,
  });
  return deriveAgentSwimlane({
    ...input,
    projection,
    rows: primaryRows,
    environmentId: threadRef.environmentId,
  });
}

/** The agents still at work that a Stop reaches. */
export function agentSwimlaneStopTargets(
  swimlane: AgentSwimlane,
): ReadonlyArray<OverviewSubagentStopTarget> {
  return swimlane.steps.flatMap(({ row }) =>
    row?.active === true && row.stopTarget !== null ? [row.stopTarget] : [],
  );
}

export function agentSwimlaneElapsedMs(
  swimlane: Pick<AgentSwimlane, "runStartMs" | "runEndMs">,
  nowMs: number,
): number {
  return Math.max(0, (swimlane.runEndMs ?? nowMs) - swimlane.runStartMs);
}

/** `15 s`, `1m 24s`, `2h 05m`. */
export function formatAgentSwimlaneRuntime(elapsedMs: number, resolve: M = mSource): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  if (total < 60) {
    return resolve(msg({ context: "elapsed time, seconds" })`${{ seconds: total }} s`);
  }
  const minutes = Math.floor(total / 60);
  return minutes < 60
    ? resolve(
        msg({
          context: "elapsed time, minutes and seconds",
        })`${{ minutes }}m ${{ seconds: pad(total % 60) }}s`,
      )
    : resolve(
        msg({
          context: "elapsed time, hours and minutes",
        })`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: pad(minutes % 60) }}m`,
      );
}

/** The names on the folded card: who works now, or what became of the run. */
export function agentSwimlaneActivityLabel(swimlane: AgentSwimlane, resolve: M = mSource): string {
  if (swimlane.outcome === "failed") return resolve(msg({ context: "agent status" })`Failed`);
  if (swimlane.outcome === "stopped") {
    return resolve(msg({ context: "agent status" })`Interrupted`);
  }
  if (swimlane.outcome === "completed") {
    return resolve(msg({ context: "agent status" })`Completed`);
  }
  const active = swimlane.agents.filter((agent) => agent.active);
  if (active.length === 0) return resolve(msg({ context: "agent status" })`Waiting`);
  return active.map((agent) => agent.name).join(", ");
}

/** An axis label: `0:05`, `12:30`, `1:05:00`. */
export function formatSwimlaneOffset(offsetSec: number): string {
  const total = Math.max(0, Math.floor(offsetSec));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** The run as plain text, one step per line in start order. */
export function agentSwimlaneTimelineText(swimlane: AgentSwimlane): string {
  const offset = (ms: number) => formatSwimlaneOffset((ms - swimlane.runStartMs) / 1000);
  const lines = copySorted(
    swimlane.steps,
    (left, right) => left.startMs - right.startMs || left.lane - right.lane,
  ).map((step) => {
    const name = step.row === null ? `${swimlane.agents[0]!.name}: ${step.label}` : step.label;
    return `${offset(step.startMs)}–${step.endMs === null ? "…" : offset(step.endMs)}  ${name}`;
  });
  return [swimlane.title, "", ...lines].join("\n");
}

export interface AgentSwimlaneColor {
  readonly light: string;
  readonly dark: string;
  readonly lightText: string;
  readonly darkText: string;
}

const ORCHESTRATOR_COLOR: AgentSwimlaneColor = {
  light: "#2f8cff",
  dark: "#3894ff",
  lightText: "#1d64c8",
  darkText: "#8ec5ff",
};

const AGENT_COLORS: ReadonlyArray<AgentSwimlaneColor> = [
  { light: "#8b5cf6", dark: "#a78bfa", lightText: "#5b21b6", darkText: "#cbb6ff" },
  { light: "#14b8a6", dark: "#2dd4bf", lightText: "#0f766e", darkText: "#6ee7d8" },
  { light: "#f59e0b", dark: "#fbbf24", lightText: "#b45309", darkText: "#fcd98a" },
  { light: "#f43f5e", dark: "#fb7185", lightText: "#be123c", darkText: "#fda4b4" },
  { light: "#6366f1", dark: "#818cf8", lightText: "#4338ca", darkText: "#b4bcfd" },
];

export function agentSwimlaneColor(lane: number): AgentSwimlaneColor {
  return lane === 0 ? ORCHESTRATOR_COLOR : AGENT_COLORS[(lane - 1) % AGENT_COLORS.length]!;
}

export const AGENT_SWIMLANE_EFFORT_COLORS = {
  1: "#2f8cff",
  2: "#2f8cff",
  3: "#f59e0b",
  4: "#ef5350",
} as const satisfies Record<AgentSwimlaneEffortLevel, string>;

/** The three stops of the progress fill; the last turns green once the run completed. */
export function agentSwimlaneProgressGradient(completed: boolean) {
  return completed
    ? { colors: ["#ef5350", "#f59e0b", "#22c55e"], locations: [0, 0.48, 1] }
    : { colors: ["#ef5350", "#f59e0b", "#fbbf24"], locations: [0, 0.65, 1] };
}

/** Rows of a mark: `#` is a dot. */
const MARKS = [
  ["..#..", ".....", "#.#.#", ".....", "..#.."],
  ["##.#", "##..", "..##", "#.#."],
  ["####", "####", ".##.", ".#.#"],
  ["#..#", ".##.", ".##.", "#..#"],
  [".##.", "#..#", "####", "#..#"],
  ["#.#.", ".#.#", "#.#.", ".#.#"],
] as const;

export const AGENT_SWIMLANE_MARK_SIZE = 14;

/** The dots of a lane's mark in a 14 by 14 box. Lanes keep their order, so a mark never moves. */
export function agentSwimlaneMark(lane: number): {
  readonly dot: number;
  readonly dots: ReadonlyArray<{ readonly x: number; readonly y: number }>;
} {
  const rows = lane === 0 ? MARKS[0] : MARKS[1 + ((lane - 1) % (MARKS.length - 1))]!;
  const step = AGENT_SWIMLANE_MARK_SIZE / rows.length;
  const dot = rows.length === 5 ? 2.1 : 2.3;
  const inset = (step - dot) / 2;
  return {
    dot,
    dots: rows.flatMap((row, y) =>
      [...row].flatMap((cell, x) =>
        cell === "#" ? [{ x: x * step + inset, y: y * step + inset }] : [],
      ),
    ),
  };
}

export const AGENT_SWIMLANE_GEOMETRY = {
  axisHeight: 22,
  laneHeight: 36,
  barHeight: 28,
  gutterWidth: 32,
  padLeft: 10,
  minBarWidth: 82,
  cornerRadius: 7,
  anchorRadius: 3.2,
} as const;

/** A phone shows part of a span instead of squeezing it: 24px a second on the first scale. */
const MIN_SPAN_WIDTH = 504;

/** Visible seconds and tick seconds. A run up to four spans long keeps its span. */
const SCALES: ReadonlyArray<readonly [span: number, tick: number]> = [
  [21, 5],
  [60, 15],
  [120, 30],
  [300, 60],
  [600, 120],
  [1800, 300],
  [3600, 600],
  [7200, 1800],
  [21_600, 3600],
  [86_400, 14_400],
  [604_800, 86_400],
];

export function agentSwimlaneScale(elapsedMs: number): number {
  const index = SCALES.findIndex(([span]) => elapsedMs / 1000 <= span * 4);
  return index === -1 ? SCALES.length - 1 : index;
}

export interface AgentSwimlaneBar {
  readonly step: AgentSwimlaneStep;
  readonly x: number;
  readonly y: number;
  /** An open bar grows with the playhead; see `agentSwimlaneOpenBarWidth`. */
  readonly width: number;
}

export interface AgentSwimlaneConnector {
  readonly id: string;
  readonly reached: boolean;
  /** Corners of an orthogonal line. The first point is the hollow anchor. */
  readonly points: ReadonlyArray<readonly [x: number, y: number]>;
}

export interface AgentSwimlaneLayout {
  readonly pxPerSec: number;
  readonly height: number;
  readonly ticks: ReadonlyArray<{ readonly x: number; readonly label: string }>;
  readonly bars: ReadonlyArray<AgentSwimlaneBar>;
  readonly connectors: ReadonlyArray<AgentSwimlaneConnector>;
  /** Right edge of the widest bar that no longer grows. */
  readonly settledRight: number;
}

/** Everything that holds still while the playhead moves, so a tick never lays out again. */
export function layoutAgentSwimlane(
  swimlane: AgentSwimlane,
  input: { readonly viewportWidth: number; readonly scale: number },
): AgentSwimlaneLayout {
  const { axisHeight, laneHeight, barHeight, padLeft, minBarWidth, cornerRadius } =
    AGENT_SWIMLANE_GEOMETRY;
  const [span, tick] = SCALES[input.scale] ?? SCALES[0]!;
  const pxPerSec = Math.max(MIN_SPAN_WIDTH, input.viewportWidth) / span;
  const xOf = (ms: number) => padLeft + ((ms - swimlane.runStartMs) / 1000) * pxPerSec;
  const barTop = (lane: number) => axisHeight + lane * laneHeight + (laneHeight - barHeight) / 2;

  const bars = swimlane.steps.map((step, index): AgentSwimlaneBar => {
    const x = xOf(step.startMs);
    const natural = step.endMs === null ? 0 : xOf(step.endMs) - x;
    const next = swimlane.steps[index + 1];
    const room = next?.lane === step.lane ? xOf(next.startMs) - x - 4 : Number.POSITIVE_INFINITY;
    return {
      step,
      x,
      y: barTop(step.lane),
      width: Math.max(8, Math.min(Math.max(natural, minBarWidth), room)),
    };
  });
  const barsById = new Map(bars.map((bar) => [bar.step.id, bar]));

  const connectors = swimlane.handoffs.flatMap((handoff): AgentSwimlaneConnector[] => {
    const from = barsById.get(handoff.fromStepId);
    const to = handoff.toStepId === null ? undefined : barsById.get(handoff.toStepId);
    if (from === undefined || to === undefined) return [];
    const down = to.y > from.y;
    const toMiddle = to.y + barHeight / 2;
    const right = from.step.endMs === null ? Number.POSITIVE_INFINITY : from.x + from.width;
    let points: AgentSwimlaneConnector["points"];
    if (to.x - right >= 10 + cornerRadius) {
      const middle = right + Math.min(18, Math.max(10, (to.x - right) * 0.45));
      const fromMiddle = from.y + barHeight / 2;
      points = [
        [right, fromMiddle],
        [middle, fromMiddle],
        [middle, toMiddle],
        [to.x, toMiddle],
      ];
    } else {
      const edge = down ? from.y + barHeight : from.y;
      const branch = to.x - 14;
      points =
        branch >= from.x + 8
          ? [
              [Math.min(branch, right - 6), edge],
              [Math.min(branch, right - 6), toMiddle],
              [to.x, toMiddle],
            ]
          : // No room to come in from the left: drop straight onto the bar.
            [
              [Math.max(from.x, to.x) + 12, edge],
              [Math.max(from.x, to.x) + 12, down ? to.y : to.y + barHeight],
            ];
    }
    return [{ id: handoff.id, reached: handoff.reached, points }];
  });

  const lastTick = Math.ceil((span * 5) / tick);
  return {
    pxPerSec,
    height: axisHeight + swimlane.agents.length * laneHeight + 2,
    ticks: Array.from({ length: lastTick + 1 }, (_, index) => ({
      x: padLeft + index * tick * pxPerSec,
      label: formatSwimlaneOffset(index * tick),
    })),
    bars,
    connectors,
    settledRight: Math.max(
      0,
      ...bars.map((bar) => (bar.step.endMs === null ? 0 : bar.x + bar.width)),
    ),
  };
}

/** What the clock moves: the playhead, the canvas it runs across, and where to pan to follow it. */
export function agentSwimlanePlayhead(
  layout: Pick<AgentSwimlaneLayout, "pxPerSec" | "settledRight">,
  input: {
    readonly elapsedMs: number;
    readonly viewportWidth: number;
    readonly running: boolean;
  },
): { readonly x: number; readonly canvasWidth: number; readonly scrollX: number } {
  const x = AGENT_SWIMLANE_GEOMETRY.padLeft + (input.elapsedMs / 1000) * layout.pxPerSec;
  const canvasWidth = Math.max(
    input.viewportWidth,
    layout.settledRight + 24,
    x + (input.running ? Math.max(input.viewportWidth * 0.38, 116) : 24),
  );
  return {
    x,
    canvasWidth,
    scrollX: Math.min(
      Math.max(0, x - input.viewportWidth * 0.62),
      canvasWidth - input.viewportWidth,
    ),
  };
}

/** An open bar runs a little past the playhead, muted there, to read as unfinished. */
export function agentSwimlaneOpenBarWidth(barX: number, playheadX: number): number {
  return Math.max(AGENT_SWIMLANE_GEOMETRY.minBarWidth, playheadX - barX + 24);
}

/** An SVG path through `points` with rounded corners. */
export function agentSwimlaneConnectorPath(points: AgentSwimlaneConnector["points"]): string {
  const [first, ...rest] = points;
  if (first === undefined) return "";
  let path = `M ${first[0]} ${first[1]}`;
  rest.forEach(([x, y], index) => {
    const next = rest[index + 1];
    if (next === undefined) {
      path += ` L ${x} ${y}`;
      return;
    }
    const [fromX, fromY] = points[index]!;
    const radius = Math.min(
      AGENT_SWIMLANE_GEOMETRY.cornerRadius,
      Math.hypot(x - fromX, y - fromY) / 2,
      Math.hypot(next[0] - x, next[1] - y),
    );
    const before = [x - Math.sign(x - fromX) * radius, y - Math.sign(y - fromY) * radius];
    const after = [x + Math.sign(next[0] - x) * radius, y + Math.sign(next[1] - y) * radius];
    path += ` L ${before[0]} ${before[1]} Q ${x} ${y} ${after[0]} ${after[1]}`;
  });
  return path;
}

/** `threadKey`s whose card the user hid. Kept for the session; the Agents overview shows it again. */
export const hiddenAgentSwimlanesAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);

export function withAgentSwimlaneHidden(
  hidden: ReadonlySet<string>,
  key: string,
  hide: boolean,
): ReadonlySet<string> {
  const next = new Set(hidden);
  if (hide) next.add(key);
  else next.delete(key);
  return next;
}
