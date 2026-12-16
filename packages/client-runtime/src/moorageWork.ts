import type {
  MoorageWorkActor,
  MoorageWorkGoal,
  MoorageWorkItem,
  MoorageWorkList,
  MoorageWorkMilestone,
  MoorageWorkRead,
  MoorageWorkSummary,
  MoorageWorkThreadTie,
} from "@t3tools/contracts";

import type {
  Goal,
  Milestone,
  RequirementLinks,
  WorkEvent,
  WorkRecord,
  WorkRow,
  WorkTask,
} from "./moorageSampleWork.ts";

const HOUR = 60 * 60 * 1000;

/** The pages show these kinds as rows; Tasks show under their Story or Bug. */
const LISTED = new Set(["epic", "feature", "story", "bug"]);

const hoursSince = (at: number, now: number) => Math.max(0, Math.round((now - at) / HOUR));

/** Who did it, as the pages name them: "You" for this server's own person. */
const actorName = (actor: MoorageWorkActor) => actor.name ?? "You";

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .filter((line) => line !== "");

const pullRequestNumber = (url: string) => Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);

/** A row of the list: what the summary says, and the text of the item once it was read whole. */
function workRowOf(
  summary: MoorageWorkSummary,
  byNumber: ReadonlyMap<number, MoorageWorkSummary>,
  now: number,
  /** Its own ties. */
  threads: ReadonlyArray<MoorageWorkThreadTie> = [],
): WorkRow {
  const parent = summary.parent === null ? undefined : byNumber.get(summary.parent);
  return {
    number: summary.number,
    kind: summary.kind as WorkRow["kind"],
    title: summary.title,
    state: summary.state as WorkRow["state"],
    stateLabel: STATE_LABEL[summary.state] ?? summary.state,
    area: summary.area ?? "",
    priority: summary.priority,
    size: summary.size,
    hoursAgo: hoursSince(summary.updatedAt, now),
    detail: null,
    record: {
      ...(parent?.kind === "feature" ? { feature: parent.number } : {}),
      ...(parent?.kind === "epic" ? { epic: parent.number } : {}),
      ...(summary.goal === null ? {} : { goal: String(summary.goal) }),
    },
    revision: summary.revision,
    touched: summary.touched,
    ...(threads.length > 0 ? { threads } : {}),
  };
}

const STATE_LABEL: Readonly<Record<string, string>> = {
  proposed: "Proposed",
  accepted: "Ready",
  in_progress: "In progress",
  landed: "Merged",
  on_dev: "On dev",
  released: "Released",
  done: "Done",
  rejected: "Rejected",
};

const TIMELINE_EVENT: Partial<Record<MoorageWorkItem["state"], WorkEvent["kind"]>> = {
  accepted: "accepted",
  in_progress: "started",
  landed: "merged",
  on_dev: "on-dev",
  released: "released",
  done: "done",
  rejected: "rejected",
};

/** Everything that happened to it, in the words the history shows. */
function eventsOf(item: MoorageWorkItem, now: number): ReadonlyArray<WorkEvent> {
  const decided = new Map(item.decisions.map((decision) => [decision.sequence, decision]));
  const events: Array<WorkEvent & { readonly at: number }> = [];
  for (const entry of item.timeline) {
    const kind = entry.from === null ? "filed" : TIMELINE_EVENT[entry.to];
    if (kind === undefined) continue;
    const decision = entry.decision === null ? undefined : decided.get(entry.decision);
    const words = decision?.words ?? entry.why ?? undefined;
    const pullRequest =
      entry.fact?.kind === "pull_request" ? pullRequestNumber(entry.fact.reference) : 0;
    events.push({
      kind,
      at: entry.at,
      hoursAgo: hoursSince(entry.at, now),
      by: actorName(entry.by),
      ...(words ? { words } : {}),
      ...(decision?.way === "work_on_it" ? { byWorkOnIt: true as const } : {}),
      ...(pullRequest > 0 ? { pullRequest } : {}),
    });
  }
  for (const link of item.development) {
    if (link.kind !== "pull_request") continue;
    events.push({
      kind: "pull-request",
      at: link.at,
      hoursAgo: hoursSince(link.at, now),
      by: actorName(link.by),
      pullRequest: pullRequestNumber(link.url),
    });
  }
  for (const note of item.notes)
    events.push({
      kind: "note",
      at: note.at,
      hoursAgo: hoursSince(note.at, now),
      by: actorName(note.by),
      words: note.text,
    });
  return [...events]
    .sort((left, right) => right.at - left.at)
    .map(({ at: _at, ...event }) => event);
}

/** The newest landing of each line that still stands, by the line's place from 1. */
function proofOf(item: MoorageWorkItem): WorkRecord["proof"] {
  const newest = new Map<number, MoorageWorkItem["landings"][number]>();
  for (const landing of item.landings) newest.set(landing.line, landing);
  const proof: Record<number, { readonly kind: "commit"; readonly id: string }> = {};
  item.acceptance.forEach((line, index) => {
    const landing = newest.get(line.id);
    if (landing?.standing === "current") proof[index + 1] = { kind: "commit", id: landing.commit };
  });
  return Object.keys(proof).length === 0 ? undefined : proof;
}

function taskOf(task: MoorageWorkItem, parent: MoorageWorkItem, now: number): WorkTask {
  const finished = task.timeline.findLast((entry) => entry.to === "landed");
  const proved = parent.landings.findLast((landing) => landing.task === task.number);
  const proves = proved && parent.acceptance.findIndex((line) => line.id === proved.line) + 1;
  const note = task.notes.at(-1)?.text;
  return {
    title: task.title,
    state: task.state === "to_do" ? "to-do" : "done",
    ...(task.problem.statement ? { what: task.problem.statement } : {}),
    ...(task.owner ? { who: actorName(task.owner) } : {}),
    ...(finished ? { finishedHoursAgo: hoursSince(finished.at, now) } : {}),
    ...(proves ? { proves } : {}),
    ...(task.state === "dropped" ? { note: "Dropped" } : note ? { note } : {}),
  };
}

/** The whole item as the opened item shows it. */
function fullWorkRow(
  row: WorkRow,
  read: MoorageWorkRead,
  summaries: ReadonlyArray<MoorageWorkSummary>,
  now: number,
): WorkRow {
  const { item, tasks } = read;
  const byNumber = new Map(summaries.map((summary) => [summary.number, summary]));
  const keyOf = (number: number) => {
    const other = byNumber.get(number);
    return other === undefined ? [] : [`${other.project}:${number}`];
  };
  const children = summaries.filter((summary) => summary.parent === item.number);
  const requirementLinks: Record<number, RequirementLinks> = {};
  item.requirements.forEach((requirement, index) => {
    const checkedBy = item.acceptance.flatMap((line, at) =>
      line.covers.includes(requirement.id) ? [at + 1] : [],
    );
    const coveredBy = children.find((child) => child.covers.includes(requirement.id))?.number;
    requirementLinks[index + 1] = {
      ...(checkedBy.length > 0 ? { checkedBy } : {}),
      ...(coveredBy === undefined ? {} : { coveredBy }),
      ...(requirement.deferred ? { later: true } : {}),
    };
  });
  const included = lines(item.scope.included);
  const notIncluded = lines(item.scope.excluded);
  const related = item.links
    .filter((link) => link.type === "related")
    .flatMap((link) => keyOf(link.number));
  const foundIn = item.links.find((link) => link.type === "affects")?.number;
  const pullRequests = item.development
    .filter((link) => link.kind === "pull_request")
    .map((link) => ({
      number: pullRequestNumber(link.url),
      title: link.title ?? "",
      state: link.state === "merged" ? ("merged" as const) : ("open" as const),
      url: link.url,
    }));
  const hasDetail =
    item.problem.statement !== "" ||
    item.problem.expectedOutcome !== "" ||
    item.requirements.length > 0 ||
    item.acceptance.length > 0;
  const record: WorkRecord = {
    ...row.record,
    ...(item.origin ? { ask: { by: actorName(item.createdBy), words: item.origin } } : {}),
    ...(item.impact ? { affects: item.impact } : {}),
    ...(proofOf(item) ? { proof: proofOf(item)! } : {}),
    ...(tasks.length > 0 ? { tasks: tasks.map((task) => taskOf(task, item, now)) } : {}),
    ...(Object.keys(requirementLinks).length > 0 ? { requirementLinks } : {}),
    ...(included.length > 0 ? { included } : {}),
    ...(notIncluded.length > 0 ? { notIncluded } : {}),
    ...(item.approach ? { approach: item.approach } : {}),
    ...(foundIn === undefined ? {} : { foundIn }),
    ...(related.length > 0 ? { related } : {}),
    ...(pullRequests.length > 0 ? { pullRequests } : {}),
    events: eventsOf(item, now),
  };
  return {
    ...row,
    title: item.title,
    detail: hasDetail
      ? {
          purpose: item.problem.expectedOutcome,
          problem: item.problem.statement,
          requirements: item.requirements.map((requirement) => requirement.text),
          acceptance: item.acceptance.map((line) => line.text),
        }
      : null,
    record,
    revision: item.revision,
    item,
  };
}

/** The whole item as a row, from the list it is in and its own read; null when it left the list. */
export function wholeWorkRow(
  read: MoorageWorkRead,
  summaries: ReadonlyArray<MoorageWorkSummary>,
  now: number,
  threads?: ReadonlyArray<MoorageWorkThreadTie>,
): WorkRow | null {
  const byNumber = new Map(summaries.map((summary) => [summary.number, summary]));
  const summary = byNumber.get(read.item.number);
  return summary === undefined
    ? null
    : fullWorkRow(
        workRowOf(
          summary,
          byNumber,
          now,
          threads?.filter((tie) => tie.number === summary.number),
        ),
        read,
        summaries,
        now,
      );
}

const milestoneOf = (milestone: MoorageWorkMilestone): Milestone => ({
  key: String(milestone.number),
  title: milestone.title,
  outcome: milestone.outcome,
  numbers: milestone.members,
  status: milestone.status,
  version: milestone.version,
});

function goalOf(goal: MoorageWorkGoal, now: number): Goal {
  const ago = (at: number) => hoursSince(at, now);
  const measure: Goal["measure"] =
    goal.measure.kind === "number"
      ? {
          ...goal.measure,
          readings: goal.measure.readings.map((reading) => ({
            hoursAgo: ago(reading.at),
            value: reading.value,
          })),
        }
      : goal.measure.kind === "by-hand"
        ? {
            kind: "by-hand",
            checks: goal.measure.checks.map((check) => ({
              hoursAgo: ago(check.at),
              by: actorName(check.by),
              good: check.good,
              ...(check.words === null ? {} : { words: check.words }),
            })),
          }
        : goal.measure;
  return {
    key: String(goal.number),
    name: goal.name,
    why: goal.why,
    measure,
    ...(goal.retired ? { retired: true } : {}),
    events: goal.events.map((event) => ({
      kind: event.kind,
      hoursAgo: ago(event.at),
      by: actorName(event.by),
      ...(event.words === null ? {} : { words: event.words }),
      ...(event.thread === null ? {} : { thread: event.thread }),
      ...(event.target === null ? {} : { target: event.target }),
    })),
  };
}

/** The server's Work, sorted into the Projects and Products the pages show. */
export function workByPlace(work: MoorageWorkList | null, now: number) {
  const items = new Map<string, Array<WorkRow>>();
  const milestones = new Map<string, Array<Milestone>>();
  const goals = new Map<string, Array<Goal>>();
  if (work === null) return { items, milestones, goals };
  const byNumber = new Map(work.items.map((summary) => [summary.number, summary]));
  const tied = new Map<number, Array<MoorageWorkThreadTie>>();
  for (const tie of work.threads ?? []) {
    const ties = tied.get(tie.number) ?? [];
    ties.push(tie);
    tied.set(tie.number, ties);
  }
  for (const summary of work.items) {
    if (summary.archived || !LISTED.has(summary.kind)) continue;
    const rows = items.get(summary.project) ?? [];
    rows.push(workRowOf(summary, byNumber, now, tied.get(summary.number)));
    items.set(summary.project, rows);
  }
  for (const milestone of work.milestones) {
    const list = milestones.get(milestone.project) ?? [];
    list.push(milestoneOf(milestone));
    milestones.set(milestone.project, list);
  }
  for (const goal of work.goals) {
    const list = goals.get(goal.product) ?? [];
    list.push(goalOf(goal, now));
    goals.set(goal.product, list);
  }
  return { items, milestones, goals };
}
