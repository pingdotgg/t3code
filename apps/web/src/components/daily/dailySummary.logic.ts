import { focusPageSearchFromUrl, type FocusPageSearch } from "../sidebar/mySprint.logic";

/**
 * The daily-update skill's saved summary, read for the sidebar card and standup mode. The JSON
 * record is the source for the buckets; the markdown's top part is the 30-second update.
 */

export interface StandupGroups {
  readonly done: ReadonlyArray<string>;
  readonly inProgress: ReadonlyArray<string>;
  readonly new: ReadonlyArray<string>;
  readonly blocked: ReadonlyArray<string>;
}

export interface DailySummary {
  /** The markdown's `#` title, when it has one. */
  readonly title: string | null;
  /** The 30-second update: the lines above the `---` rule, title left out. */
  readonly lines: ReadonlyArray<string>;
  readonly groups: StandupGroups;
  readonly generatedAt: string | null;
  readonly date: string | null;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

function parseRecord(jsonText: string | null): Json | null {
  if (jsonText === null) return null;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function groupsFromRecord(record: Json): StandupGroups {
  const done: string[] = [];
  const inProgress: string[] = [];
  const blocked: string[] = [];
  for (const story of list(record.stories)) {
    if (!isObject(story)) continue;
    const title = text(story.title);
    const id = typeof story.id === "number" || text(story.id) !== null ? String(story.id) : null;
    const label =
      title === null ? (id === null ? null : `#${id}`) : id === null ? title : `${title} (#${id})`;
    const entries = (bucket: unknown) =>
      list(bucket).flatMap((entry) => {
        const line = isObject(entry) ? text(entry.text) : text(entry);
        return line === null ? [] : [label === null ? line : `${label}: ${line}`];
      });
    done.push(...entries(story.done));
    inProgress.push(...entries(story.in_progress));
    blocked.push(...entries(story.blocked));
  }
  for (const work of list(record.local_work)) {
    const line = isObject(work) ? text(work.text) : text(work);
    if (line !== null) inProgress.push(line);
  }
  const fresh = list(record.new_items).flatMap((item) => {
    if (!isObject(item)) return [];
    const title = text(item.title) ?? "";
    const id = item.id === undefined || item.id === null ? "" : `#${String(item.id)} `;
    const unclear = item.needs_clarification === true ? " (needs clarification)" : "";
    const line = `${id}${title}${unclear}`.trim();
    return line.length === 0 ? [] : [line];
  });
  return { done, inProgress, new: fresh, blocked };
}

const BUCKET_PREFIX = /^(done|in progress|new|blocked(?: \/ needs a decision)?)\s*:\s*/iu;

/** Without a JSON record, the update's own "Done:" and similar bullets. */
function groupsFromLines(lines: ReadonlyArray<string>): StandupGroups {
  const groups = {
    done: [] as string[],
    inProgress: [] as string[],
    new: [] as string[],
    blocked: [] as string[],
  };
  for (const line of lines) {
    const bullet = line.replace(/^[-*]\s+/u, "");
    const match = BUCKET_PREFIX.exec(bullet);
    if (match === null) continue;
    const rest = bullet.slice(match[0].length);
    const bucket = match[1]!.toLowerCase();
    if (bucket === "done") groups.done.push(rest);
    else if (bucket === "in progress") groups.inProgress.push(rest);
    else if (bucket === "new") groups.new.push(rest);
    else groups.blocked.push(rest);
  }
  return groups;
}

export function parseDailySummary(markdown: string, jsonText: string | null): DailySummary {
  const top = markdown.split(/^-{3,}\s*$/mu)[0] ?? "";
  const rows = top.split("\n").map((line) => line.trimEnd());
  const titleLine = rows.find((line) => /^#\s/u.test(line));
  const lines = rows.filter((line) => line.trim().length > 0 && !/^#{1,6}\s/u.test(line));
  const record = parseRecord(jsonText);
  return {
    title: titleLine === undefined ? null : titleLine.replace(/^#\s+/u, "").trim(),
    lines,
    groups: record === null ? groupsFromLines(lines) : groupsFromRecord(record),
    generatedAt: record === null ? null : text(record.generated_at),
    date: record === null ? null : text(record.date),
  };
}

export type SummarySegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "item"; readonly text: string; readonly id: string };

/** A line split so each `#1234` it names can link to that item. */
export function itemSegments(line: string): ReadonlyArray<SummarySegment> {
  const segments: SummarySegment[] = [];
  let at = 0;
  for (const match of line.matchAll(/(?<![\w&])#(\d{2,7})\b/gu)) {
    const start = match.index;
    if (start > at) segments.push({ kind: "text", text: line.slice(at, start) });
    segments.push({ kind: "item", text: match[0], id: match[1]! });
    at = start + match[0].length;
  }
  if (at < line.length) segments.push({ kind: "text", text: line.slice(at) });
  return segments;
}

/** Markdown emphasis markers dropped for display: the card draws text, not markdown. */
export const plainLine = (line: string) =>
  line
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/^[-*]\s+/u, "");

/** The standup as plain text for the clipboard, one heading per non-empty group. */
export function standupText(
  summary: DailySummary,
  headings: {
    readonly done: string;
    readonly inProgress: string;
    readonly new: string;
    readonly blocked: string;
  },
): string {
  const parts: string[] = [];
  if (summary.title !== null) parts.push(summary.title);
  for (const key of ["done", "inProgress", "new", "blocked"] as const) {
    const entries = summary.groups[key];
    if (entries.length > 0)
      parts.push(`${headings[key]}\n${entries.map((entry) => `- ${entry}`).join("\n")}`);
  }
  return parts.join("\n\n");
}

/**
 * When the shown update was written, for the folded "Daily · updated 9:05" line: a time when it
 * was written today, else the day it was written, else the day it was saved for.
 */
export type DailyUpdated =
  | { readonly kind: "today" | "earlier"; readonly at: Date }
  | { readonly kind: "day"; readonly day: string }
  | { readonly kind: "none" };

const sameLocalDay = (left: Date, right: Date) =>
  left.getFullYear() === right.getFullYear() &&
  left.getMonth() === right.getMonth() &&
  left.getDate() === right.getDate();

export function dailyUpdated(summary: DailySummary | null, now: Date): DailyUpdated {
  if (summary === null) return { kind: "none" };
  const at = summary.generatedAt === null ? Number.NaN : Date.parse(summary.generatedAt);
  if (!Number.isNaN(at)) {
    const when = new Date(at);
    return { kind: sameLocalDay(when, now) ? "today" : "earlier", at: when };
  }
  return summary.date === null ? { kind: "none" } : { kind: "day", day: summary.date };
}

/** The Daily page's URL: its project, the day shown (latest when absent), and standup mode. */
export interface DailyPageSearch extends FocusPageSearch {
  readonly date?: string | undefined;
  readonly standup?: true | undefined;
}

export function dailyPageSearchFromUrl(raw: Record<string, unknown>): DailyPageSearch {
  const date =
    typeof raw.date === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(raw.date) ? raw.date : undefined;
  return {
    ...focusPageSearchFromUrl(raw),
    ...(date === undefined ? {} : { date }),
    ...(raw.standup === true || raw.standup === "true" ? { standup: true as const } : {}),
  };
}
