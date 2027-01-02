import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";

import type { ThreadRow, WorkEntry } from "../../domain/thread/timeline.ts";

/** apps/web MessagesTimeline.logic INLINE_AGENT_LIMIT: a turn lists this many agents in place. */
export const INLINE_AGENT_LIMIT = 3;

export const AgentRequest = Schema.Literals(["approval", "user_input"]);
export type AgentRequest = typeof AgentRequest.Type;

/** What a subagent row shows of its agents: the ones its turn folds away, and the list's toggle. */
export const SubagentRowView = Schema.Struct({
  hidden: Schema.Array(Schema.String),
  /** Agents waiting on the user, by member id: they never fold away. */
  requests: Schema.Record(Schema.String, AgentRequest),
  disclosure: Schema.optional(
    Schema.Struct({ groupId: Schema.String, count: Schema.Number, expanded: Schema.Boolean }),
  ),
});
export type SubagentRowView = typeof SubagentRowView.Type;

/** The running turn's work disclosure, stored as collapsed, as apps/web's `collapsed-work:`. */
export const workDisclosureId = (workingRowId: string) =>
  `collapsed-work:${workingRowId.replace(/^working:/, "")}`;

/** apps/web WorkDisclosure's count of a folded turn's running agents. */
export const activeAgentsLabel = (m: M, count: number) =>
  m(
    msg`${plural({ count }, { one: gtPart`${{ count }} active agent`, other: gtPart`${{ count }} active agents` })}`,
  );

export const agentListId = (runId: string) => `agents:${runId}`;

export interface AgentLayout {
  readonly subagents: ReadonlyMap<string, SubagentRowView>;
  /** Rows the running turn's folded work hides. */
  readonly hiddenRows: ReadonlySet<string>;
  /** The running turn's Working row, when its work is folded. */
  readonly collapsedWorking: string | null;
  /** Work groups the folded Working row keeps, drawn with the entries it keeps alone. */
  readonly failedOnly: ReadonlyMap<string, ThreadRow>;
}

const EMPTY_LAYOUT: AgentLayout = {
  subagents: new Map(),
  hiddenRows: new Set(),
  collapsedWorking: null,
  failedOnly: new Map(),
};

type WorkGroupRow = Extract<ThreadRow, { _tag: "WorkGroup" }>;
const failedOnlyCache = new WeakMap<WorkGroupRow, WorkGroupRow>();

/**
 * apps/web's folded turn keeps a tool failure in view, and what it shows as the final answer
 * (workShownAsFinalAnswerOnly): an error, an answered question, a compaction.
 */
const keptWhenFolded = (entry: WorkEntry) =>
  entry.failed ||
  entry.tone === "error" ||
  (entry.itemType === "error" && entry.status !== "completed") ||
  entry.qa.length > 0 ||
  entry.itemType === "compaction";

/** A group with only the entries a folded turn keeps; the row itself when it keeps them all. */
function failedEntriesOf(row: WorkGroupRow): WorkGroupRow {
  if (row.entries.every(keptWhenFolded)) return row;
  const hit = failedOnlyCache.get(row);
  if (hit !== undefined) return hit;
  const failed: WorkGroupRow = {
    ...row,
    entries: row.entries.filter(keptWhenFolded),
    live: false,
  };
  failedOnlyCache.set(row, failed);
  return failed;
}

/** Folds the reader has shut; an attempt fold inside a shut turn fold is shut with it. */
function shutFolds(
  rows: ReadonlyArray<ThreadRow>,
  expanded: Readonly<Record<string, boolean>>,
): ReadonlySet<string> {
  const shut = new Set<string>();
  for (const row of rows) {
    if (row._tag === "TurnFold" && expanded[row.id] !== true) shut.add(row.id);
    if (
      row._tag === "AttemptFold" &&
      (expanded[row.id] !== true || (row.foldId !== null && shut.has(row.foldId)))
    ) {
      shut.add(row.id);
    }
  }
  return shut;
}

const cache = new WeakMap<ReadonlyArray<ThreadRow>, { key: string; layout: AgentLayout }>();

/**
 * apps/web deriveMessagesTimelineRows' agent disclosures: each turn lists its first few agents,
 * running ones first, and a "Show N more" toggle; one that failed, waits or needs the user always
 * shows, and one a shut fold hides doesn't count. The running turn's Working row can fold the
 * turn's work and agents away.
 */
export function agentLayout(
  rows: ReadonlyArray<ThreadRow>,
  expanded: Readonly<Record<string, boolean>>,
  requests: Readonly<Record<string, AgentRequest>>,
): AgentLayout {
  const subagentRows = rows.filter(
    (row): row is Extract<ThreadRow, { _tag: "Subagent" }> => row._tag === "Subagent",
  );
  if (subagentRows.length === 0) return EMPTY_LAYOUT;
  const workingAt = rows.findIndex((row) => row._tag === "Working" && row.agents !== undefined);
  const working = rows[workingAt];
  const collapsedWorking =
    working !== undefined && expanded[workDisclosureId(working.id)] === true ? working.id : null;
  const collapsedRun = collapsedWorking?.replace(/^working:/, "") ?? null;
  const runs = [...new Set(subagentRows.flatMap((row) => (row.runId === null ? [] : [row.runId])))];
  const shut = shutFolds(rows, expanded);
  const folded = (row: Extract<ThreadRow, { _tag: "Subagent" }>) =>
    row.foldId !== null && shut.has(row.foldId);
  const key = JSON.stringify([
    collapsedWorking,
    subagentRows.map(folded),
    runs.map((runId) => expanded[agentListId(runId)] === true),
    requests,
  ]);
  const hit = cache.get(rows);
  if (hit?.key === key) return hit.layout;

  const subagents = new Map<string, SubagentRowView>();
  const hiddenRows = new Set<string>();
  const byRun = new Map<string | null, Array<Extract<ThreadRow, { _tag: "Subagent" }>>>();
  for (const row of subagentRows) byRun.set(row.runId, [...(byRun.get(row.runId) ?? []), row]);
  for (const [runId, runRows] of byRun) {
    const running: Array<string> = [];
    const settled: Array<string> = [];
    const rowRequests = new Map<string, Record<string, AgentRequest>>();
    for (const row of runRows) {
      const attention: Record<string, AgentRequest> = {};
      for (const member of row.members) {
        const request = member.childThreadId === null ? undefined : requests[member.childThreadId];
        if (request !== undefined) attention[member.id] = request;
        if (
          request === undefined &&
          member.status !== "failed" &&
          member.status !== "waiting" &&
          !folded(row)
        ) {
          (isOrchestrationV2WorkActive(member.status) ? running : settled).push(member.id);
        }
      }
      rowRequests.set(row.id, attention);
    }
    const listed = [...running, ...settled];
    const collapsed = runId !== null && runId === collapsedRun;
    const listId = runId === null ? null : agentListId(runId);
    const listExpanded = listId !== null && expanded[listId] === true;
    const count = listed.length - INLINE_AGENT_LIMIT;
    const hidden = new Set(
      collapsed
        ? listed
        : count > 0 && !listExpanded && listId !== null
          ? listed.slice(INLINE_AGENT_LIMIT)
          : [],
    );
    const lastShown = runRows.findLast(
      (row) => !folded(row) && row.members.some((member) => !hidden.has(member.id)),
    );
    for (const row of runRows) {
      const rowHidden = row.members.flatMap((member) => (hidden.has(member.id) ? [member.id] : []));
      if (rowHidden.length === row.members.length) hiddenRows.add(row.id);
      subagents.set(row.id, {
        hidden: rowHidden,
        requests: rowRequests.get(row.id) ?? {},
        ...(!collapsed && count > 0 && listId !== null && row === lastShown
          ? { disclosure: { groupId: listId, count, expanded: listExpanded } }
          : {}),
      });
    }
  }
  const failedOnly = new Map<string, ThreadRow>();
  if (collapsedWorking !== null) {
    // apps/web folds the whole run's work, not only what follows the Working row: from the
    // message that started the run.
    const runStart = rows.findIndex(
      (row) => row._tag === "UserMessage" && row.runId !== null && row.runId === collapsedRun,
    );
    const start = runStart >= 0 && runStart < workingAt ? runStart : workingAt;
    for (const row of rows.slice(start + 1)) {
      if (row._tag === "Thinking") {
        hiddenRows.add(row.id);
      } else if (row._tag === "WorkGroup") {
        const kept = failedEntriesOf(row);
        if (kept.entries.length === 0) hiddenRows.add(row.id);
        else if (kept !== row) failedOnly.set(row.id, kept);
      }
    }
  }
  const layout = { subagents, hiddenRows, collapsedWorking, failedOnly };
  cache.set(rows, { key, layout });
  return layout;
}
