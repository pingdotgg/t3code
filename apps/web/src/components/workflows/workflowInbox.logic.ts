import {
  groupWorkflowRuns,
  listedWorkflowRuns,
  readWorkflowQuestion,
  type WorkflowRunGroups,
  type WorkflowRunNode,
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
  workflowRunInvolves,
  workflowRunNeedsPerson,
  type WorkflowQuestionView,
} from "@t3tools/client-runtime/workflows";
import {
  workflowQuestionKey,
  type EnvironmentId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunSubject,
  type WorkflowRunsSnapshot,
  type WorkflowStep,
} from "@t3tools/contracts";
import { parseUrl } from "@t3tools/shared/url";

/** Timeline grouping hides quick steps, and parallel steps may finish after the question. */
export function workflowQuestionEvidence(steps: ReadonlyArray<WorkflowStep>, askedAt: string) {
  const recent: WorkflowStep[] = [];
  let previous = "";
  for (const step of steps) {
    const { endedAt } = step;
    if (step.status !== "completed" || endedAt === null || endedAt > askedAt) continue;
    if (step.kind === "ask" && endedAt > previous) previous = endedAt;
    if ((step.kind !== "step" && step.kind !== "agent") || (step.result === null && !step.said))
      continue;
    const index = recent.findIndex((other) => endedAt >= (other.endedAt ?? ""));
    recent.splice(index === -1 ? recent.length : index, 0, step);
    if (recent.length > 3) recent.pop();
  }
  return recent.filter((step) => (step.endedAt ?? "") > previous);
}

/** A question open on a run: what a row is decided by. */
export interface WorkflowInboxAsk {
  /** The question's own key, which its draft, answer and progress are kept under. */
  readonly key: string;
  readonly question: WorkflowQuestion;
  readonly view: WorkflowQuestionView;
  /** The question's kind, or "" for one asked without one. */
  readonly kind: string;
}

export const WORKFLOW_INBOX_TIERS = ["approval", "running", "finished"] as const;
export type WorkflowInboxTier = (typeof WORKFLOW_INBOX_TIERS)[number];

export interface WorkflowInboxRow {
  readonly key: string;
  /** The environment the run is on: rows of every connected environment share one list. */
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly run: WorkflowRun | null;
  readonly ask: WorkflowInboxAsk | null;
  readonly item: "issue" | "pr" | "other";
  readonly tier: WorkflowInboxTier;
}

// Run ids are only unique on their own server, so every key names the environment too.
const workflowInboxAsk = (
  environmentId: EnvironmentId,
  question: WorkflowQuestion,
): WorkflowInboxAsk => ({
  key: `${environmentId}/${workflowQuestionKey(question)}`,
  question,
  view: readWorkflowQuestion(question),
  kind: question.kind ?? "",
});

const itemOf = (run: WorkflowRun | null): WorkflowInboxRow["item"] => {
  const subject = run?.subject;
  if (subject === undefined) return "other";
  if (subject.kind === "pullRequest") return "pr";
  if (subject.kind === "issue") return "issue";
  const path = subject.url === null ? "" : (parseUrl(subject.url)?.pathname ?? "");
  if (/\/pulls?\/\d+/.test(path)) return "pr";
  if (/\/issues\/\d+/.test(path)) return "issue";
  return "other";
};

/** The kind a manually paused run files under in the kind filter; no ask kind has a colon. */
export const WORKFLOW_INBOX_PAUSED_KIND = ":paused";

export const workflowInboxRowKind = (row: WorkflowInboxRow) =>
  row.ask?.kind ?? WORKFLOW_INBOX_PAUSED_KIND;

/** Paused until a person resumes it (excludes auto-retrying runs). */
export const isWorkflowRunHeld = (run: Pick<WorkflowRun, "status" | "resumesAt">) =>
  run.status === "paused" && run.resumesAt === null;

/** Needs you: every open question, then every run paused until a person resumes it. */
export function workflowInboxRows(
  environmentId: EnvironmentId,
  snapshot: WorkflowRunsSnapshot,
): ReadonlyArray<WorkflowInboxRow> {
  const runs = new Map(snapshot.runs.map((run) => [run.runId, run]));
  const asking = new Set(snapshot.questions.map((question) => question.runId));
  const questions = snapshot.questions.map((question) => {
    const run = runs.get(question.runId) ?? null;
    const ask = workflowInboxAsk(environmentId, question);
    return {
      key: ask.key,
      environmentId,
      runId: question.runId,
      run,
      ask,
      item: itemOf(run),
      tier: ask.view.choices.length > 0 ? ("approval" as const) : ("running" as const),
    };
  });
  const held = snapshot.runs
    .filter((run) => isWorkflowRunHeld(run) && !asking.has(run.runId))
    .map((run) => ({
      key: `paused:${environmentId}/${run.runId}`,
      environmentId,
      runId: run.runId,
      run,
      ask: null,
      item: itemOf(run),
      tier: "running" as const,
    }));
  return [...questions, ...held];
}

/** Since when a row has waited: its question's asking, else its run's last change. */
const waitingSince = (row: WorkflowInboxRow) =>
  row.ask?.question.askedAt ?? row.run?.updatedAt ?? "";

export interface WorkflowInboxNode {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
}

export interface WorkflowInboxSource {
  readonly environmentId: EnvironmentId;
  readonly groups: WorkflowRunGroups;
}

/** Each environment's runs grouped on their own, since a run only invokes runs of its server. */
export function workflowInboxSources(
  snapshots: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: WorkflowRunsSnapshot;
  }>,
): ReadonlyArray<WorkflowInboxSource> {
  return snapshots.map(({ environmentId, snapshot }) => ({
    environmentId,
    groups: groupWorkflowRuns(
      snapshot.workflows,
      listedWorkflowRuns(snapshot.runs, true).runs,
      snapshot.questions,
    ),
  }));
}

/** Keep invoked runs with their parent, even when a child is waiting on a decision. */
export function workflowInboxAllRuns(
  sources: ReadonlyArray<WorkflowInboxSource>,
): ReadonlyArray<WorkflowInboxNode> {
  return sources.flatMap(({ environmentId, groups }) =>
    [
      ...groups.needsYou,
      ...groups.workflows.flatMap((section) => [...section.active, ...section.finished]),
    ].map((node) => ({ environmentId, node })),
  );
}

export const workflowInboxRunKey = (environmentId: EnvironmentId, runId: string) =>
  `run:${environmentId}/${runId}`;

function questionsOf(node: WorkflowRunNode): readonly WorkflowQuestion[] {
  return node.children.length === 0
    ? node.questions
    : [...node.questions, ...node.children.flatMap(questionsOf)];
}

// Each open question needs its own key, even when parallel branches share one parent run.
export function workflowInboxRunRows(
  nodes: ReadonlyArray<WorkflowInboxNode>,
): ReadonlyArray<WorkflowInboxRow> {
  return nodes.flatMap<WorkflowInboxRow>(({ environmentId, node }) => {
    const run = node.run;
    const base = { environmentId, runId: run.runId, run, item: itemOf(run) };
    const questions = questionsOf(node);
    if (questions.length === 0) {
      return [
        {
          ...base,
          key: workflowInboxRunKey(environmentId, run.runId),
          tier: run.endedAt === null ? "running" : "finished",
          ask: null,
        },
      ];
    }
    return questions.map((question) => {
      const ask = workflowInboxAsk(environmentId, question);
      return {
        ...base,
        key: ask.key,
        tier: ask.view.choices.length > 0 ? "approval" : "running",
        ask,
      };
    });
  });
}

const matchesText = (row: WorkflowInboxRow, text: string) => {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    row.ask?.view.title ?? "",
    row.run?.title ?? "",
    row.run?.workflow ?? "",
    row.run?.subject === undefined ? "" : workflowReferenceLabel(row.run.subject),
    row.run?.subject?.title ?? "",
    ...(row.run?.tags ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
};

/** All runs' Status filter. Skipped runs show only when it asks for them. */
export type WorkflowRunsStatus = "all" | WorkflowInboxTier | "waiting" | "paused" | "skipped";
export type WorkflowRunsSort = "priority" | "newest" | "oldest";

/** All runs' filter; null for every workflow, tag or environment. */
export interface WorkflowRunsFilter {
  readonly text: string;
  readonly status: WorkflowRunsStatus;
  readonly kind: string | null;
  readonly workflow: string | null;
  readonly tag: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly sort: WorkflowRunsSort;
}

export const WORKFLOW_RUNS_FILTER: WorkflowRunsFilter = {
  text: "",
  status: "all",
  kind: null,
  workflow: null,
  tag: null,
  environmentId: null,
  sort: "priority",
};

const someRun = (node: WorkflowRunNode, test: (run: WorkflowRun) => boolean): boolean =>
  test(node.run) || node.children.some((child) => someRun(child, test));

/** Every tag on these runs or the runs they invoked, sorted. */
export function workflowInboxTags(nodes: ReadonlyArray<WorkflowInboxNode>): ReadonlyArray<string> {
  const tags = new Set<string>();
  const collect = (node: WorkflowRunNode) => {
    for (const tag of node.run.tags ?? []) tags.add(tag);
    node.children.forEach(collect);
  };
  for (const { node } of nodes) collect(node);
  return [...tags].toSorted((left, right) => left.localeCompare(right));
}

/** Keep approvals oldest first even when newer runs have been active more recently. */
export function workflowInboxRunList(
  nodes: ReadonlyArray<WorkflowInboxNode>,
  filter: WorkflowRunsFilter,
  unlisted: ReadonlyArray<WorkflowInboxRow> = [],
): ReadonlyArray<WorkflowInboxRow> {
  const { workflow, tag, environmentId, status, kind } = filter;
  const kept = nodes.filter(
    (entry) =>
      (status === "skipped") === (entry.node.run.status === "skipped") &&
      (status !== "paused" || someRun(entry.node, (run) => run.status === "paused")) &&
      (status !== "waiting" || workflowRunNeedsPerson(entry.node)) &&
      (workflow === null || workflowRunInvolves(entry.node, workflow)) &&
      (tag === null || someRun(entry.node, (run) => run.tags?.includes(tag) === true)) &&
      (environmentId === null || entry.environmentId === environmentId),
  );
  const startedAt = (row: WorkflowInboxRow) => row.run?.startedAt ?? "";
  const order = (left: WorkflowInboxRow, right: WorkflowInboxRow) => {
    if (filter.sort === "newest") return startedAt(right).localeCompare(startedAt(left));
    if (filter.sort === "oldest") return startedAt(left).localeCompare(startedAt(right));
    if (left.tier === "approval") return waitingSince(left).localeCompare(waitingSince(right));
    return (right.run?.updatedAt ?? "").localeCompare(left.run?.updatedAt ?? "");
  };
  const rows = [...workflowInboxRunRows(kept)];
  if (workflow === null && tag === null && status !== "paused" && status !== "skipped") {
    rows.push(
      ...unlisted.filter((row) => environmentId === null || row.environmentId === environmentId),
    );
  }
  const matches = (row: WorkflowInboxRow) =>
    (kind === null ||
      (kind === WORKFLOW_INBOX_PAUSED_KIND
        ? row.run !== null && isWorkflowRunHeld(row.run)
        : row.ask?.kind === kind)) &&
    matchesText(row, filter.text);
  const tiers = WORKFLOW_INBOX_TIERS.filter(
    (tier) =>
      (status !== "approval" && status !== "running" && status !== "finished") || tier === status,
  );
  return tiers.flatMap((tier) =>
    rows
      .filter((row) => row.tier === tier && matches(row))
      .toSorted((left, right) => order(left, right) || left.key.localeCompare(right.key)),
  );
}

/**
 * Where the selection goes once `from` is resolved: the next open row after it in the queue as
 * shown, else the nearest open one before it, else nowhere (the queue is clear).
 */
export function workflowInboxNext(
  queue: ReadonlyArray<WorkflowInboxRow>,
  from: string,
  isOpen: (key: string) => boolean,
): string | null {
  const at = queue.findIndex((row) => row.key === from);
  if (at === -1) return queue.find((row) => isOpen(row.key))?.key ?? null;
  const after = queue.slice(at + 1).find((row) => isOpen(row.key));
  if (after !== undefined) return after.key;
  return queue.slice(0, at).findLast((row) => isOpen(row.key))?.key ?? null;
}

/** The open row `step` rows away from `from`, skipping answered ones; stays put at either end. */
export function workflowInboxStep(
  queue: ReadonlyArray<WorkflowInboxRow>,
  from: string | null,
  step: 1 | -1,
  isOpen: (key: string) => boolean,
): string | null {
  const openRows = queue.filter((row) => isOpen(row.key) || row.key === from);
  if (openRows.length === 0) return null;
  const at = from === null ? -1 : openRows.findIndex((row) => row.key === from);
  if (at === -1) return (step === 1 ? openRows[0] : openRows.at(-1))?.key ?? null;
  const next = Math.min(openRows.length - 1, Math.max(0, at + step));
  return openRows[next]?.key ?? null;
}

/** What a question links to: what opens beside the queue, and what only opens on the web. */
export interface WorkflowInboxLinks {
  /** Issues, pull requests and agent threads the app's own views open; the run's subject first. */
  readonly inApp: ReadonlyArray<WorkflowRunSubject>;
  readonly external: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

const opensInApp = (reference: WorkflowRunSubject) =>
  workflowReferenceIssue(reference) !== null ||
  workflowReferencePullRequest(reference) !== null ||
  workflowReferenceThreadId(reference) !== null;

export function workflowInboxLinks(
  row: WorkflowInboxRow,
  references: ReadonlyArray<WorkflowRunSubject>,
): WorkflowInboxLinks {
  const seen = new Set<string>();
  const all = [...(row.run?.subject === undefined ? [] : [row.run.subject]), ...references].filter(
    (reference) => {
      const key = `${reference.kind}:${reference.key}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  );
  const inApp = all.filter(opensInApp);
  const covered = new Set(
    inApp.flatMap((reference) => (reference.url === null ? [] : [reference.url])),
  );
  const external: Array<{ readonly label: string; readonly url: string }> = [];
  const addExternal = (label: string, url: string) => {
    if (covered.has(url)) return;
    covered.add(url);
    external.push({ label, url });
  };
  for (const reference of all) {
    if (!opensInApp(reference) && reference.url !== null) {
      addExternal(workflowReferenceLabel(reference), reference.url);
    }
  }
  for (const link of row.ask?.view.links ?? []) addExternal(link.label, link.url);
  return { inApp, external };
}

/** What Resume resumes for a run: itself, or a run it invoked, while paused until resumed. */
export function workflowInboxHeldRun(node: WorkflowRunNode): WorkflowRunNode | null {
  if (isWorkflowRunHeld(node.run)) return node;
  for (const child of node.children) {
    const held = workflowInboxHeldRun(child);
    if (held !== null) return held;
  }
  return null;
}

const normalizeToken = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Strips leading run-status prefixes, exact duplicate workflow-name prefixes, and compacts raw
 * GitHub/GitLab PR URLs so titles stay concise across any user workflow.
 */
export function cleanRunTitle(raw: string, workflowName?: string): string {
  let title = raw.replace(
    /https?:\/\/(?:github\.com|gitlab\.com)\/[^/\s]+\/[^/\s]+\/(?:pull|pulls|merge_requests)\/(\d+)(?:[^\s]*)?/gi,
    "PR #$1",
  );
  title = title.replace(/^(?:Waiting|Finished|Paused|Running|Completed)\s*[·:—-]\s*/i, "");
  if (workflowName) {
    const normalizedWorkflow = normalizeToken(workflowName);
    const trailingWorkflowPart = normalizeToken(workflowName.split(/[-_]/).at(-1) ?? "");
    const match = title.match(/^([^·:—-]+?)\s*[·:—-]\s*(.+)$/);
    if (match?.[1] && match[2]) {
      const prefixToken = normalizeToken(match[1]);
      if (
        prefixToken.length >= 3 &&
        (prefixToken === normalizedWorkflow || prefixToken === trailingWorkflowPart)
      ) {
        title = match[2];
      }
    }
  }
  return title.trim() || raw;
}

/** Formats internal pool step ids and deduplicates repeated path segments in a step name. */
export function cleanStepName(raw: string, formatPool?: (pool: string) => string): string {
  const formatSegment = (segment: string) => {
    const poolMatch = segment.match(/^@pool:([^#]+?)(?:#\d+)?$/);
    return poolMatch?.[1] ? (formatPool ? formatPool(poolMatch[1]) : poolMatch[1]) : segment;
  };
  const parts = raw
    .split(/\s*·\s*/)
    .map((part) => formatSegment(part.trim()))
    .filter((part) => part.length > 0);
  if (parts.length <= 1) return parts[0] ?? raw;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(part);
  }
  return deduped.join(" · ");
}

/** Strips leading `·`-delimited path segments already shown on the previous timeline row. */
export function relativeStepName(
  name: string,
  previousName: string | null,
  formatPool?: (pool: string) => string,
): string {
  const cleaned = cleanStepName(name, formatPool);
  if (previousName === null) return cleaned;
  const currentParts = cleaned.split(" · ");
  const previousParts = cleanStepName(previousName, formatPool).split(" · ");
  if (currentParts.length <= 1) return cleaned;
  let shared = 0;
  while (
    shared < currentParts.length - 1 &&
    shared < previousParts.length &&
    currentParts[shared]?.toLowerCase() === previousParts[shared]?.toLowerCase()
  ) {
    shared += 1;
  }
  return shared > 0 ? currentParts.slice(shared).join(" · ") : cleaned;
}

/** The concise trailing segment of a step name for compact sidebar status lines. */
export function lastStepSegment(raw: string, formatPool?: (pool: string) => string): string {
  const cleaned = cleanStepName(raw, formatPool);
  const parts = cleaned.split(" · ");
  return parts.at(-1) ?? cleaned;
}
