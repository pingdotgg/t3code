/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ProductEntry, ProjectEntry } from "../products/data";
import type { WorkRowView } from "../products/model";

export const KIND_LABEL = { story: "Story", bug: "Bug", feature: "Feature" } as const;

export const itemName = (row: Pick<WorkRowView, "kind" | "number">) =>
  `${KIND_LABEL[row.kind]} ${row.number}`;

export const itemKey = (row: WorkRowView) => `${row.project.slug}:${row.number}`;

export const projectItem = (project: ProjectEntry, number: number | undefined) => {
  const row = project.items.find((entry) => entry.number === number);
  return row && { ...row, project };
};

/** An item by its key, in any Project. */
export function findItem(products: ReadonlyArray<ProductEntry>, key: string) {
  const [slug, number] = key.split(":");
  const project = products
    .flatMap((product) => product.projects)
    .find((entry) => entry.slug === slug);
  return project && projectItem(project, Number(number));
}

/** The Stories and Bugs under a Feature. */
export const itemsUnder = (feature: WorkRowView): ReadonlyArray<WorkRowView> =>
  feature.project.items
    .filter((row) => row.record.feature === feature.number)
    .map((row) => ({ ...row, project: feature.project }));

const FINISHED: ReadonlySet<WorkRowView["state"]> = new Set(["released", "done", "rejected"]);

const finished = (rows: ReadonlyArray<WorkRowView>) =>
  rows.filter((row) => FINISHED.has(row.state)).length;

/** A Feature's progress is always worked out from the items under it. */
export const progressUnder = (rows: ReadonlyArray<WorkRowView>) =>
  `${finished(rows)} of ${rows.length} done`;

export function timeAgo(hours: number): string {
  const [count, unit] = hours < 24 ? [hours, "hour"] : [Math.round(hours / 24), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

/** "1", "1 and 2", "1, 2 and 3". */
export const listed = (parts: ReadonlyArray<string | number>) =>
  parts.length < 2
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

export type Action = "accept" | "work" | "start" | "open-thread" | "mark-done";

export interface NextStep {
  readonly sentence: string;
  readonly actions: ReadonlyArray<Action>;
}

/** The spec lines a person agrees to by accepting. The strip shows them beside Accept. */
export const linesToAgree = ({ state, record }: WorkRowView) =>
  state === "proposed" ? numbered(record.spec ?? []).filter((line) => line.agreed) : [];

/** Lines with the numbers they keep wherever only some of them show. */
export const numbered = <Line extends object>(lines: ReadonlyArray<Line>) =>
  lines.map((line, index) => ({ ...line, number: index + 1 }));

const lastEvent = (row: WorkRowView, kind: string) =>
  row.record.events?.find((event) => event.kind === kind);

const doneSentence = (row: WorkRowView) => {
  const done = lastEvent(row, "done");
  return done ? `Done ${timeAgo(done.hoursAgo)}, confirmed by ${done.by}` : "Done";
};

function rejectedSentence(row: WorkRowView) {
  const rejected = lastEvent(row, "rejected");
  if (!rejected) return "Rejected";
  return `Rejected by ${rejected.by}${rejected.words ? `: ${rejected.words}` : ""}`;
}

function buildingSentence(row: WorkRowView) {
  const started = lastEvent(row, "started");
  const who = started
    ? `${started.by} is building it${started.thread ? ` in “${started.thread}”` : ""}`
    : "Being built";
  const { proof = {}, spec = [] } = row.record;
  const lines = (row.detail?.acceptance.length ?? 0) + spec.length;
  const proved = Object.keys(proof).length + spec.filter((line) => line.proof).length;
  return lines === 0 ? who : `${who}, ${proved} of ${lines} proved`;
}

function readyFeature(row: WorkRowView): NextStep {
  const under = itemsUnder(row);
  if (under.length === 0) return { sentence: "Accepted, with no Stories yet", actions: [] };
  const noun = under.every((entry) => entry.kind === "story") ? "Stories" : "Stories and Bugs";
  const count = finished(under);
  if (count === under.length)
    return under.every((entry) => entry.state === "rejected")
      ? { sentence: `All ${count} ${noun} were rejected`, actions: [] }
      : { sentence: `All ${count} ${noun} are finished`, actions: ["mark-done"] };
  const building = under.filter((entry) => entry.state === "in_progress").map(itemName);
  return {
    sentence: `${count} of ${under.length} ${noun} done, ${
      building.length === 0
        ? "nothing is being built now"
        : `${listed(building)} ${building.length === 1 ? "is" : "are"} being built`
    }`,
    actions: [],
  };
}

/** What has to happen to an item next, and the buttons that do it. Only a person marks it Done. */
export function nextStep(row: WorkRowView): NextStep {
  const feature = projectItem(row.project, row.record.feature);
  switch (row.state) {
    case "proposed":
      if (row.kind === "feature")
        return {
          sentence: "Waiting for you to accept. Its Stories are built after that.",
          actions: ["accept"],
        };
      if (feature?.state === "proposed")
        return {
          sentence: "Waiting for you to accept. It is built after its Feature is accepted.",
          actions: ["accept"],
        };
      return { sentence: "Waiting for you to accept", actions: ["accept", "work"] };
    case "accepted":
      return row.kind === "feature"
        ? readyFeature(row)
        : { sentence: "Ready to build", actions: ["start", "work"] };
    case "in_progress":
      return {
        sentence: buildingSentence(row),
        actions: lastEvent(row, "started")?.thread ? ["open-thread"] : [],
      };
    case "landed": {
      const merged = lastEvent(row, "merged")?.pullRequest;
      return {
        sentence: `${merged ? `Pull request ${merged} is merged` : "Merged"}, waiting for a release`,
        actions: [],
      };
    }
    case "on_dev":
      return { sentence: "On dev, waiting for a release", actions: [] };
    case "released":
      return { sentence: "Released, waiting for you to confirm", actions: ["mark-done"] };
    case "done":
      return { sentence: doneSentence(row), actions: [] };
    case "rejected":
      return { sentence: rejectedSentence(row), actions: [] };
  }
}
