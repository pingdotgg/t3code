import type { OrchestrationV2TurnItemStatus } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, type M } from "gt-i18n";
import { searchThreadAgents, type AgentNode } from "./state/subagentDisplay.ts";
import {
  deriveThreadSubagentsOverview,
  normalizeSubagentStatus,
  type ThreadSubagentsOverview,
} from "./state/threadSubagents.ts";

const headings = {
  running: msg("In progress"),
  waiting: msg("Needs attention"),
  idle: msg("Idle"),
  done: msg("Completed"),
};

type Bucket = keyof typeof headings;

interface Agent {
  readonly status: string;
  readonly parked?: boolean;
  readonly displayStatus?: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc | null;
}

function bucketFor(agent: Agent): Bucket {
  const status = agent.displayStatus ?? normalizeSubagentStatus(agent.status);
  if (agent.parked && status === "idle") return "waiting";
  switch (status) {
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "pending":
    case "idle":
      return "idle";
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return "done";
  }
}

function recency(agent: Agent, bucket: Bucket) {
  const date = (bucket === "done" ? agent.completedAt : agent.startedAt) ?? agent.updatedAt;
  return date === null ? 0 : DateTime.toEpochMillis(date);
}

export function summarizeThreadSubagents<T extends Agent>(agents: readonly T[]) {
  const buckets: Record<Bucket, T[]> = { running: [], waiting: [], idle: [], done: [] };
  for (const agent of agents) buckets[bucketFor(agent)].push(agent);
  const sections = (Object.keys(headings) as Bucket[]).flatMap((key) => {
    const rows = buckets[key];
    if (!rows.length) return [];
    rows.sort((a, b) => recency(b, key) - recency(a, key));
    return [{ key, title: headings[key], rows }];
  });
  return {
    sections,
    runningCount: buckets.running.length,
    waitingCount: buckets.waiting.length,
    idleCount: buckets.idle.length,
    doneCount: buckets.done.length,
    totalCount: agents.length,
  };
}

export type ThreadAgentCounts = Omit<ReturnType<typeof summarizeThreadSubagents>, "sections">;

function allRows(overview: ThreadSubagentsOverview) {
  return overview.workflowMemberDescendants.size === 0
    ? overview.rows
    : [...overview.rows, ...Array.from(overview.workflowMemberDescendants.values()).flat()];
}

export function threadAgentCounts(
  input: Parameters<typeof deriveThreadSubagentsOverview>[0],
  runningHint = 0,
): ThreadAgentCounts | null {
  if (!input.projection?.subagents.length && !input.shells.length && !runningHint) return null;
  const rows = allRows(deriveThreadSubagentsOverview(input));
  if (!rows.length && !runningHint) return null;
  const counts = {
    runningCount: 0,
    waitingCount: 0,
    idleCount: 0,
    doneCount: 0,
    totalCount: rows.length,
  };
  for (const row of rows) counts[`${bucketFor(row)}Count`] += 1;
  // A shell can announce work before the parent's projection arrives.
  if (!rows.length) counts.totalCount = counts.runningCount = runningHint;
  return counts;
}

export function threadAgentLabel({ totalCount: count }: ThreadAgentCounts, resolve: M) {
  return resolve(
    msg`${plural({ count }, { one: part`${{ count }} agent`, other: part`${{ count }} agents` })}`,
  );
}

export function threadAgentStatus(counts: ThreadAgentCounts, resolve: M) {
  return [
    counts.waitingCount && resolve(msg`${{ count: counts.waitingCount }} waiting`),
    counts.runningCount && resolve(msg`${{ count: counts.runningCount }} running`),
    counts.idleCount && resolve(msg`${{ count: counts.idleCount }} idle`),
    counts.doneCount && resolve(msg`${{ count: counts.doneCount }} done`),
  ]
    .filter(Boolean)
    .join(" · ");
}

// Search before grouping so a matching workflow phase stays open. Descendants have
// their own status and must stay reachable even when their parent is collapsed.
export function groupThreadAgents(overview: ThreadSubagentsOverview, query = "") {
  const visible = new Map<string, string | undefined>();
  function visit(node: AgentNode) {
    visible.set(node.row.key, node.matchingPhase);
    node.children.forEach(visit);
  }
  const searching = query.trim() !== "";
  if (searching) {
    searchThreadAgents(overview, query).forEach(visit);
    for (const rows of overview.workflowMemberDescendants.values()) {
      searchThreadAgents({ ...overview, rows }, query).forEach(visit);
    }
  }
  const rows = allRows(overview);
  const summary = summarizeThreadSubagents(
    searching ? rows.filter((row) => visible.has(row.key)) : rows,
  );
  const items = summary.sections.flatMap((section) => [
    {
      kind: "heading" as const,
      key: section.key,
      title: section.title,
      count: section.rows.length,
    },
    ...section.rows.map((row, index) => ({
      kind: "agent" as const,
      key: row.key,
      row,
      matchingPhase: visible.get(row.key),
      firstInCard: section.rows[index - 1]?.workflowGroup !== null,
      lastInCard: section.rows[index + 1]?.workflowGroup !== null,
      gapBefore:
        index > 0 &&
        (row.workflowGroup !== null || section.rows[index - 1]?.workflowGroup !== null),
    })),
  ]);
  return { ...summary, items };
}
