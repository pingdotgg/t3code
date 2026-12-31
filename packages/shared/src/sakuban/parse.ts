import { hashText } from "./hash.ts";
import {
  SECTION_STATUSES,
  type Chapter,
  type LinkTarget,
  type Section,
  type SectionMarker,
  type SectionStatus,
} from "./types.ts";

const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MARKER_RE = /<!--\s*(section|card):id="([^"]*)"((?:\s+[A-Za-z_][\w-]*="[^"]*")*)\s*-->/;
const ATTR_RE = /([A-Za-z_][\w-]*)="([^"]*)"/g;
const WIKILINK_RE = /\[\[([^[\]|#]*?)(?:#([^[\]|]*?))?(?:\\?\|([^[\]]*?))?\]\]/g;

function isSectionStatus(value: unknown): value is SectionStatus {
  return typeof value === "string" && (SECTION_STATUSES as readonly string[]).includes(value);
}

export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "section";
}

export function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  let n = 2;
  while (taken.has(id)) {
    id = `${base}-${n}`;
    n++;
  }
  taken.add(id);
  return id;
}

export function parseMarker(
  text: string,
): { marker: SectionMarker; index: number; length: number } | null {
  const match = MARKER_RE.exec(text);
  if (!match) return null;
  const marker: SectionMarker = {
    prefix: match[1] ?? "section",
    id: (match[2] ?? "").trim(),
    status: null,
    extra: [],
  };
  for (const attr of (match[3] ?? "").matchAll(ATTR_RE)) {
    const name = attr[1];
    const value = attr[2];
    if (!name || value === undefined) continue;
    if (name === "status" && isSectionStatus(value) && marker.status === null) {
      marker.status = value;
    } else {
      marker.extra.push([name, value]);
    }
  }
  return { marker, index: match.index, length: match[0].length };
}

export function formatMarker(marker: SectionMarker): string {
  let out = `<!-- ${marker.prefix}:id="${marker.id}"`;
  if (marker.status) out += ` status="${marker.status}"`;
  for (const [name, value] of marker.extra) out += ` ${name}="${value}"`;
  return `${out} -->`;
}

export interface ParsedHeading {
  level: number;
  title: string;
  marker: SectionMarker | null;
}

export function parseHeadingLine(line: string): ParsedHeading | null {
  const match = HEADING_RE.exec(line);
  if (!match) return null;
  let text = match[2] ?? "";
  let marker: SectionMarker | null = null;
  const found = parseMarker(text);
  if (found) {
    marker = found.marker;
    text = text.slice(0, found.index) + text.slice(found.index + found.length);
  }
  text = text.replace(/[ \t]+#+[ \t]*$/, "").trim();
  return { level: (match[1] ?? "#").length, title: text, marker };
}

export function formatHeadingLine(
  level: number,
  title: string,
  marker: SectionMarker | null,
): string {
  const head = `${"#".repeat(level)} ${title}`.trimEnd();
  return marker ? `${head} ${formatMarker(marker)}` : head;
}

export function fencedLines(lines: string[], from = 0): boolean[] {
  const skipped = new Array<boolean>(lines.length).fill(false);
  let fence: { char: string; length: number } | null = null;
  let inComment = false;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (inComment) {
      skipped[i] = true;
      if (line.includes("-->")) inComment = false;
      continue;
    }
    const match = FENCE_RE.exec(line);
    if (fence) {
      skipped[i] = true;
      if (
        match &&
        match[1]?.[0] === fence.char &&
        match[1].length >= fence.length &&
        (match[2] ?? "").trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (match && match[1] && !(match[1][0] === "`" && (match[2] ?? "").includes("`"))) {
      fence = { char: match[1][0] ?? "`", length: match[1].length };
      skipped[i] = true;
      continue;
    }
    const prose = line.replace(/(`+)[^`]*?\1/g, "");
    const open = prose.lastIndexOf("<!--");
    if (open !== -1 && !prose.includes("-->", open)) inComment = true;
  }
  return skipped;
}

function extractLinks(text: string): LinkTarget[] {
  const lines = text.split("\n");
  const fenced = fencedLines(lines);
  const links: LinkTarget[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const prose = (lines[i] ?? "").replace(/(`+)[^`]*?\1/g, "");
    for (const match of prose.matchAll(WIKILINK_RE)) {
      const link = toLinkTarget(match[1], match[2], match[3]);
      if (!link) continue;
      const key = `${link.chapter ?? ""}#${link.sectionId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push(link);
    }
  }
  return links;
}

export function toLinkTarget(
  chapter: string | undefined,
  sectionId: string | undefined,
  label: string | undefined,
): LinkTarget | null {
  const c = chapter?.trim() || null;
  const s = sectionId?.trim() || null;
  if (!c && !s) return null;
  return { chapter: c, sectionId: s, label: label?.trim() || null };
}

export { WIKILINK_RE };

function trimBlankEdges(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? "").trim() === "") start++;
  while (end > start && (lines[end - 1] ?? "").trim() === "") end--;
  return lines.slice(start, end).join("\n");
}

export function chapterKeyOf(path: string): string {
  return path.replace(/\.md$/i, "");
}

function titleFromPath(path: string): string {
  const base = chapterKeyOf(path).split("/").pop() ?? path;
  const words = base
    .replace(/^\d+[-_. ]*/, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!words) return base;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function parseFrontmatter(lines: string[]): { data: Record<string, string>; endLine: number } {
  if (lines.length === 0 || (lines[0] ?? "").trimEnd() !== "---") return { data: {}, endLine: 0 };
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").trimEnd();
    if (line === "---" || line === "...") {
      const data: Record<string, string> = {};
      for (const raw of lines.slice(1, i)) {
        const colon = raw.indexOf(":");
        if (colon <= 0 || /^\s/.test(raw)) continue;
        const key = raw.slice(0, colon).trim();
        const value = raw
          .slice(colon + 1)
          .trim()
          .replace(/^(["'])(.*)\1$/, "$2");
        if (key) data[key] = value;
      }
      return { data, endLine: i + 1 };
    }
  }
  return { data: {}, endLine: 0 };
}

export function parseChapter(file: { path: string; content: string; hash?: string }): Chapter {
  const { path, content } = file;
  const key = chapterKeyOf(path);
  const eol: "\n" | "\r\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const bomLength = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  const lines = content
    .slice(bomLength)
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

  const { data: frontmatter, endLine: frontmatterEndLine } = parseFrontmatter(lines);
  const fenced = fencedLines(lines, frontmatterEndLine);

  interface RawHeading extends ParsedHeading {
    line: number;
  }
  const headings: RawHeading[] = [];
  for (let i = frontmatterEndLine; i < lines.length; i++) {
    if (fenced[i]) continue;
    const heading = parseHeadingLine(lines[i] ?? "");
    if (heading) headings.push({ ...heading, line: i });
  }

  const taken = new Set<string>();
  const explicitIds = new Map<RawHeading, string>();
  for (const heading of headings) {
    if (heading.marker?.id) explicitIds.set(heading, uniqueId(heading.marker.id, taken));
  }

  const subtreeEndLines = new Array<number>(headings.length);
  const closers: RawHeading[] = [];
  for (let index = headings.length - 1; index >= 0; index--) {
    const heading = headings[index]!;
    while (closers.length > 0 && closers[closers.length - 1]!.level > heading.level) closers.pop();
    subtreeEndLines[index] = closers.length > 0 ? closers[closers.length - 1]!.line : lines.length;
    closers.push(heading);
  }

  const sections: Section[] = [];
  const stack: Section[] = [];
  headings.forEach((heading, index) => {
    const explicit = explicitIds.get(heading);
    const id = explicit ?? uniqueId(slugify(heading.title), taken);
    const ownEndLine = index + 1 < headings.length ? headings[index + 1]!.line : lines.length;
    const subtreeEndLine = subtreeEndLines[index] ?? lines.length;

    while (stack.length > 0 && stack[stack.length - 1]!.level >= heading.level) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1]! : null;
    const body = trimBlankEdges(lines.slice(heading.line + 1, ownEndLine));

    const section: Section = {
      id,
      ref: `${key}#${id}`,
      chapterKey: key,
      level: heading.level,
      title: heading.title || "Untitled",
      status: heading.marker?.status ?? null,
      hasMarker: explicit !== undefined,
      marker: explicit !== undefined ? heading.marker : null,
      parentId: parent ? parent.id : null,
      childIds: [],
      depth: parent ? parent.depth + 1 : 0,
      headingLine: heading.line,
      ownEndLine,
      subtreeEndLine,
      body,
      links: extractLinks(body),
      pinned:
        heading.marker?.extra.some(([name, value]) => name === "context" && value === "always") ??
        false,
    };
    if (parent) parent.childIds.push(id);
    sections.push(section);
    stack.push(section);
  });

  const firstHeadingLine = headings.length > 0 ? headings[0]!.line : lines.length;
  const preamble = trimBlankEdges(lines.slice(frontmatterEndLine, firstHeadingLine));

  const firstH1 = sections.find((s) => s.level === 1);
  const title =
    frontmatter.title?.trim() ||
    (firstH1 && sections[0] === firstH1 ? firstH1.title : "") ||
    titleFromPath(path);

  return {
    key,
    path,
    title,
    hash: file.hash ?? hashText(content),
    content,
    lines,
    eol,
    frontmatter,
    frontmatterEndLine,
    preamble,
    sections,
    preambleLinks: extractLinks(preamble),
    pinned: frontmatter.context?.trim().toLowerCase() === "always",
    parent: frontmatter.parent ? (extractLinks(frontmatter.parent)[0] ?? null) : null,
    bomLength,
  };
}
