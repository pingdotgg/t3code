/**
 * Lossless Markdown document model for bot MEMORY.md editing: concatenating
 * BOM + (gap + raw) per block + tail always reproduces the input exactly, so
 * untouched memory stays byte-identical across edits.
 */
export type MarkdownMemoryBlockKind =
  | "frontmatter"
  | "heading"
  | "code"
  | "table"
  | "list"
  | "blockquote"
  | "hr"
  | "html"
  | "paragraph";

export interface MarkdownMemoryBlock {
  readonly id: string;
  readonly kind: MarkdownMemoryBlockKind;
  /** Exact whitespace/newlines preceding this block in the original source. */
  readonly gap: string;
  /** Exact raw markdown text of this block. */
  readonly raw: string;
  /** Heading level 1..6 when kind === "heading". */
  readonly level?: number;
}

export interface MarkdownMemoryDoc {
  readonly hasBom: boolean;
  readonly lineEnding: "\r\n" | "\n";
  readonly blocks: ReadonlyArray<MarkdownMemoryBlock>;
  /** Exact trailing whitespace/newlines after the last block (or entire text when empty/whitespace-only). */
  readonly tail: string;
}

interface Line {
  readonly text: string;
  readonly ending: string;
}

function splitLines(body: string): Line[] {
  const lines: Line[] = [];
  let index = 0;
  while (index < body.length) {
    const nl = body.indexOf("\n", index);
    if (nl === -1) {
      lines.push({ text: body.slice(index), ending: "" });
      break;
    }
    const end = nl + 1;
    let text = body.slice(index, end);
    let ending = "\n";
    if (text.endsWith("\r\n")) {
      text = text.slice(0, -2);
      ending = "\r\n";
    } else {
      text = text.slice(0, -1);
    }
    lines.push({ text, ending });
    index = end;
  }
  return lines;
}

const isBlank = (text: string): boolean => /^[ \t]*$/.test(text);
const headingMatch = (text: string): RegExpMatchArray | null => text.match(/^ {0,3}(#{1,6})[ \t]+/);
const fenceMatch = (text: string): RegExpMatchArray | null => text.match(/^ {0,3}(`{3,}|~{3,})/);
const hrMatch = (text: string): boolean =>
  /^ {0,3}((\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(text);
const quoteMatch = (text: string): boolean => /^ {0,3}>/.test(text);
const listItemMatch = (text: string): RegExpMatchArray | null =>
  text.match(/^(\s*)([-*+]|\d{1,9}[.)])[ \t]+/);
const htmlStartMatch = (text: string): boolean =>
  /^ {0,3}<(!--|\/?[A-Za-z][A-Za-z0-9-]*(\s|>|\/?>))/.test(text);
const tableDelimiterMatch = (text: string): boolean =>
  /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/.test(text) &&
  text.includes("-");
const hasPipe = (text: string): boolean => text.includes("|");

export function parseMarkdownMemoryDoc(source: string): MarkdownMemoryDoc {
  const hasBom = source.startsWith("\uFEFF");
  const body = hasBom ? source.slice(1) : source;
  const crlfIndex = body.indexOf("\r\n");
  const lfIndex = body.indexOf("\n");
  const lineEnding: "\r\n" | "\n" =
    crlfIndex !== -1 && (lfIndex === -1 || crlfIndex <= lfIndex) ? "\r\n" : "\n";
  const lines = splitLines(body);
  const blocks: MarkdownMemoryBlock[] = [];
  let gap = "";
  let index = 0;
  let blockCounter = 0;
  let frontmatterAllowed = true;

  const rawOf = (from: number, to: number): string => {
    let out = "";
    for (let i = from; i < to; i += 1) {
      const line = lines[i];
      out += line!.text + line!.ending;
    }
    return out;
  };

  while (index < lines.length) {
    const line = lines[index]!;
    if (isBlank(line.text)) {
      gap += line.text + line.ending;
      if (line.ending === "" && index === lines.length - 1) {
        // final whitespace fragment handled as tail below
      }
      index += 1;
      continue;
    }
    const start = index;
    let kind: MarkdownMemoryBlockKind = "paragraph";
    let level: number | undefined;

    const fence = fenceMatch(line.text);
    const heading = headingMatch(line.text);

    if (
      frontmatterAllowed &&
      gap === "" &&
      blocks.length === 0 &&
      line.text === "---" &&
      lines
        .slice(index + 1)
        .some((candidate) => candidate.text === "---" || candidate.text === "...")
    ) {
      kind = "frontmatter";
      index += 1;
      while (index < lines.length && lines[index]!.text !== "---" && lines[index]!.text !== "...") {
        if (lines[index]!.ending === "") break;
        index += 1;
      }
      if (index < lines.length && (lines[index]!.text === "---" || lines[index]!.text === "...")) {
        index += 1;
      }
    } else if (fence !== null) {
      kind = "code";
      const fenceChar = fence[1]![0]!;
      const fenceLen = fence[1]!.length;
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index]!;
        const closing = candidate.text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (closing !== null && closing[1]![0] === fenceChar && closing[1]!.length >= fenceLen) {
          index += 1;
          break;
        }
        if (candidate.ending === "") {
          index += 1;
          break;
        }
        index += 1;
      }
    } else if (heading !== null) {
      kind = "heading";
      level = heading[1]!.length;
      index += 1;
    } else if (hrMatch(line.text)) {
      kind = "hr";
      index += 1;
    } else if (quoteMatch(line.text)) {
      kind = "blockquote";
      while (
        index < lines.length &&
        quoteMatch(lines[index]!.text) &&
        !isBlank(lines[index]!.text)
      ) {
        index += 1;
      }
    } else if (listItemMatch(line.text) !== null) {
      kind = "list";
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (isBlank(candidate.text)) break;
        if (listItemMatch(candidate.text) !== null || /^[ \t]+\S/.test(candidate.text)) {
          index += 1;
          continue;
        }
        break;
      }
    } else if (htmlStartMatch(line.text)) {
      kind = "html";
      const isComment = /^ {0,3}<!--/.test(line.text);
      if (isComment) {
        while (index < lines.length) {
          const candidate = lines[index]!;
          const done = candidate.text.includes("-->");
          index += 1;
          if (done) break;
          if (candidate.ending === "") break;
        }
      } else {
        while (index < lines.length && !isBlank(lines[index]!.text)) {
          index += 1;
        }
      }
    } else if (
      hasPipe(line.text) &&
      index + 1 < lines.length &&
      tableDelimiterMatch(lines[index + 1]!.text) &&
      hasPipe(lines[index + 1]!.text)
    ) {
      kind = "table";
      index += 2;
      while (index < lines.length && !isBlank(lines[index]!.text) && hasPipe(lines[index]!.text)) {
        index += 1;
      }
    } else {
      kind = "paragraph";
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (isBlank(candidate.text)) break;
        if (
          index > start &&
          (headingMatch(candidate.text) !== null ||
            fenceMatch(candidate.text) !== null ||
            hrMatch(candidate.text) ||
            quoteMatch(candidate.text) ||
            (hasPipe(candidate.text) &&
              index + 1 < lines.length &&
              tableDelimiterMatch(lines[index + 1]!.text)))
        ) {
          break;
        }
        index += 1;
      }
    }

    const raw = rawOf(start, index);
    const id = `block-${blockCounter}`;
    blockCounter += 1;
    const block: MarkdownMemoryBlock =
      level === undefined ? { id, kind, gap, raw } : { id, kind, gap, raw, level };
    blocks.push(block);
    gap = "";
    frontmatterAllowed = false;
  }

  return { hasBom, lineEnding, blocks, tail: gap };
}

export function serializeMarkdownMemoryDoc(doc: MarkdownMemoryDoc): string {
  let out = doc.hasBom ? "\uFEFF" : "";
  for (const block of doc.blocks) {
    out += block.gap + block.raw;
  }
  return out + doc.tail;
}

function normalizeEndings(raw: string, lineEnding: "\r\n" | "\n"): string {
  return raw.replace(/\r\n/g, "\n").replace(/\n/g, lineEnding);
}

function rebuild(doc: MarkdownMemoryDoc, blocks: MarkdownMemoryBlock[]): MarkdownMemoryDoc {
  return { ...doc, blocks };
}

function separated(gap: string, lineEnding: "\r\n" | "\n"): string {
  if (gap === "") return lineEnding + lineEnding;
  return gap;
}

export function updateMarkdownMemoryBlock(
  doc: MarkdownMemoryDoc,
  id: string,
  nextRaw: string,
): MarkdownMemoryDoc {
  let normalized = normalizeEndings(nextRaw, doc.lineEnding);
  return rebuild(
    doc,
    doc.blocks.map((block) => {
      if (block.id !== id) return block;
      // Preserve structural separation: when the original block ended with a line
      // ending (it is followed by more content), the replacement must too.
      if (
        normalized !== "" &&
        !normalized.endsWith("\n") &&
        (block.raw.endsWith("\n") || block.raw.endsWith("\r"))
      ) {
        normalized += doc.lineEnding;
      }
      return { ...block, raw: normalized };
    }),
  );
}

export function insertMarkdownMemoryBlock(
  doc: MarkdownMemoryDoc,
  raw: string,
  afterId?: string,
): MarkdownMemoryDoc {
  const normalized = normalizeEndings(raw, doc.lineEnding);
  const ids = doc.blocks.map((block) => block.id);
  const numeric = ids
    .map((value) => Number(value.replace("block-", "")))
    .filter((value) => Number.isFinite(value));
  const nextId = `block-${numeric.length === 0 ? 0 : Math.max(...numeric) + 1}`;
  const position =
    afterId === undefined ? -1 : doc.blocks.findIndex((block) => block.id === afterId);
  if (position === -1) {
    if (afterId !== undefined) return doc;
    // insert at start
    const first = doc.blocks[0];
    const gap = first === undefined ? "" : first.gap === "" ? doc.lineEnding + doc.lineEnding : "";
    const block: MarkdownMemoryBlock = { id: nextId, kind: "paragraph", gap, raw: normalized };
    return rebuild(doc, [block, ...doc.blocks]);
  }
  const following = doc.blocks[position + 1];
  const gap =
    following === undefined
      ? doc.lineEnding + doc.lineEnding
      : separated(following.gap === "" ? "" : following.gap, doc.lineEnding);
  const block: MarkdownMemoryBlock = {
    id: nextId,
    kind: "paragraph",
    gap: gap === "" ? doc.lineEnding + doc.lineEnding : gap,
    raw: normalized,
  };
  const next = [...doc.blocks];
  next.splice(position + 1, 0, block);
  // ensure the block after the inserted one still has separation
  if (following !== undefined && following.gap === "") {
    next[position + 2] = { ...following, gap: doc.lineEnding + doc.lineEnding };
  }
  return rebuild(doc, next);
}

export function removeMarkdownMemoryBlock(doc: MarkdownMemoryDoc, id: string): MarkdownMemoryDoc {
  const position = doc.blocks.findIndex((block) => block.id === id);
  if (position === -1) return doc;
  const next = doc.blocks.filter((block) => block.id !== id);
  return rebuild(doc, next);
}

export function moveMarkdownMemoryBlock(
  doc: MarkdownMemoryDoc,
  id: string,
  direction: "up" | "down",
): MarkdownMemoryDoc {
  const position = doc.blocks.findIndex((block) => block.id === id);
  if (position === -1) return doc;
  const target = direction === "up" ? position - 1 : position + 1;
  if (target < 0 || target >= doc.blocks.length) return doc;
  const next = [...doc.blocks];
  const moving = next[position]!;
  next[position] = next[target]!;
  next[target] = moving;
  // keep valid separation: any directly adjacent non-empty pair gets a blank-line gap
  for (let i = 1; i < next.length; i += 1) {
    const previous = next[i - 1]!;
    const current = next[i]!;
    if (previous.raw.trim() !== "" && current.raw.trim() !== "" && current.gap === "") {
      next[i] = { ...current, gap: doc.lineEnding + doc.lineEnding };
    }
  }
  return rebuild(doc, next);
}

export function toggleMarkdownChecklistLine(blockRaw: string, lineIndex: number): string {
  const lines = splitLines(blockRaw);
  const line = lines[lineIndex];
  if (line === undefined) return blockRaw;
  const toggled = line.text.replace(
    /^(\s*[-*+][ \t]+\[)( |x|X)(\])/,
    (_match, open: string, mark: string, close: string) =>
      `${open}${mark === " " ? "x" : " "}${close}`,
  );
  if (toggled === line.text) return blockRaw;
  let out = "";
  for (let i = 0; i < lines.length; i += 1) {
    const current = lines[i]!;
    out += (i === lineIndex ? toggled : current.text) + current.ending;
  }
  return out;
}

export function markdownMemoryByteLength(source: string): number {
  return new TextEncoder().encode(source).length;
}

export function hasExternalMemoryConflict(input: {
  readonly baselineMemory: string;
  readonly draftMemory: string;
  readonly latestServerMemory: string | undefined;
}): boolean {
  const { baselineMemory, draftMemory, latestServerMemory } = input;
  if (latestServerMemory === undefined) return false;
  if (draftMemory === baselineMemory) return false;
  if (latestServerMemory === baselineMemory) return false;
  return latestServerMemory !== draftMemory;
}

export type MarkdownMemoryInlineSpan =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "bold"; readonly text: string }
  | { readonly type: "italic"; readonly text: string }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "strike"; readonly text: string }
  | { readonly type: "link"; readonly text: string; readonly url: string }
  | { readonly type: "imagePlaceholder"; readonly alt: string };

const INLINE_PATTERN =
  /!\[([^\]]*)\]\(([^)\s]+)[^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*]+)\*|_([^_]+)_/g;

const isSafeUrl = (url: string): boolean => /^https?:\/\//i.test(url);

export function parseMarkdownMemoryInline(text: string): MarkdownMemoryInlineSpan[] {
  const spans: MarkdownMemoryInlineSpan[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > last) {
      spans.push({ type: "text", text: text.slice(last, index) });
    }
    if (match[1] !== undefined) {
      spans.push({ type: "imagePlaceholder", alt: match[1] });
    } else if (match[3] !== undefined) {
      const url = match[4]!;
      if (isSafeUrl(url)) {
        spans.push({ type: "link", text: match[3], url });
      } else {
        spans.push({ type: "text", text: match[3] });
      }
    } else if (match[5] !== undefined) {
      spans.push({ type: "code", text: match[5] });
    } else if (match[6] !== undefined) {
      spans.push({ type: "bold", text: match[6] });
    } else if (match[7] !== undefined) {
      spans.push({ type: "bold", text: match[7] });
    } else if (match[8] !== undefined) {
      spans.push({ type: "strike", text: match[8] });
    } else if (match[9] !== undefined) {
      spans.push({ type: "italic", text: match[9] });
    } else if (match[10] !== undefined) {
      spans.push({ type: "italic", text: match[10] });
    }
    last = index + match[0].length;
  }
  if (last < text.length) {
    spans.push({ type: "text", text: text.slice(last) });
  }
  return spans;
}

export function parseMarkdownMemoryTable(
  raw: string,
): { headers: string[]; rows: string[][] } | null {
  const lines = splitLines(raw).map((line) => line.text);
  if (lines.length < 2) return null;
  if (!tableDelimiterMatch(lines[1]!)) return null;
  const splitRow = (line: string): string[] => {
    let value = line.trim();
    if (value.startsWith("|")) value = value.slice(1);
    if (value.endsWith("|")) value = value.slice(0, -1);
    return value.split("|").map((cell) => cell.trim());
  };
  const headers = splitRow(lines[0]!);
  const rows: string[][] = [];
  for (let i = 2; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    rows.push(splitRow(line));
  }
  return { headers, rows };
}

export interface MarkdownMemoryListItem {
  readonly lineIndex: number;
  readonly indent: number;
  readonly marker: string;
  readonly checked?: boolean;
  readonly text: string;
}

export function parseMarkdownMemoryListItems(raw: string): MarkdownMemoryListItem[] {
  const lines = splitLines(raw);
  const items: MarkdownMemoryListItem[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.text.match(/^(\s*)([-*+]|\d{1,9}[.)])[ \t]+(?:\[( |x|X)\][ \t]+)?(.*)$/);
    if (match === null) continue;
    const item: MarkdownMemoryListItem = {
      lineIndex: i,
      indent: match[1]!.length,
      marker: match[2]!,
      ...(match[3] !== undefined ? { checked: match[3] !== " " } : {}),
      text: match[4]!,
    };
    items.push(item);
  }
  return items;
}
