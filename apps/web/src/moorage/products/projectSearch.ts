import { readShow, type Show } from "../artifacts/kinds";
import {
  readWorkFilter,
  readWorkKinds,
  type WorkFilter,
  type WorkKind,
} from "../shared/workFilter";
import { readWorkSort, writeWorkSort } from "../shared/workSort";

/** What the address of a Work, Goals or Milestones page says beyond its Project, all by number. */
export interface ProjectSearch {
  readonly view?: "goals" | "milestones" | "artifacts" | undefined;
  /** The one kind the Artifacts list shows, or the bin. Absent shows all. */
  readonly show?: Exclude<Show, "all"> | undefined;
  /** The server whose artifacts are shown. Absent means the usual one. */
  readonly env?: string | undefined;
  /** The open artifact. */
  readonly artifact?: number | undefined;
  /** Only what this thread holds, by the thread's id. */
  readonly thread?: string | undefined;
  readonly goal?: number | undefined;
  readonly milestone?: number | undefined;
  /** The Work list's filter. Absent shows everything open. */
  readonly filter?: Exclude<WorkFilter, "open"> | undefined;
  /** The kinds the Work list or a Milestone shows. Absent shows every kind. */
  readonly kind?: ReadonlyArray<WorkKind> | undefined;
  /** The order of the Work list or a Milestone's items, such as `-priority`. Absent is the latest change first. */
  readonly sortBy?: string | undefined;
  /** The open item. */
  readonly item?: number | undefined;
}

const number = (raw: unknown) => (typeof raw === "number" ? raw : undefined);

export function readProjectSearch(raw: Record<string, unknown>): ProjectSearch {
  const item = number(raw.item);
  if (raw.view === "artifacts")
    return {
      view: "artifacts",
      show: readShow(raw.show),
      env: typeof raw.env === "string" ? raw.env : undefined,
      artifact: number(raw.artifact),
      thread: typeof raw.thread === "string" ? raw.thread : undefined,
    };
  if (raw.view === "goals") return { view: "goals", goal: number(raw.goal), item };
  // Not `sort`: the pull requests page's own `sort` holds other words.
  const sortBy = writeWorkSort(readWorkSort(raw.sortBy));
  const kinds = readWorkKinds(raw.kind);
  const kind = kinds.length > 0 ? kinds : undefined;
  if (raw.view === "milestones")
    return { view: "milestones", milestone: number(raw.milestone), kind, sortBy, item };
  const filter = readWorkFilter(raw.filter);
  return {
    filter: filter === "open" ? undefined : filter,
    kind,
    sortBy,
    item,
  };
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** How many entries back the page was without an open item. */
    moorageItemDepth?: number;
  }
}
