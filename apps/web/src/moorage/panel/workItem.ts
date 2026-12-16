/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ProductEntry, ProjectEntry } from "../products/data";
import type { WorkRowView } from "../products/model";

export const KIND_LABEL = {
  story: "Story",
  bug: "Bug",
  feature: "Feature",
  epic: "Epic",
  task: "Task",
} as const;

export const itemName = (row: Pick<WorkRowView, "kind" | "number">) =>
  `${KIND_LABEL[row.kind]} ${row.number}`;

export const itemKey = (row: WorkRowView) => `${row.project.slug}:${row.number}`;

export const projectItem = (project: ProjectEntry, number: number | undefined) => {
  const row = project.items.find((entry) => entry.number === number);
  return row && { ...row, project };
};

/** The key of the item with this number. A number no item has gives a key that finds nothing. */
export function keyOfNumber(products: ReadonlyArray<ProductEntry>, number: number) {
  const project = products
    .flatMap((product) => product.projects)
    .find((entry) => entry.items.some((row) => row.number === number));
  return `${project?.slug ?? ""}:${number}`;
}

const rowsByNumber = new WeakMap<
  ReadonlyArray<ProductEntry>,
  ReadonlyMap<number, NonNullable<ReturnType<typeof projectItem>>>
>();

/** The item with this number, in any Project, read from one lookup per list. */
export function itemOfNumber(products: ReadonlyArray<ProductEntry>, number: number) {
  let rows = rowsByNumber.get(products);
  if (rows === undefined) {
    const made = new Map<number, NonNullable<ReturnType<typeof projectItem>>>();
    for (const project of products.flatMap((product) => product.projects))
      for (const row of project.items)
        if (!made.has(row.number)) made.set(row.number, { ...row, project });
    rowsByNumber.set(products, (rows = made));
  }
  return rows.get(number);
}

/** An item by its key, in any Project. */
export function findItem(products: ReadonlyArray<ProductEntry>, key: string) {
  const [slug, number] = key.split(":");
  const project = products
    .flatMap((product) => product.projects)
    .find((entry) => entry.slug === slug);
  return project && projectItem(project, Number(number));
}

/** An Epic or Feature: planned, accepted and done through the items under it, never built itself. */
export const isPlanning = ({ kind }: Pick<WorkRowView, "kind">) =>
  kind === "epic" || kind === "feature";

/** The kind that goes under a Story or Bug, or under a Feature. */
export const parentKindOf = (kind: WorkRowView["kind"]) =>
  kind === "feature" ? "epic" : kind === "epic" ? null : "feature";

/** The Stories and Bugs under a Feature, or the Features under an Epic. */
export const itemsUnder = (parent: WorkRowView): ReadonlyArray<WorkRowView> =>
  parent.project.items
    .filter(
      (row) => (parent.kind === "epic" ? row.record.epic : row.record.feature) === parent.number,
    )
    .map((row) => ({ ...row, project: parent.project }));

/** Counted as a Milestone counts: only Done is done, and rejected items are left out. */
function countUnder(rows: ReadonlyArray<WorkRowView>) {
  const left = rows.filter((row) => row.state !== "rejected");
  return { done: left.filter((row) => row.state === "done").length, total: left.length };
}

/** A Feature's progress is always worked out from the items under it. */
export function progressUnder(rows: ReadonlyArray<WorkRowView>) {
  const { done, total } = countUnder(rows);
  return total === 0 ? null : `${done} of ${total} done`;
}

export function timeAgo(hours: number): string {
  if (hours < 1) return "just now";
  const [count, unit] = hours < 24 ? [hours, "hour"] : [Math.round(hours / 24), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

/** "1", "1 and 2", "1, 2 and 3". */
export const listed = (parts: ReadonlyArray<string | number>) =>
  parts.length < 2
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

export type Action = "accept" | "reject" | "work" | "start" | "open-thread" | "mark-done";

export interface NextStep {
  /** What is happening, or what the person is asked. */
  readonly title: string;
  readonly note: string;
  readonly actions: ReadonlyArray<Action>;
}

/** How many of an item's "Finished when" lines have a proof, and of how many. */
export function provedLines({ detail, record }: WorkRowView) {
  const lines = detail?.acceptance ?? [];
  return {
    proved: lines.filter((_, index) => record.proof?.[index + 1]).length,
    of: lines.length,
  };
}

/** Nobody has built anything yet, so nothing can be proved. */
export const notStarted = ({ state }: WorkRowView) => state === "proposed" || state === "accepted";

export const isFinished = ({ state }: Pick<WorkRowView, "state">) =>
  state === "done" || state === "rejected";

/** The rules a person agrees to by accepting. The strip shows them beside Accept. */
export const linesToAgree = ({ state, record }: WorkRowView) =>
  state === "proposed" ? numbered(record.spec ?? []).filter((line) => line.agreed) : [];

/** Lines with the numbers they keep wherever only some of them show. */
export const numbered = <Line extends object>(lines: ReadonlyArray<Line>) =>
  lines.map((line, index) => ({ ...line, number: index + 1 }));

const lastEvent = (row: WorkRowView, kind: string) =>
  row.record.events?.find((event) => event.kind === kind);

const NOTHING_TO_DO = "Nothing for you to do";

function readyFeature(row: WorkRowView): NextStep {
  const under = itemsUnder(row);
  const epic = row.kind === "epic";
  if (under.length === 0)
    return {
      title: "Accepted",
      note: `It has no ${epic ? "Features" : "Stories"} yet`,
      actions: [],
    };
  const noun = epic
    ? "Features"
    : under.every((entry) => entry.kind === "story")
      ? "Stories"
      : "Stories and Bugs";
  const { done, total } = countUnder(under);
  if (total === 0)
    return {
      title: "Nothing is left to build",
      note: `All its ${noun} were rejected`,
      actions: [],
    };
  if (done === total)
    return {
      title: `Is this ${KIND_LABEL[row.kind]} done?`,
      note: `All its ${noun} are done`,
      actions: ["mark-done"],
    };
  const named = (state: WorkRowView["state"]) =>
    under.filter((entry) => entry.state === state).map(itemName);
  const building = named("in_progress");
  const waiting = [...named("proposed"), ...named("released")];
  const ready = named("accepted");
  return {
    title:
      building.length === 0
        ? "Nothing is being built now"
        : `${listed(building)} ${building.length === 1 ? "is" : "are"} being built`,
    note:
      waiting.length > 0
        ? `${listed(waiting)} ${waiting.length === 1 ? "needs" : "need"} your yes`
        : ready.length > 0
          ? `${listed(ready)} ${ready.length === 1 ? "is" : "are"} ready to start`
          : NOTHING_TO_DO,
    actions: [],
  };
}

function proposed(row: WorkRowView): NextStep {
  const title = row.kind === "bug" ? "Do you want this fixed?" : "Do you want this built?";
  if (row.kind === "epic")
    return {
      title: "Do you want this planned?",
      note: "Its Features are planned after you accept it",
      actions: ["accept", "reject"],
    };
  if (row.kind === "feature")
    return {
      title,
      note: "Its Stories are built after you accept it",
      actions: ["accept", "reject"],
    };
  if (projectItem(row.project, row.record.feature)?.state === "proposed")
    return {
      title,
      note: "It is built after its Feature is accepted",
      actions: ["accept", "reject"],
    };
  const { needsSpec } = row.record;
  return {
    title,
    note: needsSpec
      ? `Some questions come first, because it ${needsSpec}`
      : "Work on it also accepts it, and opens a thread for you",
    actions: ["accept", "work", "reject"],
  };
}

/** What has to happen to an item next, and the buttons that do it. Only a person marks it Done. */
export function nextStep(row: WorkRowView): NextStep {
  const step = stepOf(row);
  return row.threads?.some((tie) => tie.how === "worked_on")
    ? { ...step, actions: [...step.actions, "open-thread"] }
    : step;
}

function stepOf(row: WorkRowView): NextStep {
  switch (row.state) {
    case "proposed":
      return proposed(row);
    case "accepted":
      return isPlanning(row)
        ? readyFeature(row)
        : {
            title: row.kind === "bug" ? "Ready to fix" : "Ready to build",
            note: "Start lets an agent do it. Work on it opens a thread for you",
            actions: ["start", "work"],
          };
    case "in_progress": {
      const started = lastEvent(row, "started");
      const doing = row.kind === "bug" ? "fixing" : "building";
      return {
        title: started ? `${started.by} is ${doing} it` : "Somebody is working on it",
        note: NOTHING_TO_DO,
        actions: [],
      };
    }
    case "landed":
      return { title: "Merged, waiting for a release", note: NOTHING_TO_DO, actions: [] };
    case "on_dev":
      return { title: "On dev, waiting for a release", note: NOTHING_TO_DO, actions: [] };
    case "released": {
      const released = lastEvent(row, "released");
      return {
        title: "Does it work for you?",
        note: `Released${released ? ` ${timeAgo(released.hoursAgo)}` : ""}. Mark it done when it does`,
        actions: ["mark-done"],
      };
    }
    case "done": {
      const done = lastEvent(row, "done");
      return {
        title: done ? `Done ${timeAgo(done.hoursAgo)}` : "Done",
        note: done ? `Confirmed by ${done.by}` : NOTHING_TO_DO,
        actions: [],
      };
    }
    case "rejected": {
      const rejected = lastEvent(row, "rejected");
      return {
        title: `Rejected${rejected ? ` by ${rejected.by}` : ""}`,
        note: rejected?.words ? `“${rejected.words}”` : "It will not be built",
        actions: [],
      };
    }
  }
}
