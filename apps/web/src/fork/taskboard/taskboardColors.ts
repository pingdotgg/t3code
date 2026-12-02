import type { AnytaskSummary, EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { CSSProperties } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export interface ProjectPaletteColor {
  readonly id: string;
  readonly dark: string;
  readonly light: string;
}

/** Notion-style muted hues. Green (unread) and amber (Blocked) are left out on purpose. */
export const PROJECT_PALETTE: ReadonlyArray<ProjectPaletteColor> = [
  { id: "blue", dark: "#5282c8", light: "#487ca5" },
  { id: "purple", dark: "#9065c4", light: "#8a67ab" },
  { id: "pink", dark: "#c15887", light: "#b35488" },
  { id: "red", dark: "#c75d55", light: "#c4554d" },
  { id: "brown", dark: "#a87e68", light: "#976d57" },
  { id: "teal-blue", dark: "#5195a8", light: "#3b7d8c" },
  { id: "indigo", dark: "#6c78c2", light: "#5561a8" },
  { id: "plum", dark: "#a46a94", light: "#8f557c" },
];

/** A palette index, or null for the neutral gray that any number of projects may share. */
export type ProjectColorSlot = number | null;

/** User picks per project. A null value pins the project to neutral gray. */
export type ProjectColorOverrides = Readonly<Record<string, ProjectColorSlot>>;

/** Automatic palette indices per project, saved so a project keeps its hue as activity drops. */
export type AutoProjectColors = Readonly<Record<string, number>>;

export type ResolvedProjectColors = ReadonlyMap<string, ProjectColorSlot>;

function isPaletteSlot(value: ProjectColorSlot | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < PROJECT_PALETTE.length
  );
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Minimum activity score for a project to get an automatic hue. Quieter projects stay gray. */
export const AUTO_COLOR_ENTER_SCORE = 2.0;
/**
 * Activity score below which a project loses its automatic hue and returns to neutral gray.
 * Setting this threshold below `AUTO_COLOR_ENTER_SCORE` keeps hues stable as activity drops.
 */
export const AUTO_COLOR_EXIT_SCORE = 1.0;
/** Half-life in days for a Done task's activity weight, measured from `updatedAt`. */
const AUTO_COLOR_HALF_LIFE_DAYS = 7;

const DAY_MS = 86_400_000;

function taskWeight(task: AnytaskSummary, nowMs: number): number {
  switch (task.state) {
    case "blocked":
    case "in_progress":
      return 1;
    case "todo":
      return 0.25;
    case "done": {
      const updatedAtMs = Date.parse(task.updatedAt);
      if (!Number.isFinite(updatedAtMs)) return 0;
      const ageDays = Math.max(0, (nowMs - updatedAtMs) / DAY_MS);
      return 0.5 * Math.pow(2, -ageDays / AUTO_COLOR_HALF_LIFE_DAYS);
    }
  }
}

/**
 * Sums weighted task activity for every project on the board, including projects that score 0.
 * Blocked and In progress weigh 1, Todo weighs 0.25, and Done weighs 0.5 halved every
 * `AUTO_COLOR_HALF_LIFE_DAYS` days after `updatedAt`. Age clamps at 0, and invalid dates weigh 0.
 */
export function computeProjectActivityScores(
  tasks: ReadonlyArray<AnytaskSummary>,
  nowMs: number,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const task of tasks) {
    const weight = taskWeight(task, nowMs);
    for (const project of task.projects) {
      scores.set(project, (scores.get(project) ?? 0) + weight);
    }
  }
  return scores;
}

/** True when the user picked a hue or gray for `project`; an invalid saved pick counts as none. */
function hasManualPick(overrides: ProjectColorOverrides, project: string): boolean {
  if (!Object.hasOwn(overrides, project)) return false;
  const slot = overrides[project];
  return slot === null || isPaletteSlot(slot);
}

function projectsOnBoard(tasks: ReadonlyArray<AnytaskSummary>): ReadonlyArray<string> {
  return Array.from(new Set(tasks.flatMap((task) => task.projects))).toSorted((left, right) =>
    left.localeCompare(right),
  );
}

function sameAutoColors(left: AutoProjectColors, right: AutoProjectColors): boolean {
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((project) => Object.hasOwn(right, project) && right[project] === left[project])
  );
}

/**
 * Returns automatic hues for a ready snapshot, or `autoColors` itself when unchanged. User picks
 * take priority, board picks reserve their hues, and invalid or duplicate saved hues are dropped.
 * Busiest projects claim free hues from a hash start, and `doneOmitted` skips exit-score removal.
 */
export function reconcileAutoProjectColors(
  tasks: ReadonlyArray<AnytaskSummary>,
  overrides: ProjectColorOverrides,
  autoColors: AutoProjectColors,
  options: { readonly doneOmitted: boolean; readonly nowMs?: number },
): AutoProjectColors {
  const scores = computeProjectActivityScores(tasks, options.nowMs ?? Date.now());
  const busiestFirst = (left: string, right: string) =>
    (scores.get(right) ?? 0) - (scores.get(left) ?? 0) || left.localeCompare(right);

  // Picks of projects on the board hold their hues; resolveProjectColors honors the same set.
  const claimed = new Set<number>();
  for (const project of scores.keys()) {
    const slot = overrides[project];
    if (Object.hasOwn(overrides, project) && isPaletteSlot(slot)) claimed.add(slot);
  }

  const next: Record<string, number> = {};
  for (const project of Object.keys(autoColors).toSorted(busiestFirst)) {
    const slot = autoColors[project];
    if (hasManualPick(overrides, project) || !isPaletteSlot(slot) || claimed.has(slot)) continue;
    if (!options.doneOmitted && (scores.get(project) ?? 0) < AUTO_COLOR_EXIT_SCORE) continue;
    claimed.add(slot);
    next[project] = slot;
  }

  for (const project of Array.from(scores.keys()).toSorted(busiestFirst)) {
    if (claimed.size >= PROJECT_PALETTE.length) break;
    if ((scores.get(project) ?? 0) < AUTO_COLOR_ENTER_SCORE) break;
    if (hasManualPick(overrides, project) || Object.hasOwn(next, project)) continue;
    let slot = fnv1a(project) % PROJECT_PALETTE.length;
    while (claimed.has(slot)) slot = (slot + 1) % PROJECT_PALETTE.length;
    claimed.add(slot);
    next[project] = slot;
  }

  return sameAutoColors(next, autoColors) ? autoColors : next;
}

/**
 * Maps every project on the board to a color slot so no two projects share a hue. User picks apply
 * first, and null pins gray. Automatic hues apply next, and every other project gets neutral gray.
 */
export function resolveProjectColors(
  tasks: ReadonlyArray<AnytaskSummary>,
  overrides: ProjectColorOverrides,
  autoColors: AutoProjectColors,
): ResolvedProjectColors {
  const projects = projectsOnBoard(tasks);
  const resolved = new Map<string, ProjectColorSlot>();
  const claimed = new Set<number>();
  for (const project of projects) {
    if (!hasManualPick(overrides, project)) continue;
    const slot = overrides[project] ?? null;
    if (slot !== null && claimed.has(slot)) continue;
    if (slot !== null) claimed.add(slot);
    resolved.set(project, slot);
  }
  for (const project of projects) {
    if (resolved.has(project)) continue;
    const slot = hasManualPick(overrides, project) ? undefined : autoColors[project];
    if (isPaletteSlot(slot) && !claimed.has(slot)) {
      claimed.add(slot);
      resolved.set(project, slot);
    } else {
      resolved.set(project, null);
    }
  }
  return resolved;
}

/** Saved user picks and automatic hues for a board. */
export interface ProjectColorChoices {
  readonly overrides: ProjectColorOverrides;
  readonly autoColors: AutoProjectColors;
}

/**
 * Returns saved choices when picking `slot` for `project` at any activity. Null pins gray. A board
 * project showing `slot` takes `project`'s old hue. If `project` was gray, a manual one turns gray
 * and an automatic one returns to automatic assignment. Off-board hues equal to `slot` are dropped.
 */
export function assignProjectColor(
  project: string,
  slot: ProjectColorSlot,
  resolved: ResolvedProjectColors,
  choices: ProjectColorChoices,
): ProjectColorChoices {
  const previous = resolved.get(project) ?? null;
  const overrides: Record<string, ProjectColorSlot> = { ...choices.overrides, [project]: slot };
  const autoColors: Record<string, number> = { ...choices.autoColors };
  delete autoColors[project];
  if (slot === null) return { overrides, autoColors };

  for (const [other, otherSlot] of resolved) {
    if (other === project || otherSlot !== slot) continue;
    if (hasManualPick(choices.overrides, other)) {
      overrides[other] = previous;
    } else if (previous === null) {
      delete autoColors[other];
    } else {
      autoColors[other] = previous;
    }
  }
  // A saved hue for a project that is off the board must not later contest this hue.
  for (const [other, otherSlot] of Object.entries(choices.overrides)) {
    if (other !== project && otherSlot === slot && !resolved.has(other)) delete overrides[other];
  }
  for (const [other, otherSlot] of Object.entries(choices.autoColors)) {
    if (other !== project && otherSlot === slot && !resolved.has(other)) delete autoColors[other];
  }
  return { overrides, autoColors };
}

/** Inline custom properties for a project hue; the light and dark values switch with the theme. */
export function projectColorStyle(slot: ProjectColorSlot | undefined): CSSProperties | undefined {
  if (!isPaletteSlot(slot)) return undefined;
  const color = PROJECT_PALETTE[slot]!;
  return { "--tb-proj-light": color.light, "--tb-proj-dark": color.dark } as CSSProperties;
}

/** Utility classes that turn `projectColorStyle` properties into `--tb-proj` for the theme. */
export const PROJECT_COLOR_VAR_CLASS =
  "[--tb-proj:var(--tb-proj-light,#71717a)] dark:[--tb-proj:var(--tb-proj-dark,#71717a)]";

const ProjectColorOverridesSchema = Schema.Record(Schema.String, Schema.NullOr(Schema.Number));
const AutoProjectColorsSchema = Schema.Record(Schema.String, Schema.Number);
const EMPTY_OVERRIDES: ProjectColorOverrides = {};
const EMPTY_AUTO_COLORS: AutoProjectColors = {};

/** This browser's project color picks for one environment. */
export function useProjectColorOverrides(environmentId: EnvironmentId) {
  return useLocalStorage(
    `t3code:fork:taskboard:project-colors:${environmentId}`,
    EMPTY_OVERRIDES,
    ProjectColorOverridesSchema,
  );
}

/** This browser's saved automatic project hues for one environment, stored in `localStorage`. */
export function useAutoProjectColors(environmentId: EnvironmentId) {
  return useLocalStorage(
    `t3code:fork:taskboard:project-auto-colors:${environmentId}`,
    EMPTY_AUTO_COLORS,
    AutoProjectColorsSchema,
  );
}
