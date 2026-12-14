import { readWorkFilter, type WorkFilter } from "../shared/workFilter";

/** What the address of a Work, Goals or Milestones page says beyond its Project. */
export interface ProjectSearch {
  readonly view?: "goals" | "milestones" | undefined;
  readonly goal?: string | undefined;
  readonly milestone?: string | undefined;
  /** The Work list's filter. Absent shows everything open. */
  readonly filter?: Exclude<WorkFilter, "open"> | undefined;
  /** The open item, as `project:number`: two Projects can use the same number. */
  readonly item?: string | undefined;
}

const text = (raw: unknown) => (typeof raw === "string" && raw !== "" ? raw : undefined);

export function readProjectSearch(raw: Record<string, unknown>): ProjectSearch {
  const item = text(raw.item);
  if (raw.view === "goals") return { view: "goals", goal: text(raw.goal), item };
  if (raw.view === "milestones")
    return { view: "milestones", milestone: text(raw.milestone), item };
  const filter = readWorkFilter(raw.filter);
  return { filter: filter === "open" ? undefined : filter, item };
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** How many entries back the page was without an open item. */
    moorageItemDepth?: number;
  }
}
