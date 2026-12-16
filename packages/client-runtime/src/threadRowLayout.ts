import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_ITEM_FORMS,
  SIDEBAR_ROW_LINES,
  type DefaultStoredSidebarRowLayout,
  type SidebarRowCollapsibleLine,
  type SidebarRowItemForm,
  type SidebarRowItemId,
  type SidebarRowLine,
  type StoredSidebarRowLayout,
} from "@t3tools/shared/sidebarRowLayout";
import type { ServerSettings } from "@t3tools/contracts";
import { msg } from "gt-i18n";

export type {
  SidebarRowCollapsibleLine,
  SidebarRowItemForm,
  SidebarRowItemId,
  SidebarRowLine,
  StoredSidebarRowLayout,
};

export const SIDEBAR_ROW_ITEMS = [
  { id: "title", label: msg("Thread title") },
  { id: "projectIcon", label: msg("Project icon") },
  { id: "projectName", label: msg("Project name") },
  { id: "environment", label: msg("Environment") },
  { id: "branch", label: msg("Branch and worktree") },
  { id: "terminals", label: msg("Running terminals") },
  { id: "pullRequest", label: msg("Pull request") },
  { id: "issues", label: msg("Linked issues") },
  {
    id: "agents",
    label: msg({ context: "the AI provider running a thread, shown as its logo" })`Provider`,
  },
  { id: "subagents", label: msg("Running subagents") },
  // A thread's status, such as Working or Done, shows in the time's place.
  {
    id: "time",
    label: msg({
      context: "how long ago a thread was active, or its status such as Working",
    })`Time and status`,
  },
  { id: "spacer", label: msg({ context: "flexible empty space in a layout" })`Spacer` },
] as const satisfies ReadonlyArray<{ readonly id: SidebarRowItemId; readonly label: unknown }>;

/** The forms an item can take, in their default-first order; empty for items with one look. */
export function sidebarRowItemForms(id: SidebarRowItemId): ReadonlyArray<SidebarRowItemForm> {
  return SIDEBAR_ROW_ITEM_FORMS[id] ?? [];
}

export interface SidebarRowToken {
  readonly id: SidebarRowItemId;
  readonly form: SidebarRowItemForm | null;
  /** Unique within a layout, so several spacers can be told apart while dragging. */
  readonly key: string;
}

export type SidebarRowLayout = Readonly<Record<SidebarRowLine, ReadonlyArray<SidebarRowToken>>> & {
  /** Lines kept even when empty, so every card has the same height. */
  readonly keepLines: ReadonlyArray<SidebarRowCollapsibleLine>;
};

type MutableLayout = Record<SidebarRowLine, SidebarRowToken[]> & {
  keepLines: ReadonlyArray<SidebarRowCollapsibleLine>;
};

const ITEM_IDS = new Set<string>(SIDEBAR_ROW_ITEMS.map((item) => item.id));

function parseToken(stored: string): Omit<SidebarRowToken, "key"> | null {
  const [id, form] = stored.split(":");
  if (id === undefined || !ITEM_IDS.has(id)) return null;
  const forms = SIDEBAR_ROW_ITEM_FORMS[id as SidebarRowItemId];
  return {
    id: id as SidebarRowItemId,
    form: forms ? (forms.find((candidate) => candidate === form) ?? forms[0] ?? null) : null,
  };
}

/** Mobile's thread list keeps its two-line look until someone edits the layout. */
export const MOBILE_DEFAULT_STORED_LAYOUT: DefaultStoredSidebarRowLayout = {
  top: ["projectIcon", "title:wrap", "time"],
  middle: [],
  bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
  hidden: ["projectName", "branch:wide", "terminals", "subagents", "issues"],
  keep: ["middle", "bottom"],
};

export function resolveSidebarRowLayout(
  stored: StoredSidebarRowLayout,
  defaults: DefaultStoredSidebarRowLayout = DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
): SidebarRowLayout {
  const placed = new Set<string>();
  let spacers = 0;
  const layout: MutableLayout = {
    top: [],
    middle: [],
    bottom: [],
    hidden: [],
    keepLines: [],
  };
  const place = (line: SidebarRowLine, token: Omit<SidebarRowToken, "key">) => {
    if (token.id === "spacer") {
      if (line !== "hidden") layout[line].push({ ...token, key: `spacer-${spacers++}` });
      return;
    }
    if (placed.has(token.id)) return;
    placed.add(token.id);
    // Every row needs its title, so a hidden title goes back to the middle line.
    layout[token.id === "title" && line === "hidden" ? "middle" : line].push({
      ...token,
      key: token.id,
    });
  };
  const hasStored = SIDEBAR_ROW_LINES.some((line) => (stored[line]?.length ?? 0) > 0);
  // Stored under "keep" next to the lines.
  const keep = hasStored ? stored.keep : defaults.keep;
  // Height is all-or-nothing: an older layout that kept one line keeps both.
  layout.keepLines = keep?.some((line) => line === "middle" || line === "bottom")
    ? ["middle", "bottom"]
    : [];
  for (const line of SIDEBAR_ROW_LINES) {
    for (const value of (hasStored ? stored[line] : defaults[line]) ?? []) {
      const token = parseToken(value);
      if (token) place(line, token);
    }
  }
  // Items a saved layout never mentions, such as ones added later, take their default line.
  for (const line of SIDEBAR_ROW_LINES) {
    for (const value of defaults[line]) {
      const token = parseToken(value);
      if (token && token.id !== "spacer") place(line, token);
    }
  }
  return layout;
}

export const DEFAULT_SIDEBAR_ROW_LAYOUT = resolveSidebarRowLayout({});

function storedLines(layout: SidebarRowLayout): Record<SidebarRowLine | "keep", string[]> {
  return {
    ...(Object.fromEntries(
      SIDEBAR_ROW_LINES.map((line) => [
        line,
        layout[line].map((token) => (token.form ? `${token.id}:${token.form}` : token.id)),
      ]),
    ) as Record<SidebarRowLine, string[]>),
    keep: [...layout.keepLines],
  };
}

export function isDefaultSidebarRowLayout(
  layout: SidebarRowLayout,
  defaults: DefaultStoredSidebarRowLayout = DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
) {
  // Compared resolved, so a default written without its form ("title") equals "title:truncate".
  const stored = storedLines(layout);
  const expected = storedLines(resolveSidebarRowLayout({}, defaults));
  return (
    stored.keep.join() === expected.keep.join() &&
    SIDEBAR_ROW_LINES.every((line) => stored[line].join() === expected[line].join())
  );
}

/** A layout equal to the default saves as `{}`, so later default changes still reach it. */
export function storedSidebarRowLayout(
  layout: SidebarRowLayout,
  defaults: DefaultStoredSidebarRowLayout = DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
): StoredSidebarRowLayout {
  return isDefaultSidebarRowLayout(layout, defaults) ? {} : storedLines(layout);
}

export function findSidebarRowToken(layout: SidebarRowLayout, key: string) {
  for (const line of SIDEBAR_ROW_LINES) {
    const index = layout[line].findIndex((token) => token.key === key);
    const token = layout[line][index];
    if (token) return { line, index, token };
  }
  return null;
}

function mapLines(
  layout: SidebarRowLayout,
  map: (tokens: ReadonlyArray<SidebarRowToken>) => SidebarRowToken[],
): MutableLayout {
  return {
    ...(Object.fromEntries(SIDEBAR_ROW_LINES.map((line) => [line, map(layout[line])])) as Record<
      SidebarRowLine,
      SidebarRowToken[]
    >),
    keepLines: layout.keepLines,
  };
}

function withoutToken(layout: SidebarRowLayout, key: string) {
  return mapLines(layout, (tokens) => tokens.filter((token) => token.key !== key));
}

/**
 * Moves a token to `index` of `line`; an index past the end appends. A spacer moved to hidden is
 * removed, and the title cannot be hidden.
 */
export function moveSidebarRowToken(
  layout: SidebarRowLayout,
  key: string,
  line: SidebarRowLine,
  index: number,
): SidebarRowLayout {
  const found = findSidebarRowToken(layout, key);
  if (!found || (found.token.id === "title" && line === "hidden")) return layout;
  const next = withoutToken(layout, key);
  if (found.token.id === "spacer" && line === "hidden") return next;
  next[line].splice(Math.max(0, Math.min(index, next[line].length)), 0, found.token);
  return next;
}

interface RowRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MobileRowMeasurements {
  readonly container: RowRect;
  readonly lanes: ReadonlyArray<readonly [SidebarRowLine, RowRect]>;
  readonly chips: ReadonlyMap<string, RowRect>;
}

export interface MobileRowDropTarget {
  readonly line: SidebarRowLine;
  readonly beforeKey: string | null;
  readonly insertion: {
    readonly left: number;
    readonly top: number;
    readonly height: number;
  } | null;
}

// Neither mobile thread list tracks terminals, even when a synced layout includes them.
export function mobileRowEditorTokens(layout: SidebarRowLayout, line: SidebarRowLine) {
  return layout[line].filter((token) => token.id !== "terminals");
}

// How far past the first or last line a drop still lands on it.
const DROP_SLOP = 48;

export function mobileRowDropTarget(
  layout: SidebarRowLayout,
  measured: MobileRowMeasurements | null,
  key: string,
  dx: number,
  dy: number,
): MobileRowDropTarget | null {
  const start = measured?.chips.get(key);
  const found = findSidebarRowToken(layout, key);
  if (!measured || !start || !found) return null;
  const point = { x: start.x + start.width / 2 + dx, y: start.y + start.height / 2 + dy };
  let nearest: { line: SidebarRowLine; distance: number } | null = null;
  for (const [line, rect] of measured.lanes) {
    const distance = Math.max(0, rect.y - point.y, point.y - (rect.y + rect.height));
    if (!nearest || distance < nearest.distance) nearest = { line, distance };
  }
  if (!nearest || nearest.distance > DROP_SLOP) return null;
  const line = nearest.line;
  if (line === "hidden" && found.token.id === "title") return null;
  const others = mobileRowEditorTokens(layout, line).filter((token) => token.key !== key);
  const index = others.filter((token) => {
    const rect = measured.chips.get(token.key);
    if (!rect) return false;
    return (
      rect.y + rect.height <= point.y || (point.y >= rect.y && rect.x + rect.width / 2 < point.x)
    );
  }).length;
  const beforeKey = others[index]?.key ?? null;
  const before = beforeKey === null ? undefined : measured.chips.get(beforeKey);
  const lastKey = others.at(-1)?.key;
  const rect = before ?? (lastKey === undefined ? undefined : measured.chips.get(lastKey));
  return {
    line,
    beforeKey,
    insertion: rect
      ? {
          left: (before ? rect.x - 5 : rect.x + rect.width + 3) - measured.container.x,
          top: rect.y - measured.container.y,
          height: rect.height,
        }
      : null,
  };
}

/** Resolve the measured neighbor against the latest saved layout, including unshown items. */
export function moveSidebarRowTokenBefore(
  layout: SidebarRowLayout,
  key: string,
  target: Pick<MobileRowDropTarget, "line" | "beforeKey">,
) {
  const others = layout[target.line].filter((token) => token.key !== key);
  const index = others.findIndex((token) => token.key === target.beforeKey);
  return moveSidebarRowToken(layout, key, target.line, index === -1 ? others.length : index);
}

export function setSidebarRowTokenForm(
  layout: SidebarRowLayout,
  key: string,
  form: SidebarRowItemForm,
): SidebarRowLayout {
  return mapLines(layout, (tokens) =>
    tokens.map((token) =>
      token.key === key && sidebarRowItemForms(token.id).includes(form)
        ? { ...token, form }
        : token,
    ),
  );
}

export function setSidebarRowLineKept(
  layout: SidebarRowLayout,
  line: SidebarRowCollapsibleLine,
  kept: boolean,
): SidebarRowLayout {
  const others = layout.keepLines.filter((candidate) => candidate !== line);
  return { ...layout, keepLines: kept ? [...others, line] : others };
}

export function insertSidebarRowSpacer(
  layout: SidebarRowLayout,
  line: Exclude<SidebarRowLine, "hidden">,
  index: number,
): { layout: SidebarRowLayout; key: string } {
  const used = new Set(SIDEBAR_ROW_LINES.flatMap((name) => layout[name].map((t) => t.key)));
  let n = 0;
  while (used.has(`spacer-${n}`)) n++;
  const key = `spacer-${n}`;
  const next = withoutToken(layout, key);
  next[line].splice(Math.max(0, Math.min(index, next[line].length)), 0, {
    id: "spacer",
    form: null,
    key,
  });
  return { layout: next, key };
}

/** Hides an item without saving, as mobile does for terminals, which its list does not track. */
export function withoutSidebarRowItem(
  layout: SidebarRowLayout,
  id: SidebarRowItemId,
): SidebarRowLayout {
  return moveSidebarRowToken(layout, id, "hidden", Number.POSITIVE_INFINITY);
}

export type SidebarRowVisibleLine = Exclude<SidebarRowLine, "hidden">;

/**
 * What each line of a thread row holds, or null when it folds away. A line with nothing but
 * agents and spacers folds, and its agents join the title's line. A kept line holds its place
 * unless it has no items at all, which would only add an empty row to every card. A spacer counts:
 * a line holding only a spacer is a blank line someone asked for.
 */
export function resolveSidebarRowLines(input: {
  readonly lines: Readonly<Record<SidebarRowVisibleLine, ReadonlyArray<SidebarRowToken>>>;
  readonly titleLine: SidebarRowVisibleLine;
  readonly keepLines: ReadonlyArray<SidebarRowCollapsibleLine>;
  /** False when this thread has nothing to show for the item, such as no pull request. */
  readonly hasContent: (token: SidebarRowToken) => boolean;
}): Record<SidebarRowVisibleLine, ReadonlyArray<SidebarRowToken> | null> {
  const folds = (line: SidebarRowVisibleLine) => {
    const tokens = input.lines[line];
    const kept = line !== "top" && input.keepLines.includes(line) && tokens.length > 0;
    return (
      line !== "top" &&
      line !== input.titleLine &&
      !kept &&
      !tokens.some(
        (token) => token.id !== "agents" && token.id !== "spacer" && input.hasContent(token),
      )
    );
  };
  const folded = (["middle", "bottom"] as const).filter(folds);
  const foldedAgents = folded.flatMap((line) =>
    input.lines[line].filter((token) => token.id === "agents"),
  );
  const resolve = (line: SidebarRowVisibleLine) =>
    folded.includes(line as SidebarRowCollapsibleLine)
      ? null
      : line === input.titleLine
        ? [...input.lines[line], ...foldedAgents]
        : input.lines[line];
  return { top: resolve("top"), middle: resolve("middle"), bottom: resolve("bottom") };
}

/**
 * The newest layout an agent set on any connected server after `localSetAt`, when this device's
 * layout last changed. Each client applies it once, so later edits in Settings win.
 */
export function newestAgentSidebarRowLayout(
  configs: Iterable<{
    readonly settings: Pick<
      ServerSettings,
      "defaultSidebarRowLayout" | "defaultSidebarRowLayoutSetAt"
    >;
  }>,
  localSetAt: string,
) {
  let newest: { layout: StoredSidebarRowLayout; setAt: string } | null = null;
  for (const { settings } of configs) {
    const setAt = settings.defaultSidebarRowLayoutSetAt;
    if (setAt > (newest?.setAt ?? localSetAt)) {
      newest = { layout: settings.defaultSidebarRowLayout, setAt };
    }
  }
  return newest;
}

/**
 * When a local edit happened, never older than the last set time, so an agent set already applied
 * cannot replay over the edit when a server's clock runs ahead of this device's.
 */
export function sidebarRowLayoutEditedAt(localSetAt: string, now: string): string {
  return localSetAt > now ? localSetAt : now;
}
