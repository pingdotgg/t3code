import {
  WIKILINK_RE,
  fencedLines,
  formatHeadingLine,
  formatMarker,
  parseChapter,
  parseHeadingLine,
  parseMarker,
  slugify,
  uniqueId,
} from "./parse.ts";
import type { Chapter, Section, SectionMarker, SectionStatus } from "./types.ts";

const NEW_SECTION_TITLE = "New section";

class HeadingDepthError extends RangeError {
  constructor() {
    super("Markdown supports six heading levels. Add a sibling instead.");
  }
}

function lineStarts(content: string): number[] {
  const starts = [content.charCodeAt(0) === 0xfeff ? 1 : 0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) starts.push(i + 1);
  }
  starts.push(content.length);
  return starts;
}

function splice(content: string, start: number, end: number, replacement: string): string {
  return content.slice(0, start) + replacement + content.slice(end);
}

function lastContentLine(chapter: Chapter, section: Section): number {
  let last = section.ownEndLine - 1;
  while (last > section.headingLine && (chapter.lines[last] ?? "").trim() === "") last--;
  return last;
}

function stripMarker(line: string): string {
  const found = parseMarker(line);
  if (!found) return line;
  return (line.slice(0, found.index).trimEnd() + line.slice(found.index + found.length)).trimEnd();
}

function withMarker(line: string, marker: SectionMarker): string {
  return `${stripMarker(line)} ${formatMarker(marker)}`;
}

function newMarker(section: Section, status: SectionStatus | null = null): SectionMarker {
  return { prefix: "section", id: section.id, status, extra: [] };
}

function markerAfterTitleEdit(
  chapter: Chapter,
  section: Section,
  title: string,
): SectionMarker | null {
  if (section.marker || section.title === title) return section.marker;
  if (section.title !== NEW_SECTION_TITLE) return newMarker(section);
  const base = slugify(title);
  const taken = new Set(chapter.sections.map((other) => other.id));
  taken.delete(section.id);
  return taken.has(base) ? { ...newMarker(section), id: uniqueId(base, taken) } : null;
}

function toLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
  return lines;
}

function leadOf(head: string, eol: string): string {
  if (head.length === 0) return "";
  const lead = head.endsWith("\n") ? "" : eol;
  return head.trim() !== "" && !/\n\r?\n$/.test(head + lead) ? lead + eol : lead;
}

function tailOf(rest: string, eol: string): string {
  return rest.length > 0 && !/^\r?\n/.test(rest) ? eol + eol : eol;
}

export function sectionSource(chapter: Chapter, section: Section): string {
  const last = lastContentLine(chapter, section);
  return [
    stripMarker(chapter.lines[section.headingLine] ?? ""),
    ...chapter.lines.slice(section.headingLine + 1, last + 1),
  ].join("\n");
}

export function replaceSectionSource(
  chapter: Chapter,
  section: Section,
  newSource: string,
): string {
  const starts = lineStarts(chapter.content);
  const start = starts[section.headingLine] ?? 0;
  const lines = toLines(newSource);

  if (lines.length === 0) {
    return splice(chapter.content, start, starts[section.ownEndLine] ?? chapter.content.length, "");
  }
  if (lines.join("\n") === sectionSource(chapter, section)) return chapter.content;

  const heading = parseHeadingLine(lines[0] ?? "");
  if (heading && !heading.marker) {
    const marker = markerAfterTitleEdit(chapter, section, heading.title);
    if (marker) lines[0] = withMarker(lines[0] ?? "", marker);
  }

  const last = lastContentLine(chapter, section);
  const end = (starts[last] ?? 0) + (chapter.lines[last]?.length ?? 0);
  return splice(chapter.content, start, end, lines.join(chapter.eol));
}

function rewriteHeadingLine(chapter: Chapter, section: Section, line: string): string {
  const starts = lineStarts(chapter.content);
  const start = starts[section.headingLine] ?? 0;
  return splice(
    chapter.content,
    start,
    start + (chapter.lines[section.headingLine]?.length ?? 0),
    line,
  );
}

export function setSectionStatus(
  chapter: Chapter,
  section: Section,
  status: SectionStatus | null,
): string {
  if (section.status === status) return chapter.content;
  if (!section.marker && status === null) return chapter.content;
  const marker = section.marker
    ? {
        ...section.marker,
        status,
        extra: status
          ? section.marker.extra.filter(([name]) => name !== "status")
          : section.marker.extra,
      }
    : newMarker(section, status);
  return rewriteHeadingLine(
    chapter,
    section,
    withMarker(chapter.lines[section.headingLine] ?? "", marker),
  );
}

export interface InsertOptions {
  after: Section | null;
  asChild?: boolean;
  before?: Section | null;
  title?: string;
  level?: number;
}

export interface InsertResult {
  content: string;
  headingLine: number;
}

export function insertSection(chapter: Chapter, options: InsertOptions): InsertResult {
  const { after, before: ahead = null, asChild = false, title = NEW_SECTION_TITLE } = options;
  const eol = chapter.eol;
  const starts = lineStarts(chapter.content);
  if (after && asChild && after.level >= 6) throw new HeadingDepthError();
  const insertLine = ahead
    ? ahead.headingLine
    : after
      ? after.subtreeEndLine
      : chapter.lines.length;
  const level = ahead
    ? ahead.level
    : after
      ? after.level + (asChild ? 1 : 0)
      : Math.min(Math.max(options.level ?? 1, 1), 6);

  const offset = starts[insertLine] ?? chapter.content.length;
  const before = chapter.content.slice(0, offset);
  const rest = chapter.content.slice(offset);

  const lead = leadOf(before, eol);
  const content = before + lead + formatHeadingLine(level, title, null) + tailOf(rest, eol) + rest;
  const headingOffset = before.length + lead.length;
  let headingLine = 0;
  for (let i = 0; i < headingOffset; i++) {
    if (content.charCodeAt(i) === 10) headingLine++;
  }
  return { content, headingLine };
}

export function deleteSection(chapter: Chapter, section: Section): string {
  const starts = lineStarts(chapter.content);
  return splice(
    chapter.content,
    starts[section.headingLine] ?? 0,
    starts[section.subtreeEndLine] ?? chapter.content.length,
    "",
  );
}

export function moveSection(
  chapter: Chapter,
  section: Section,
  direction: "up" | "down",
): string | null {
  const siblings = chapter.sections.filter((s) => s.parentId === section.parentId);
  const index = siblings.indexOf(section);
  const other = siblings[direction === "up" ? index - 1 : index + 1];
  if (!other) return null;

  const [first, second] = direction === "up" ? [other, section] : [section, other];
  const starts = lineStarts(chapter.content);
  const aStart = starts[first.headingLine] ?? 0;
  const bStart = starts[second.headingLine] ?? 0;
  const bEnd = starts[second.subtreeEndLine] ?? chapter.content.length;
  const eol = chapter.eol;

  let a = chapter.content.slice(aStart, bStart);
  let b = chapter.content.slice(bStart, bEnd);

  if (!b.endsWith("\n")) b += eol;
  if (!/\n\r?\n$/.test(b)) b += eol;
  if (bEnd === chapter.content.length) {
    a = a.replace(/(\r?\n)+$/, "") + (chapter.content.endsWith("\n") ? eol : "");
  }
  return splice(chapter.content, aStart, bEnd, b + a);
}

export function shiftSectionLevel(
  chapter: Chapter,
  section: Section,
  delta: number,
): string | null {
  const subtree = chapter.sections.filter(
    (s) => s.headingLine >= section.headingLine && s.headingLine < section.subtreeEndLine,
  );
  if (subtree.some((s) => s.level + delta < 1 || s.level + delta > 6)) return null;

  const starts = lineStarts(chapter.content);
  let content = chapter.content;
  for (const s of [...subtree].reverse()) {
    const line = chapter.lines[s.headingLine] ?? "";
    const shifted = line.replace(
      /^( {0,3})#{1,6}/,
      (_m, indent: string) => indent + "#".repeat(s.level + delta),
    );
    const start = starts[s.headingLine] ?? 0;
    content = splice(content, start, start + line.length, shifted);
  }
  return content;
}

export type Placement = "before" | "after" | "child";

export type Refusal = "same-place" | "into-itself" | "too-deep" | "unsafe";

export const REFUSAL_TEXT: Record<Refusal, string> = {
  "same-place": "The section is already there.",
  "into-itself": "A section cannot go inside itself.",
  "too-deep": "That would put a heading below level 6, the deepest Markdown has.",
  unsafe: "That move would have changed other sections, so it was not made.",
};

export interface RelocationPlan {
  level: number;
  delta: number;
  parentId: string | null;
}

export interface Relocation extends RelocationPlan {
  content: string;
  headingLine: number;
}

function insertionLine(target: Section, placement: Placement): number {
  return placement === "before" ? target.headingLine : target.subtreeEndLine;
}

export function relocationPlan(
  chapter: Chapter,
  section: Section,
  target: Section,
  placement: Placement,
): RelocationPlan | { refused: Refusal } {
  const inside =
    target.headingLine >= section.headingLine && target.headingLine < section.subtreeEndLine;
  if (inside)
    return { refused: target === section && placement !== "child" ? "same-place" : "into-itself" };

  const level = placement === "child" ? target.level + 1 : target.level;
  const delta = level - section.level;
  const subtree = chapter.sections.filter(
    (s) => s.headingLine >= section.headingLine && s.headingLine < section.subtreeEndLine,
  );
  if (subtree.some((s) => s.level + delta > 6 || s.level + delta < 1))
    return { refused: "too-deep" };

  const line = insertionLine(target, placement);
  const lands =
    line >= section.subtreeEndLine ? line - (section.subtreeEndLine - section.headingLine) : line;
  if (lands === section.headingLine && delta === 0) return { refused: "same-place" };

  return { level, delta, parentId: placement === "child" ? target.id : target.parentId };
}

export function relocateSection(
  chapter: Chapter,
  section: Section,
  target: Section,
  placement: Placement,
): Relocation | { refused: Refusal } {
  const plan = relocationPlan(chapter, section, target, placement);
  if ("refused" in plan) return plan;

  const eol = chapter.eol;
  const shifted = shiftSectionLevel(chapter, section, plan.delta) ?? chapter.content;
  const starts = lineStarts(shifted);
  const blockStart = starts[section.headingLine] ?? 0;
  const blockEnd = starts[section.subtreeEndLine] ?? shifted.length;
  const block = shifted.slice(blockStart, blockEnd).replace(/(\r?\n)+$/, "");

  let rest = shifted.slice(0, blockStart) + shifted.slice(blockEnd);
  const endsWithNewline = chapter.content.endsWith("\n");
  if (blockEnd === shifted.length) {
    rest = rest.replace(/(\r?\n)+$/, "") + (endsWithNewline && rest.trim() !== "" ? eol : "");
  }

  const line = insertionLine(target, placement);
  const lands =
    line >= section.subtreeEndLine ? line - (section.subtreeEndLine - section.headingLine) : line;
  const restStarts = lineStarts(rest);
  const offset = lands < restStarts.length - 1 ? (restStarts[lands] ?? rest.length) : rest.length;
  const head = rest.slice(0, offset);
  const tail = rest.slice(offset);

  const lead = leadOf(head, eol);
  let after = "";
  if (tail.length > 0) {
    after = eol;
    if (!/^\r?\n/.test(tail)) after += eol;
  } else if (endsWithNewline) {
    after = eol;
  }

  const content = head + lead + block + after + tail;
  let headingLine = 0;
  for (let i = 0, end = head.length + lead.length; i < end; i++) {
    if (content.charCodeAt(i) === 10) headingLine++;
  }

  if (
    !landedAsPlanned(
      chapter,
      parseChapter({ path: chapter.path, content }),
      section,
      plan,
      headingLine,
    )
  ) {
    return { refused: "unsafe" };
  }
  return { ...plan, content, headingLine };
}

function landedAsPlanned(
  before: Chapter,
  after: Chapter,
  section: Section,
  plan: RelocationPlan,
  headingLine: number,
): boolean {
  const moved = after.sections.find((s) => s.headingLine === headingLine);
  if (!moved || moved.title !== section.title || moved.level !== plan.level) return false;
  const parentTitle = (chapter: Chapter, id: string | null) =>
    id === null ? null : (chapter.sections.find((s) => s.id === id)?.title ?? undefined);
  if (parentTitle(after, moved.parentId) !== parentTitle(before, plan.parentId)) return false;
  if (after.sections.length !== before.sections.length) return false;

  const inSubtree = (s: Section) =>
    s.headingLine >= section.headingLine && s.headingLine < section.subtreeEndLine;
  const shape = (chapter: Chapter, s: Section) =>
    `${s.title}\u0000${parentTitle(chapter, s.parentId)}`;
  const movedSubtree = after.sections.filter(
    (s) => s.headingLine >= moved.headingLine && s.headingLine < moved.subtreeEndLine,
  );
  const wanted = before.sections.filter(inSubtree);
  if (movedSubtree.length !== wanted.length) return false;
  if (
    movedSubtree.some(
      (s, i) => s.title !== wanted[i]!.title || s.level !== wanted[i]!.level + plan.delta,
    )
  ) {
    return false;
  }

  const others = (chapter: Chapter, list: Section[]) =>
    list.map((s) => `${shape(chapter, s)}\u0000${s.level}`).sort();
  const outside = before.sections.filter((s) => !inSubtree(s));
  const outsideAfter = after.sections.filter(
    (s) => !(s.headingLine >= moved.headingLine && s.headingLine < moved.subtreeEndLine),
  );
  const a = others(before, outside);
  const b = others(after, outsideAfter);
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

export function newChapterContent(title: string): string {
  return `# ${title.trim() || "Untitled"}\n`;
}

export function insertSource(chapter: Chapter, before: Section | null, source: string): string {
  const eol = chapter.eol;
  const offset =
    lineStarts(chapter.content)[before ? before.headingLine : chapter.lines.length] ??
    chapter.content.length;
  const head = chapter.content.slice(0, offset);
  const rest = chapter.content.slice(offset);
  const text = source.replace(/\s+$/, "").replace(/\r?\n/g, eol);
  return head + leadOf(head, eol) + text + tailOf(rest, eol) + rest;
}

export function rewriteLinkChapters(
  content: string,
  rename: (chapter: string) => string | null,
): string {
  const lines = content.split("\n");
  const skipped = fencedLines(lines);
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (skipped[i] || !line.includes("[[")) continue;
    const masked = line.replace(/(`+)[^`]*?\1/g, (code) => "\0".repeat(code.length));
    let out = "";
    let last = 0;
    for (const match of masked.matchAll(WIKILINK_RE)) {
      const chapter = match[1];
      if (!chapter?.trim()) continue;
      const next = rename(chapter);
      if (next === null || next === chapter) continue;
      const start = (match.index ?? 0) + 2;
      out += line.slice(last, start) + next;
      last = start + chapter.length;
    }
    if (last > 0) {
      lines[i] = out + line.slice(last);
      changed = true;
    }
  }
  return changed ? lines.join("\n") : content;
}
