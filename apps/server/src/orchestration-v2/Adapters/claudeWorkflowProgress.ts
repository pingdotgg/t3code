import type {
  OrchestrationV2SubagentWorkflow,
  OrchestrationV2WorkflowAgent,
  OrchestrationV2WorkflowPhase,
  OrchestrationV2WorkflowRunHandles,
} from "@t3tools/contracts";

import { field, text } from "../unknownField.ts";

export const CLAUDE_WORKFLOW_TASK_TYPE = "local_workflow";

export function hasClaudeWorkflowSnapshot(
  message: unknown,
): message is { readonly workflow_progress: ReadonlyArray<unknown> } {
  const entries = field(message, "workflow_progress");
  return Array.isArray(entries) && entries.length > 0;
}

const AGENT_STATES: Record<string, OrchestrationV2WorkflowAgent["state"] | undefined> = {
  queued: "queued",
  start: "running",
  // From the member's first tool call on.
  progress: "running",
  done: "completed",
  error: "failed",
};

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  const milliseconds = count(value);
  return milliseconds !== undefined && milliseconds <= 8_640_000_000_000_000
    ? milliseconds
    : undefined;
}

function preview(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optional<T>(key: string, value: T | undefined): Record<string, T> {
  return value === undefined ? {} : ({ [key]: value } as Record<string, T>);
}

function parsePhase(entry: unknown): OrchestrationV2WorkflowPhase | null {
  const index = count(field(entry, "index"));
  const title = text(field(entry, "title"));
  return index === undefined || title === undefined ? null : { index, title };
}

function parseAgent(entry: unknown): OrchestrationV2WorkflowAgent | null {
  const index = count(field(entry, "index"));
  const label = text(field(entry, "label"));
  if (index === undefined || label === undefined) return null;
  const reportedState = text(field(entry, "state")) ?? "";
  const startedAt = timestamp(field(entry, "startedAt"));
  // Claude marks members `start` when scheduled; they only run once a concurrency slot sets startedAt.
  const state =
    reportedState === "start" && startedAt === undefined
      ? "queued"
      : Object.hasOwn(AGENT_STATES, reportedState)
        ? (AGENT_STATES[reportedState] ?? "running")
        : "running";
  return {
    index,
    label,
    state,
    // A member the run's stop ended reports `error` too; only this reason tells them apart.
    ...optional(
      "stopped",
      state === "failed" && field(entry, "endedWithRun") === "stopped" ? true : undefined,
    ),
    ...optional("cached", field(entry, "cached") === true ? true : undefined),
    ...optional("agentId", text(field(entry, "agentId"))),
    ...optional("phaseIndex", count(field(entry, "phaseIndex"))),
    ...optional("phaseTitle", text(field(entry, "phaseTitle"))),
    ...optional("model", text(field(entry, "model"))),
    ...optional("attempt", count(field(entry, "attempt"))),
    ...optional("totalTokens", count(field(entry, "tokens"))),
    ...optional("toolCalls", count(field(entry, "toolCalls"))),
    ...optional("durationMs", count(field(entry, "durationMs"))),
    ...optional("queuedAt", timestamp(field(entry, "queuedAt"))),
    ...optional("startedAt", startedAt),
    // Execution duration excludes startup waits. `lastProgressAt` is the last progress tick, the nearest
    // end instant Claude reports: a stopped member can keep the tick it started with.
    ...optional(
      "completedAt",
      state === "completed" || state === "failed"
        ? timestamp(field(entry, "lastProgressAt"))
        : undefined,
    ),
    ...optional("prompt", preview(field(entry, "promptPreview"))),
    ...optional("result", preview(field(entry, "resultPreview"))),
  };
}

/** The background-launch ACK is the only frame carrying the run's filesystem handles. */
export function parseClaudeWorkflowRunHandles(
  toolUseResult: unknown,
): OrchestrationV2WorkflowRunHandles | undefined {
  if (text(field(toolUseResult, "taskType")) !== CLAUDE_WORKFLOW_TASK_TYPE) return undefined;
  const handles = {
    ...optional("runId", text(field(toolUseResult, "runId"))),
    ...optional("transcriptDir", text(field(toolUseResult, "transcriptDir"))),
    ...optional("scriptPath", text(field(toolUseResult, "scriptPath"))),
  };
  return Object.keys(handles).length === 0 ? undefined : handles;
}

function parseClaudeWorkflowProgress(message: unknown): {
  readonly phases: ReadonlyArray<OrchestrationV2WorkflowPhase>;
  readonly agents: ReadonlyArray<OrchestrationV2WorkflowAgent>;
} | null {
  if (!hasClaudeWorkflowSnapshot(message)) return null;
  const phases: OrchestrationV2WorkflowPhase[] = [];
  const agents: OrchestrationV2WorkflowAgent[] = [];
  for (const entry of message.workflow_progress) {
    const type = text(field(entry, "type"));
    if (type === "workflow_phase") {
      const phase = parsePhase(entry);
      if (phase !== null) phases.push(phase);
    } else if (type === "workflow_agent") {
      const agent = parseAgent(entry);
      if (agent !== null) agents.push(agent);
    }
  }
  return phases.length === 0 && agents.length === 0 ? null : { phases, agents };
}

const attemptKey = (agent: OrchestrationV2WorkflowAgent) => `${agent.index}:${agent.attempt ?? 1}`;

/** The attempts that have failed so far, for `failedBeforeStop`. */
export function failedClaudeWorkflowAttempts(
  workflow: OrchestrationV2SubagentWorkflow,
): ReadonlySet<string> {
  return new Set(
    workflow.agents.flatMap((agent) => (agent.state === "failed" ? [attemptKey(agent)] : [])),
  );
}

/** Returns undefined without workflow evidence; progress frames omit task_type and ordinary subagents also emit usage. */
export function mergeClaudeWorkflowProgress(input: {
  readonly previous: OrchestrationV2SubagentWorkflow | undefined;
  readonly name?: string | undefined;
  readonly runHandles?: OrchestrationV2WorkflowRunHandles | undefined;
  /** Set once a local Stop took effect: the attempts seen failed before it was requested.
   * Claude versions that give no stop reason report the members it ended as plain failures. */
  readonly failedBeforeStop?: ReadonlySet<string> | undefined;
  readonly message: unknown;
}): OrchestrationV2SubagentWorkflow | undefined {
  const { previous } = input;
  const snapshot = parseClaudeWorkflowProgress(input.message);
  if (
    previous === undefined &&
    input.name === undefined &&
    input.runHandles === undefined &&
    snapshot === null
  ) {
    return undefined;
  }
  const reported = field(input.message, "usage");
  const phasesByIndex = new Map(
    (previous?.phases ?? []).map((phase) => [phase.index, phase] as const),
  );
  for (const phase of snapshot?.phases ?? []) phasesByIndex.set(phase.index, phase);
  const agentsByIndex = new Map(
    (previous?.agents ?? []).map((agent) => [agent.index, agent] as const),
  );
  for (const agent of snapshot?.agents ?? []) {
    const prior = agentsByIndex.get(agent.index);
    const attempt = agent.attempt ?? prior?.attempt ?? 1;
    if (prior !== undefined && attempt < (prior.attempt ?? 1)) continue;
    const restarted = prior !== undefined && attempt > (prior.attempt ?? 1);
    const regressed =
      !restarted &&
      (((prior?.state === "completed" || prior?.state === "failed") &&
        agent.state !== prior.state) ||
        (prior?.state === "running" && agent.state === "queued"));
    const { stopped: _reported, ...merged } = regressed
      ? { ...agent, ...prior }
      : {
          ...(restarted
            ? {
                ...optional("phaseIndex", prior.phaseIndex),
                ...optional("phaseTitle", prior.phaseTitle),
              }
            : prior),
          ...agent,
        };
    // Claude's own reason counts from the frame that carries it, with or without a local Stop.
    const stopped =
      merged.state === "failed" &&
      (agent.stopped === true || (!restarted && prior?.stopped === true));
    agentsByIndex.set(agent.index, stopped ? { ...merged, stopped } : merged);
  }
  // A Stop that took effect ended every attempt first seen failed after its request, on any frame.
  // Arrival decides, not `completedAt`: a member the Stop ended can report a tick from before it.
  for (const member of agentsByIndex.values()) {
    if (
      member.state === "failed" &&
      member.stopped !== true &&
      input.failedBeforeStop?.has(attemptKey(member)) === false
    ) {
      agentsByIndex.set(member.index, { ...member, stopped: true });
    }
  }
  const runHandles =
    input.runHandles === undefined
      ? previous?.runHandles
      : { ...previous?.runHandles, ...input.runHandles };
  return {
    ...optional("name", input.name ?? previous?.name),
    ...optional("runHandles", runHandles),
    phases: Array.from(phasesByIndex.values()).sort((left, right) => left.index - right.index),
    agents: Array.from(agentsByIndex.values()).sort((left, right) => left.index - right.index),
    ...optional("totalTokens", count(field(reported, "total_tokens")) ?? previous?.totalTokens),
    ...optional("toolCalls", count(field(reported, "tool_uses")) ?? previous?.toolCalls),
    ...optional("durationMs", count(field(reported, "duration_ms")) ?? previous?.durationMs),
  };
}

/** Names one attempt of a member. A restart, a new agent id, or a new start time is another one. */
export const claudeWorkflowMemberRun = (member: {
  readonly attempt?: number | undefined;
  readonly agentId?: string | undefined;
  readonly startedAt?: number | undefined;
}) => `${member.attempt ?? 1}:${member.agentId}:${member.startedAt}`;

/**
 * The attempt of each member, by index, that a frame reported as `start` or `progress` with a start
 * time and an agent id; a missing or unfamiliar state only displays as running. A member keeps its
 * entry while the merged workflow shows that same attempt running and no frame of that attempt
 * names a state Claude is not known to send, so a start never passes to its replacement.
 */
export function startedClaudeWorkflowRuns(input: {
  readonly previous: ReadonlyMap<number, string> | undefined;
  readonly workflow: OrchestrationV2SubagentWorkflow | undefined;
  readonly message: unknown;
}): ReadonlyMap<number, string> {
  const { previous, workflow, message } = input;
  // Each member's last entry in the frame: the run it started, or the attempt whose state is
  // unfamiliar. An entry that names no attempt speaks for the one the member is on.
  const reported = new Map<
    number,
    { readonly run: string } | { readonly attempt: number | undefined }
  >();
  for (const entry of hasClaudeWorkflowSnapshot(message) ? message.workflow_progress : []) {
    const agent = text(field(entry, "type")) === "workflow_agent" ? parseAgent(entry) : null;
    if (agent === null) continue;
    const reportedState = field(entry, "state");
    const state =
      typeof reportedState === "string" && Object.hasOwn(AGENT_STATES, reportedState)
        ? AGENT_STATES[reportedState]
        : undefined;
    // Claude throttles snapshots, so the first one that names a member can already say `progress`.
    if (state === "running") {
      // An answer reused from an earlier run is reported as a member, but nothing runs for it.
      if (agent.cached === true || agent.agentId === undefined || agent.startedAt === undefined) {
        continue;
      }
      // A start that names no attempt is the first one, never the attempt the member is on now.
      reported.set(agent.index, { run: claudeWorkflowMemberRun(agent) });
    } else if (state === undefined && reportedState !== undefined) {
      reported.set(agent.index, { attempt: agent.attempt });
    }
  }
  const started = new Map<number, string>();
  for (const member of workflow?.agents ?? []) {
    if (member.state !== "running") continue;
    const run = claudeWorkflowMemberRun(member);
    const latest = reported.get(member.index);
    const startedNow = latest !== undefined && "run" in latest && latest.run === run;
    // A frame of an earlier attempt cannot end the start of this one.
    const ended =
      latest !== undefined &&
      !("run" in latest) &&
      (latest.attempt === undefined || latest.attempt >= (member.attempt ?? 1));
    if (startedNow || (previous?.get(member.index) === run && !ended)) {
      started.set(member.index, run);
    }
  }
  return started;
}
