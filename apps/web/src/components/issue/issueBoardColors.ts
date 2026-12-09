import type { BoardColumnKind } from "./issueBoard.logic";

/**
 * The board's few colours. Each one repeats something the board also says in words (a column's
 * name, "P1", a type's name), so nothing is told by colour alone. Classes are whole strings so
 * Tailwind finds them; a dot keeps a forced-colors fill, and borders stay borders there.
 */
export type BoardTone = "neutral" | "blue" | "amber" | "violet" | "teal" | "green";

/** In-progress columns take these in board order, then repeat. */
const PROGRESS_TONES: ReadonlyArray<BoardTone> = ["blue", "amber", "violet", "teal"];

/**
 * A tone per column, from its kind and place: incoming neutral, outgoing a muted green, and the
 * columns between taking blue, amber, violet and teal in turn. Names are never read.
 */
export function columnTones(
  columns: ReadonlyArray<{ readonly kind: BoardColumnKind }>,
): ReadonlyArray<BoardTone> {
  let progress = 0;
  return columns.map((column) => {
    if (column.kind === "incoming") return "neutral";
    if (column.kind === "outgoing") return "green";
    const tone = PROGRESS_TONES[progress % PROGRESS_TONES.length]!;
    progress += 1;
    return tone;
  });
}

const COLUMN_ACCENT: Readonly<Record<BoardTone, string>> = {
  neutral: "border-t-muted-foreground/40",
  blue: "border-t-sky-500 dark:border-t-sky-400",
  amber: "border-t-amber-500 dark:border-t-amber-400",
  violet: "border-t-violet-500 dark:border-t-violet-400",
  teal: "border-t-teal-500 dark:border-t-teal-400",
  green: "border-t-emerald-600/60 dark:border-t-emerald-400/50",
};

/** A thin top border for a column header, in its tone. */
export const columnAccentClass = (tone: BoardTone) => COLUMN_ACCENT[tone];

export type PriorityTone = "red" | "orange" | "blue" | "grey";

/** P1 red, P2 orange, P3 blue, P4 and lower grey; none has no tone. */
export function priorityTone(priority: number | null | undefined): PriorityTone | null {
  if (priority === null || priority === undefined || priority < 1) return null;
  return priority === 1 ? "red" : priority === 2 ? "orange" : priority === 3 ? "blue" : "grey";
}

const PRIORITY_EDGE: Readonly<Record<PriorityTone, string>> = {
  red: "border-l-red-500 dark:border-l-red-400",
  orange: "border-l-orange-500 dark:border-l-orange-400",
  blue: "border-l-sky-500 dark:border-l-sky-400",
  grey: "border-l-muted-foreground/50",
};

const PRIORITY_DOT: Readonly<Record<PriorityTone, string>> = {
  red: "bg-red-500 dark:bg-red-400",
  orange: "bg-orange-500 dark:bg-orange-400",
  blue: "bg-sky-500 dark:bg-sky-400",
  grey: "bg-muted-foreground/60",
};

/** A card's 3px left edge, or nothing for an item without a priority. */
export function priorityEdgeClass(priority: number | null | undefined): string {
  const tone = priorityTone(priority);
  return tone === null ? "" : `border-l-3 ${PRIORITY_EDGE[tone]}`;
}

/** A row header's small dot, filled in forced colors too; empty without a priority. */
export function priorityDotClass(priority: number | null | undefined): string | null {
  const tone = priorityTone(priority);
  return tone === null
    ? null
    : `size-2 shrink-0 rounded-full forced-colors:bg-[CanvasText] ${PRIORITY_DOT[tone]}`;
}

/** A tint for a work item type's icon: bugs red, stories blue, everything else unchanged. */
export function typeIconClass(workItemType: string | undefined): string {
  const type = workItemType?.trim().toLowerCase();
  if (type === "bug") return "text-red-600 dark:text-red-300";
  if (type === "user story" || type === "product backlog item" || type === "requirement") {
    return "text-sky-600 dark:text-sky-300";
  }
  return "";
}

/**
 * Soft avatar tints, so a teammate is recognisable across a team board. The initials inside
 * always say who; the tint only helps the eye. Text keeps AA contrast on each in both themes.
 */
const PERSON_TINTS: ReadonlyArray<string> = [
  "bg-sky-100 text-sky-900 dark:bg-sky-900/60 dark:text-sky-100",
  "bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-100",
  "bg-violet-100 text-violet-900 dark:bg-violet-900/60 dark:text-violet-100",
  "bg-teal-100 text-teal-900 dark:bg-teal-900/60 dark:text-teal-100",
  "bg-rose-100 text-rose-900 dark:bg-rose-900/60 dark:text-rose-100",
  "bg-lime-100 text-lime-900 dark:bg-lime-900/60 dark:text-lime-100",
  "bg-indigo-100 text-indigo-900 dark:bg-indigo-900/60 dark:text-indigo-100",
  "bg-orange-100 text-orange-900 dark:bg-orange-900/60 dark:text-orange-100",
];

/** A person's avatar tint, the same for a login every time and on every surface. */
export function personTintClass(login: string): string {
  let hash = 0;
  for (const char of login.trim().toLowerCase()) {
    hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  }
  return PERSON_TINTS[hash % PERSON_TINTS.length]!;
}
