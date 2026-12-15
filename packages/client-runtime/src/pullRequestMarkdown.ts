import { markdownFlowLineLookup } from "@t3tools/shared/markdownChunks";
import { markdownLinkDestinationScanner } from "@t3tools/shared/markdownLinks";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { GITHUB_EMOJI_ALIASES } from "./githubEmojiAliases.ts";
import { sourceControlClients } from "./sourceControlClients.ts";

/** `id` is positional on purpose: the same attachment can be embedded twice in one body. */
export type PullRequestBodySegment =
  | {
      readonly id: string;
      readonly kind: "markdown";
      readonly text: string;
      /**
       * `sourceOffset + i` is where `text[i]` sits in the body, so an edit can be written back.
       * Holds past the body's reference definitions, which `text` may lead with.
       */
      readonly sourceOffset: number;
    }
  | {
      readonly id: string;
      readonly kind: "attachment";
      readonly url: string;
      readonly media: "video" | "image" | "unknown";
      readonly label?: string;
    }
  | {
      readonly id: string;
      readonly kind: "table";
      readonly rows: ReadonlyArray<ReadonlyArray<PullRequestBodyTableCell>>;
    };

type PullRequestBodyTableCell = {
  readonly header: boolean;
  readonly segments: ReadonlyArray<PullRequestBodySegment>;
};

// `.` stops at the `\r` of a CRLF body, which is how GitHub stores one written in its web editor.
// The marker is the whole run, so a line that is no fence is given up on in one pass.
// A fence may open right after a list marker: `- ```ts` starts code inside the item.
const FENCE_PATTERN = /^\s{0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})?(`{3,}(?!`)|~{3,}(?!~))(.*)\r?$/u;
const LIST_ITEM_PATTERN = /^\s{0,3}(?:[-+*]|(\d{1,9})[.)]) /u;
// Four or more characters of indent, which `FENCE_PATTERN` never matches.
const INDENTED_FENCE_CLOSE_PATTERN = /^[ \t]{4,}(?:`{3,}|~{3,})[ \t]*\r?$/u;

/** Tabs advance to the next multiple of four, as Markdown measures indentation. */
function indentColumns(line: string): number {
  let column = 0;
  for (const char of /^[ \t]*/u.exec(line)![0]) column += char === "\t" ? 4 - (column % 4) : 1;
  return column;
}

/**
 * How far a `<video>` tag may reach for its closing tag. Real embeds are one to three lines,
 * and the bound keeps an unclosed tag from making each one rescan the rest of the body.
 */
const VIDEO_TAG_MAX_LINES = 8;

// A tab after up to three spaces still reaches the fourth column.
const INDENTED_CODE_PATTERN = /^(?: {4}| {0,3}\t)/u;
const HTML_COMMENT_START_PATTERN = /^ {0,3}<!--/u;
const HTML_PRE_START_PATTERN = /^ {0,3}<pre(?=[ \t>]|\r?$)/iu;
const HTML_PRE_END_PATTERN = /<\/pre>/iu;
const BARE_URL_PATTERN = /^<?(https?:\/\/\S+?)>?$/u;
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp|avif|heic|heif|svg)$/iu;
// A destination unescapes backslashed ASCII punctuation and decodes character references
// (`&amp;`); a link with a reference stays Markdown so its parser decodes it.
const MARKDOWN_DESTINATION_TOKEN_PATTERN =
  /\\([!-/:-@[-`{-~])|&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|[A-Za-z][A-Za-z\d]{1,31});/gu;
const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|webm|mov|m4v|ogv)$/iu;

// Stops at the next `<`, so matching stays linear in the length of the line.
const VIDEO_SOURCE_TAG_PATTERN = /<(?:video|source)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/giu;
const HTML_ATTRIBUTE_PATTERN = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/gu;
const HTML_AMPERSAND_REFERENCE_PATTERN = /&(?:amp|AMP|#0*38|#[xX]0*26);/gu;

function videoTagSource(html: string): string | undefined {
  for (const tag of html.matchAll(VIDEO_SOURCE_TAG_PATTERN)) {
    for (const attribute of tag[1]!.matchAll(HTML_ATTRIBUTE_PATTERN)) {
      if (attribute[1]!.toLowerCase() !== "src") continue;
      const value = attribute[2] ?? attribute[3] ?? attribute[4];
      if (value) return value.replace(HTML_AMPERSAND_REFERENCE_PATTERN, "&");
    }
  }
  return undefined;
}

const STANDALONE_VIDEO_TAG_PATTERN = /^\s*<video\b/iu;
const VIDEO_TAG_END_PATTERN = /<\/video>\s*$/iu;
const VIDEO_TAG_CLOSE_PATTERN = /<\/video>/iu;

/** Bounded like `VIDEO_TAG_MAX_LINES`; room for a before/after table with several rows. */
const TABLE_MAX_LINES = 64;
const TABLE_START_PATTERN = /^\s*<table\b/iu;
const TABLE_END_PATTERN = /<\/table>\s*$/iu;
const TABLE_OPEN_PATTERN = /<table\b/giu;
const TABLE_CLOSE_PATTERN = /<\/table\s*>/giu;
/**
 * Quoted attribute values may hold `>`. The alternatives start on disjoint characters and an
 * unquoted run stops at the next `<`, so a run of unterminated tags stays linear.
 */
const TABLE_STRUCTURE_TAG_PATTERN =
  /<(\/?)(table|thead|tbody|tfoot|tr|td|th)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/giu;
/** Rows are laid out independently, so a spanning cell would shift the cells after it. */
const CELL_SPAN_PATTERN = /\b(?:col|row)span\b/iu;

function webUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
  } catch {
    return null;
  }
}

/** Index just past the code span opened at `start`, or past the backtick run when none closes it. */
function codeSpanEnd(text: string, start: number): number {
  let open = start;
  while (text[open] === "`") open += 1;
  for (let index = open; index < text.length;) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let close = index;
    while (text[close] === "`") close += 1;
    if (close - index === open - start) return close;
    index = close;
  }
  return open;
}

/**
 * How many lines a code span is followed back and ahead of a media line. Bounded like
 * `VIDEO_TAG_MAX_LINES`, so a run of media lines never rescans the whole paragraph each.
 */
const CODE_SPAN_MAX_LINES = 16;
// Only spaces and tabs make a Markdown blank line; a no-break space is paragraph text.
const BLANK_LINE_PATTERN = /^[ \t]*\r?$/u;
// An HTML tag, comment or autolink with a backtick before its `>`.
const TAG_WITH_BACKTICK_PATTERN = /<[A-Za-z/!?][^<>`]*`[^<>]*>/u;

/**
 * Whether a backtick run on an earlier line of `lines[index]`'s paragraph closes after that line
 * starts. `first` is the earliest line still pending as Markdown. Runs pair as Markdown pairs
 * them, so a paragraph whose code spans all closed costs no parse and keeps its media.
 */
function mayStartInCodeSpan(lines: ReadonlyArray<string>, first: number, index: number): boolean {
  let start = index;
  const earliest = Math.max(first, index - CODE_SPAN_MAX_LINES);
  while (start > earliest && !BLANK_LINE_PATTERN.test(lines[start - 1]!)) start -= 1;
  const before = lines.slice(start, index).join("\n");
  if (!before.includes("`")) return false;
  // Raw HTML, autolinks and link destinations or titles consume their backticks, which the
  // pairing below cannot see, so a backtick inside one is left to the parse.
  if (TAG_WITH_BACKTICK_PATTERN.test(before)) return true;
  const destination = markdownLinkDestinationScanner(before);
  for (let at = before.indexOf("]("); at >= 0; at = before.indexOf("](", at + 2)) {
    const link = destination(at + 1);
    if (link !== null && before.slice(at + 1, link.end).includes("`")) return true;
  }
  let end = index + 1;
  const latest = Math.min(lines.length, end + CODE_SPAN_MAX_LINES);
  while (end < latest && !BLANK_LINE_PATTERN.test(lines[end]!)) end += 1;
  const text = `${before}\n${lines.slice(index, end).join("\n")}`;
  // Each backtick run as its start and the index just past it.
  const runs: Array<readonly [start: number, end: number]> = [];
  for (let at = text.indexOf("`"); at >= 0;) {
    let runEnd = at + 1;
    while (text[runEnd] === "`") runEnd += 1;
    runs.push([at, runEnd]);
    at = text.indexOf("`", runEnd);
  }
  // The run that closes each one: the next of its length, or one shorter when a backslash
  // escapes its first backtick.
  const closers: Array<number | undefined> = [];
  const nearest = new Map<number, number>();
  for (let run = runs.length - 1; run >= 0; run -= 1) {
    const [at, runEnd] = runs[run]!;
    let slashes = 0;
    while (text[at - 1 - slashes] === "\\") slashes += 1;
    closers[run] = nearest.get(runEnd - at - (slashes % 2));
    nearest.set(runEnd - at, run);
  }
  for (let run = 0; run < runs.length && runs[run]![0] < before.length;) {
    const closer = closers[run];
    if (closer === undefined) run += 1;
    else if (runs[closer]![0] > before.length) return true;
    else run = closer + 1;
  }
  return false;
}

const MEDIA_ATTRIBUTES_PATTERN =
  /^\s*\{\s*(?:width|height)\s*=\s*[\w.%-]+(?:\s+(?:width|height)\s*=\s*[\w.%-]+)*\s*\}$/iu;

function standaloneMarkdownLink(
  trimmed: string,
): { label: string; url: string; isImage: boolean } | null {
  const isImage = trimmed.startsWith("![");
  if (!isImage && !trimmed.startsWith("[")) return null;
  const openBracket = isImage ? 1 : 0;
  // A label may nest balanced brackets; an escaped `\]` or one inside a code span never closes it.
  let closeBracket = -1;
  for (
    let index = openBracket + 1, depth = 0;
    index < trimmed.length && closeBracket < 0;
    index += 1
  ) {
    const character = trimmed[index];
    if (character === "\\") index += 1;
    else if (character === "`") index = codeSpanEnd(trimmed, index) - 1;
    else if (character === "[") depth += 1;
    else if (character === "]" && depth-- === 0) closeBracket = index;
  }
  if (closeBracket < 0 || trimmed[closeBracket + 1] !== "(") return null;
  const destination = markdownLinkDestinationScanner(trimmed)(closeBracket + 1);
  if (destination === null) return null;
  if (destination.end !== trimmed.length) {
    const trailing = trimmed.slice(destination.end);
    if (!isImage || !MEDIA_ATTRIBUTES_PATTERN.test(trailing)) return null;
  }
  let hasCharacterReference = false;
  const url = trimmed
    .slice(destination.hrefStart, destination.hrefEnd)
    .replace(MARKDOWN_DESTINATION_TOKEN_PATTERN, (token, escaped: string | undefined) => {
      if (escaped !== undefined) return escaped;
      hasCharacterReference = true;
      return token;
    });
  return url && !hasCharacterReference
    ? { label: trimmed.slice(openBracket + 1, closeBracket), url, isImage }
    : null;
}

function attachmentFromLine(
  line: string,
): Omit<Extract<PullRequestBodySegment, { kind: "attachment" }>, "id" | "kind"> | null {
  const trimmed = line.trim();
  const link = standaloneMarkdownLink(trimmed);
  const url = link?.url ?? BARE_URL_PATTERN.exec(trimmed)?.[1];
  if (url === undefined) return null;
  // Only the path names the file: `report?file=demo.mp4` is a page, not a video.
  const path = webUrl(url)?.pathname;
  if (path === undefined) return null;
  const media = VIDEO_EXTENSION_PATTERN.test(path)
    ? "video"
    : IMAGE_EXTENSION_PATTERN.test(path)
      ? "image"
      : sourceControlClients.mediaUrl(url)?.kind;
  if (media === undefined) return null;
  // Regular Markdown images stay Markdown so inline image renderers, galleries, and copy stay intact.
  if (link?.isImage && media !== "video") return null;
  const label = link?.label.trim();
  return label ? { url, media, label } : { url, media };
}

export function makePullRequestMediaKindAtom(
  fetchMedia: (
    url: string,
    options: { headers: Record<string, string>; signal: AbortSignal },
  ) => Promise<Pick<Response, "ok" | "headers" | "body">>,
) {
  return Atom.family((url: string | null) =>
    Atom.make(
      Effect.promise(async (signal) => {
        if (url === null) return null;
        try {
          const response = await fetchMedia(url, { headers: { Range: "bytes=0-0" }, signal });
          void response.body?.cancel().catch(() => undefined);
          if (!response.ok) return null;
          const type = response.headers.get("content-type")?.trim().toLowerCase();
          if (type?.startsWith("image/")) return "image" as const;
          if (type?.startsWith("video/")) return "video" as const;
          return null;
        } catch {
          return null;
        }
      }),
    ),
  );
}

type TableRows = ReadonlyArray<ReadonlyArray<PullRequestBodyTableCell>>;

/**
 * Cells of a table made only of rows and cells, or null when anything else is in it: a caption,
 * text between cells, a nested table. Cell contents are split on their own, so tables never nest.
 */
function tableRows(html: string, htmlOffset: number): TableRows | null {
  const rows: PullRequestBodyTableCell[][] = [];
  let row: PullRequestBodyTableCell[] | null = null;
  let cell: { tag: string; contentStart: number } | null = null;
  let opened = false;
  let closed = false;
  let cursor = 0;
  for (const match of html.matchAll(TABLE_STRUCTURE_TAG_PATTERN)) {
    const closing = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    if (cell !== null) {
      if (!closing || tag !== cell.tag) return null;
      const content = html.slice(cell.contentStart, match.index);
      // Indented HTML would render as a code block once the cell is markdown on its own.
      if (content.split("\n").some((line) => INDENTED_CODE_PATTERN.test(line) && line.trim()))
        return null;
      row!.push({
        header: tag === "th",
        segments: splitBodyAt(content, htmlOffset + cell.contentStart),
      });
      cell = null;
    } else {
      if (html.slice(cursor, match.index).trim().length > 0) return null;
      const tableOpen = opened && !closed;
      if (tag === "table") {
        if (closing ? !tableOpen || row !== null : opened) return null;
        opened = true;
        closed = closing;
      } else if (tag === "tr") {
        if (!tableOpen || closing === (row === null)) return null;
        if (closing) rows.push(row!);
        row = closing ? null : [];
      } else if (tag === "td" || tag === "th") {
        if (closing || row === null || CELL_SPAN_PATTERN.test(match[3]!)) return null;
        cell = { tag, contentStart: match.index + match[0].length };
      } else if (!tableOpen || row !== null) {
        return null;
      }
    }
    cursor = match.index + match[0].length;
  }
  if (!closed || html.slice(cursor).trim().length > 0) return null;
  return rows.filter((cells) => cells.length > 0);
}

/**
 * The table opening at `start`, through its matching close. `end` is the last line looked at
 * even when the table is not usable, so the caller never re-reads an inner table on its own.
 */
function mediaTableAt(
  lines: ReadonlyArray<string>,
  start: number,
  startOffset: number,
): { end: number; rows: TableRows | null } {
  const lastCandidate = Math.min(start + TABLE_MAX_LINES, lines.length) - 1;
  let depth = 0;
  let end = start;
  for (; ; end += 1) {
    const line = lines[end]!;
    depth +=
      (line.match(TABLE_OPEN_PATTERN)?.length ?? 0) -
      (line.match(TABLE_CLOSE_PATTERN)?.length ?? 0);
    if (depth <= 0 || end === lastCandidate) break;
  }
  if (depth !== 0 || !TABLE_END_PATTERN.test(lines[end]!)) return { end, rows: null };
  // Lifting attachment links out of a table's cells would tear the table apart.
  const rows = tableRows(lines.slice(start, end + 1).join("\n"), startOffset);
  const hasMedia = rows?.some((cells) =>
    cells.some((cell) => cell.segments.some((segment) => segment.kind === "attachment")),
  );
  return { end, rows: hasMedia ? rows : null };
}

const GFM_DELIMITER_CELL_PATTERN = /^[ \t]*:?-+:?[ \t]*$/u;
const GFM_TABLE_STOP_PATTERN =
  /^[ \t]{0,3}(?:>|#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|<!--|<pre\b|(?:[-+*]|\d{1,9}[.)])[ \t])/iu;
const GFM_PIPELESS_HTML_STOP_PATTERN = /^[ \t]{0,3}<\/?[a-zA-Z]/u;

function splitGfmTableRow(
  line: string,
  options?: { readonly requirePipe?: boolean },
): ReadonlyArray<{ readonly text: string; readonly offset: number }> | null {
  const requirePipe = options?.requirePipe ?? true;
  if (INDENTED_CODE_PATTERN.test(line)) return null;
  if (requirePipe && !line.includes("|")) return null;
  let start = 0;
  let end = line.length;
  while (start < end && (line[start] === " " || line[start] === "\t")) start += 1;
  while (
    end > start &&
    (line[end - 1] === " " || line[end - 1] === "\t" || line[end - 1] === "\r")
  ) {
    end -= 1;
  }
  if (start >= end) return null;

  const pipes: number[] = [];
  // GFM splits table cells on every unescaped `|`, even inside code spans; only `\|` escapes it.
  for (let index = start; index < end; index += 1) {
    const ch = line[index];
    if (ch === "\\") {
      index += 1;
    } else if (ch === "|") {
      pipes.push(index);
    }
  }
  if (pipes.length === 0) {
    if (requirePipe || GFM_PIPELESS_HTML_STOP_PATTERN.test(line)) return null;
    return [{ text: line.slice(start, end), offset: start }];
  }

  let contentStart = start;
  let contentEnd = end;
  let firstPipe = 0;
  let lastPipe = pipes.length;
  if (pipes[0] === contentStart) {
    contentStart += 1;
    firstPipe = 1;
  }
  if (lastPipe > firstPipe && pipes[lastPipe - 1] === contentEnd - 1) {
    contentEnd -= 1;
    lastPipe -= 1;
  }

  const cells: Array<{ readonly text: string; readonly offset: number }> = [];
  let cellStart = contentStart;
  for (let i = firstPipe; i < lastPipe; i += 1) {
    const pipeIndex = pipes[i]!;
    cells.push({ text: line.slice(cellStart, pipeIndex), offset: cellStart });
    cellStart = pipeIndex + 1;
  }
  cells.push({ text: line.slice(cellStart, contentEnd), offset: cellStart });
  return cells;
}

/**
 * Lifts a GFM pipe table into a `table` segment only when at least one cell contains a lifted
 * media attachment, matching HTML `<table>` behavior.
 */
function gfmMediaTableAt(
  lines: ReadonlyArray<string>,
  start: number,
  startOffset: number,
): { end: number; rows: TableRows | null } {
  if (start + 1 >= lines.length) return { end: start, rows: null };
  const headerLine = lines[start]!;
  const delimiterLine = lines[start + 1]!;
  if (GFM_TABLE_STOP_PATTERN.test(headerLine) || GFM_TABLE_STOP_PATTERN.test(delimiterLine)) {
    return { end: start, rows: null };
  }
  const headerCells = splitGfmTableRow(headerLine);
  const delimiterCells = splitGfmTableRow(delimiterLine);
  if (
    headerCells === null ||
    delimiterCells === null ||
    delimiterCells.length !== headerCells.length ||
    !delimiterCells.every((cell) => GFM_DELIMITER_CELL_PATTERN.test(cell.text))
  ) {
    return { end: start, rows: null };
  }

  const rawRows: Array<{
    readonly cells: ReadonlyArray<{ readonly text: string; readonly offset: number }>;
    readonly rowOffset: number;
    readonly header: boolean;
  }> = [{ cells: headerCells, rowOffset: startOffset, header: true }];

  const lastCandidate = Math.min(start + TABLE_MAX_LINES, lines.length) - 1;
  let end = start + 1;
  let rowOffset = startOffset + headerLine.length + 1 + delimiterLine.length + 1;
  for (let index = start + 2; index <= lastCandidate; index += 1) {
    const line = lines[index]!;
    if (BLANK_LINE_PATTERN.test(line) || GFM_TABLE_STOP_PATTERN.test(line)) break;
    const bodyCells = splitGfmTableRow(line, { requirePipe: false });
    if (bodyCells === null) break;
    rawRows.push({ cells: bodyCells, rowOffset, header: false });
    end = index;
    rowOffset += line.length + 1;
  }

  // Do not split a table that runs past `TABLE_MAX_LINES` into lifted + raw pipe rows.
  if (end === lastCandidate && lastCandidate + 1 < lines.length) {
    const nextLine = lines[lastCandidate + 1]!;
    if (
      !BLANK_LINE_PATTERN.test(nextLine) &&
      !GFM_TABLE_STOP_PATTERN.test(nextLine) &&
      splitGfmTableRow(nextLine, { requirePipe: false }) !== null
    ) {
      return { end, rows: null };
    }
  }

  const mayContainMedia = rawRows.some(({ cells }) =>
    cells.some((cell) => cell.text.includes("://")),
  );
  if (!mayContainMedia) return { end, rows: null };

  const columnCount = headerCells.length;
  const rows: PullRequestBodyTableCell[][] = rawRows.map(
    ({ cells: rawCells, rowOffset: offset, header }) => {
      const cells: PullRequestBodyTableCell[] = [];
      for (let col = 0; col < columnCount; col += 1) {
        const raw = rawCells[col];
        if (raw === undefined) {
          cells.push({ header, segments: [] });
          continue;
        }
        const trimmedStart = raw.text.replace(/^[ \t]+/u, "");
        const leading = raw.text.length - trimmedStart.length;
        const content = trimmedStart.replace(/[ \t]+$/u, "").replace(/\\\|/gu, "|");
        cells.push({
          header,
          segments: content.length === 0 ? [] : splitBodyAt(content, offset + raw.offset + leading),
        });
      }
      return cells;
    },
  );

  const hasMedia = rows.some((cells) =>
    cells.some((cell) => cell.segments.some((segment) => segment.kind === "attachment")),
  );
  return { end, rows: hasMedia ? rows : null };
}

/**
 * Each markdown segment renders as its own document, so it leads with the body's definitions.
 * Leading, they win over a later redefinition in the segment, as the first one does in the body.
 */
function withDefinitions(
  segment: PullRequestBodySegment,
  definitions: string,
): PullRequestBodySegment {
  if (segment.kind === "attachment") return segment;
  if (segment.kind === "table") {
    return {
      ...segment,
      rows: segment.rows.map((cells) =>
        cells.map((cell) => ({
          ...cell,
          segments: cell.segments.map((inner) => withDefinitions(inner, definitions)),
        })),
      ),
    };
  }
  if (!segment.text.includes("[")) return segment;
  const bomLength = segment.sourceOffset === 0 && segment.text.startsWith("\uFEFF") ? 1 : 0;
  return {
    ...segment,
    text: definitions + segment.text.slice(bomLength),
    sourceOffset: segment.sourceOffset + bomLength - definitions.length,
  };
}

/**
 * The first definition of each label in a body, each on one line so it stands outside the quote or
 * list it was written in, as the client's Markdown parser reads them.
 */
export type FindReferenceDefinitions = (body: string) => ReadonlyArray<string>;

/** How much text the body's definitions may add across all the segments that lead with them. */
const DEFINITIONS_MAX_ADDED_LENGTH = 256 * 1024;

function segmentsWithReferences(segments: ReadonlyArray<PullRequestBodySegment>): number {
  let count = 0;
  for (const segment of segments) {
    if (segment.kind === "markdown") count += segment.text.includes("[") ? 1 : 0;
    else if (segment.kind === "table") {
      for (const cells of segment.rows)
        for (const cell of cells) count += segmentsWithReferences(cell.segments);
    }
  }
  return count;
}

export function splitPullRequestBody(
  body: string,
  findDefinitions: FindReferenceDefinitions,
): ReadonlyArray<PullRequestBodySegment> {
  const segments = splitBodyAt(body, 0);
  // One markdown segment is the whole body, which resolves its own references.
  const whole = segments.length === 1 && segments[0]!.kind === "markdown";
  if (whole || !body.includes("]:")) return segments;
  const definitions = findDefinitions(body);
  if (definitions.length === 0) return segments;
  const leading = `${definitions.join("\n")}\n\n`;
  // Past the budget the body renders as one document: its media stays links, its references resolve.
  if (leading.length * segmentsWithReferences(segments) > DEFINITIONS_MAX_ADDED_LENGTH) {
    const text = body.replace(/^(?:\r|\n)+/u, "");
    return [
      {
        id: "markdown:0",
        kind: "markdown",
        text: text.trimEnd(),
        sourceOffset: body.length - text.length,
      },
    ];
  }
  return segments.map((segment) => withDefinitions(segment, leading));
}

/** `baseOffset` is where `body` starts in the whole body, so a table cell's edits write back. */
function splitBodyAt(body: string, baseOffset: number): ReadonlyArray<PullRequestBodySegment> {
  const segments: PullRequestBodySegment[] = [];
  const markdown: string[] = [];
  let markdownStart = 0;
  let openFence: {
    readonly marker: string;
    readonly flushLeft: boolean;
    /** Columns of a list item the fence opened in; a less indented line ends the item and fence. */
    readonly itemIndent: number;
  } | null = null;
  let openComment = false;
  let openPre = false;

  // Blank lines around a run are dropped, but never leading spaces: four of them open an
  // indented code block, so trimming a run would silently turn code into prose.
  const flushMarkdown = () => {
    const joined = markdown.join("\n");
    const text = joined.replace(/^(?:\r?\n)+/u, "");
    const sourceOffset = markdownStart + joined.length - text.length;
    markdown.length = 0;
    if (text.trim().length > 0) {
      segments.push({
        id: `markdown:${segments.length}`,
        kind: "markdown",
        text: text.trimEnd(),
        sourceOffset,
      });
    }
  };

  const lines = body.replace(/\r(?!\n)/gu, "\n").split("\n");
  let flowLine: ReturnType<typeof markdownFlowLineLookup> | undefined;
  let tableScannedThrough = -1;
  let lineStart = baseOffset;
  for (let index = 0; index < lines.length; lineStart += lines[index]!.length + 1, index += 1) {
    const line = lines[index]!;
    if (markdown.length === 0) markdownStart = lineStart;
    if (openPre) {
      openPre = !HTML_PRE_END_PATTERN.test(line);
      markdown.push(line);
      continue;
    }
    if (openComment) {
      if (line.includes("-->")) {
        openComment = false;
      }
      markdown.push(line);
      continue;
    }
    if (
      openFence !== null &&
      openFence.itemIndent > 0 &&
      line.trim() &&
      indentColumns(line) < openFence.itemIndent
    ) {
      openFence = null;
    }
    // In a list item a closer may sit four or more columns in; only the parse can tell.
    if (
      openFence?.flushLeft === false &&
      INDENTED_FENCE_CLOSE_PATTERN.test(line) &&
      (flowLine ??= markdownFlowLineLookup(body))(index + 1) === "code-end"
    ) {
      openFence = null;
    }
    const fenceMatch = FENCE_PATTERN.exec(line);
    if (openFence === null && fenceMatch !== null) {
      const ordered = LIST_ITEM_PATTERN.exec(line)?.[1];
      const canBeProse = ordered !== undefined && ordered !== "1";
      const canBeIndentedCode = INDENTED_CODE_PATTERN.test(
        index === 0 ? line.replace(/^\uFEFF/u, "") : line,
      );
      // A nested opener the parse ends on its own line (an unclosed block at its item's end)
      // holds nothing after it.
      const canBeNested = !line.startsWith(fenceMatch[1]!);
      if (canBeProse || canBeIndentedCode || canBeNested) {
        const kind = (flowLine ??= markdownFlowLineLookup(body))(index + 1);
        if (
          (canBeProse && (kind === "paragraph" || kind === "inline-code")) ||
          (canBeIndentedCode && kind === "indented-code") ||
          kind === "code-end"
        ) {
          markdown.push(line);
          continue;
        }
      }
    }
    // A backtick fence's info string cannot hold a backtick, so ```` ```npm test``` ```` is text,
    // not an opener that would flip every later fence. Media in a span it opens is kept below.
    const isText =
      openFence === null && fenceMatch?.[1]![0] === "`" && fenceMatch[2]!.includes("`");
    if (fenceMatch !== null && !isText) {
      const fence = fenceMatch[1]!;
      // A fence closes only on the same marker, at least as long as the one that opened it,
      // and with nothing after it: `~~~` cannot end a ``` block, and ```` ```ts ```` is an
      // info string opening a nested fence, not a close. An indented line the parse marks as inner
      // code is content too, like a tab-indented ``` under a top-level fence.
      const closes =
        openFence !== null &&
        fence[0] === openFence.marker[0] &&
        fence.length >= openFence.marker.length &&
        fenceMatch[2]!.trim().length === 0 &&
        !LIST_ITEM_PATTERN.test(line) &&
        !(
          INDENTED_CODE_PATTERN.test(line) &&
          (openFence.flushLeft ||
            (flowLine ??= markdownFlowLineLookup(body))(index + 1) === "indented-code")
        ) &&
        // A closer may sit at most three columns past its list item's content.
        !(openFence.itemIndent > 0 && indentColumns(line) > openFence.itemIndent + 3);
      if (openFence === null) {
        openFence = {
          marker: fence,
          flushLeft: line.startsWith(fence),
          itemIndent: LIST_ITEM_PATTERN.test(line) ? line.indexOf(fence) : 0,
        };
      } else if (closes) {
        openFence = null;
      }
      markdown.push(line);
      continue;
    }
    if (openFence !== null || INDENTED_CODE_PATTERN.test(line)) {
      markdown.push(line);
      continue;
    }
    if (HTML_COMMENT_START_PATTERN.test(line)) {
      openComment = !line.includes("-->");
      markdown.push(line);
      continue;
    }
    if (HTML_PRE_START_PATTERN.test(index === 0 ? line.replace(/^\uFEFF/u, "") : line)) {
      openPre = !HTML_PRE_END_PATTERN.test(line);
      markdown.push(line);
      continue;
    }

    if (index > tableScannedThrough && TABLE_START_PATTERN.test(line)) {
      const table = mediaTableAt(lines, index, lineStart);
      tableScannedThrough = table.end;
      if (table.rows !== null) {
        flushMarkdown();
        segments.push({ id: `table:${segments.length}`, kind: "table", rows: table.rows });
        for (; index < table.end; index += 1) lineStart += lines[index]!.length + 1;
        continue;
      }
    }

    if (
      index > tableScannedThrough &&
      line.includes("|") &&
      index + 1 < lines.length &&
      lines[index + 1]!.includes("-") &&
      !(
        mayStartInCodeSpan(lines, index - markdown.length, index) &&
        (flowLine ??= markdownFlowLineLookup(body))(index + 1) === "inline-code"
      )
    ) {
      const table = gfmMediaTableAt(lines, index, lineStart);
      if (table.end > index) tableScannedThrough = table.end;
      if (table.rows !== null) {
        flushMarkdown();
        segments.push({ id: `table:${segments.length}`, kind: "table", rows: table.rows });
        for (; index < table.end; index += 1) lineStart += lines[index]!.length + 1;
        continue;
      }
    }

    const bareAttachment = attachmentFromLine(line);
    const isVideoTag = STANDALONE_VIDEO_TAG_PATTERN.test(line);
    // Media inside a code span that opened on an earlier line is part of the example. The parse
    // settles it; past its budget the line is lifted as before.
    if (
      (bareAttachment !== null || isVideoTag) &&
      mayStartInCodeSpan(lines, index - markdown.length, index) &&
      (flowLine ??= markdownFlowLineLookup(body))(index + 1) === "inline-code"
    ) {
      markdown.push(line);
      continue;
    }
    if (bareAttachment !== null) {
      flushMarkdown();
      segments.push({ id: `attachment:${segments.length}`, kind: "attachment", ...bareAttachment });
      continue;
    }

    if (!isVideoTag) {
      markdown.push(line);
      continue;
    }
    const lastCandidate = Math.min(index + VIDEO_TAG_MAX_LINES, lines.length) - 1;
    let cursor = index;
    while (cursor < lastCandidate && !VIDEO_TAG_CLOSE_PATTERN.test(lines[cursor]!)) {
      cursor += 1;
    }
    const source = VIDEO_TAG_END_PATTERN.test(lines[cursor]!)
      ? videoTagSource(lines.slice(index, cursor + 1).join("\n"))
      : undefined;
    if (source !== undefined && webUrl(source) !== null) {
      flushMarkdown();
      segments.push({
        id: `attachment:${segments.length}`,
        kind: "attachment",
        url: source,

        media: "video",
      });
      for (; index < cursor; index += 1) lineStart += lines[index]!.length + 1;
    } else {
      // Unclosed, or nothing linkable in it: prose. Only this line is consumed, so the
      // lines that were looked at are still parsed on their own terms.
      markdown.push(line);
    }
  }

  flushMarkdown();
  return segments;
}
let githubEmojiByAlias: ReadonlyMap<string, string> | undefined;
const githubEmojiAlias = /:([a-z\d_+-]+)(?=:)/gu;

/** GitHub's `:alias:` emoji in `text`; a colon closes one alias only, so `:tada:tada:` has one. */
export function githubEmojiAliases(
  text: string,
): ReadonlyArray<{ readonly index: number; readonly text: string; readonly emoji: string }> {
  githubEmojiByAlias ??= new Map(
    GITHUB_EMOJI_ALIASES.trim()
      .split("\n")
      .map((line) => {
        const space = line.indexOf(" ");
        return [line.slice(0, space), line.slice(space + 1)] as const;
      }),
  );
  const found: { index: number; text: string; emoji: string }[] = [];
  let end = 0;
  for (const match of text.matchAll(githubEmojiAlias)) {
    const emoji = githubEmojiByAlias.get(match[1]!);
    if (emoji === undefined || match.index < end) continue;
    end = match.index + match[0].length + 1;
    found.push({ index: match.index, text: `${match[0]}:`, emoji });
  }
  return found;
}

export function expandGithubEmojiAliases(text: string): string {
  let expanded = "";
  let start = 0;
  for (const alias of githubEmojiAliases(text)) {
    expanded += text.slice(start, alias.index) + alias.emoji;
    start = alias.index + alias.text.length;
  }
  return start === 0 ? text : expanded + text.slice(start);
}
