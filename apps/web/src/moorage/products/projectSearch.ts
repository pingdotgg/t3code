import { readKind, type Kind } from "../artifacts/sample";
import { readWorkFilter, type WorkFilter } from "../shared/workFilter";

/** What the address of a Work, Goals or Milestones page says beyond its Project, all by number. */
export interface ProjectSearch {
  readonly view?: "goals" | "milestones" | "artifacts" | undefined;
  /** The one kind the Artifacts list shows. Absent shows all. */
  readonly show?: Kind | undefined;
  /** The open artifact. */
  readonly artifact?: number | undefined;
  /** Only what this thread holds, by the thread's id. */
  readonly thread?: string | undefined;
  readonly goal?: number | undefined;
  readonly milestone?: number | undefined;
  /** The Work list's filter. Absent shows everything open. */
  readonly filter?: Exclude<WorkFilter, "open"> | undefined;
  /** The open item. */
  readonly item?: number | undefined;
}

const number = (raw: unknown) => (typeof raw === "number" ? raw : undefined);

export function readProjectSearch(raw: Record<string, unknown>): ProjectSearch {
  const item = number(raw.item);
  if (raw.view === "artifacts")
    return {
      view: "artifacts",
      show: readKind(raw.show),
      artifact: number(raw.artifact),
      thread: typeof raw.thread === "string" ? raw.thread : undefined,
    };
  if (raw.view === "goals") return { view: "goals", goal: number(raw.goal), item };
  if (raw.view === "milestones")
    return { view: "milestones", milestone: number(raw.milestone), item };
  const filter = readWorkFilter(raw.filter);
  return { filter: filter === "open" ? undefined : filter, item };
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** How many entries back the page was without an open item. */
    moorageItemDepth?: number;
  }
}
