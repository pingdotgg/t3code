import type { Nodes } from "mdast";
import { parse, preprocess } from "micromark";
import { subtokenize } from "micromark-util-subtokenize";
import type { Event } from "micromark-util-types";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

// About one screen of rendered Markdown.
const PIECE_TARGET_CHARS = 4 * 1024;
// One block past this is too slow to render at once.
const PIECE_MAX_CHARS = 128 * 1024;
const SHARED_DEFINITIONS_MAX_CHARS = 16 * 1024;
// Pull request bodies are anyone's text, and deep nesting can take 20 ms per KB to parse.
const FLOW_PARSE_BUDGET_CHARS = 16 * 1024;
const FLOW_SCAN_MAX_CHARS = 64 * 1024;
// Charge for parser startup even when a piece is only a few characters long.
const MIN_FLOW_PARSE_COST = 512;

const flowParser = unified().use(remarkParse).use(remarkGfm).freeze();

/** Read just the candidate definition, including lazy lines and indented paragraphs.
 * Bound the parse so selecting text never reparses the entire remainder of a large file. */
export function markdownDefinitionAt(source: string, start: number) {
  const candidate = source.slice(start, start + FLOW_PARSE_BUDGET_CHARS);
  const boundary = /\n(?= {0,3}\[[^\]\n]+\]:|[ \t]*\n(?! {4}|\t))/.exec(candidate);
  if (!boundary && start + candidate.length < source.length) return undefined;
  try {
    const node = flowParser.parse(candidate.slice(0, boundary?.index)).children[0];
    if (node?.type !== "definition" && node?.type !== "footnoteDefinition") return undefined;
    const end = node.position?.end.offset;
    return end === undefined ? undefined : { type: node.type, end: start + end };
  } catch {
    // Deeply nested Markdown can overflow micromark's stack.
    return undefined;
  }
}

interface Blocks {
  /** Where each top-level block starts; `line` is 1-based. */
  readonly starts: ReadonlyArray<{
    readonly offset: number;
    readonly line: number;
    readonly isDefinition: boolean;
  }>;
  /** Link definitions, nested ones too, as `[start, end)`. */
  readonly definitions: ReadonlyArray<readonly [number, number]>;
  readonly endLine: number;
}

/**
 * The blocks remark finds, about ten times as fast: nearly all of its time goes to the text inside
 * them and to its tree. Null for text nested so deep, such as thousands of `>`, that micromark
 * overflows the stack.
 */
function readBlocks(source: string): Blocks | null {
  let events: Event[];
  try {
    events = parse()
      .document()
      .write(preprocess()(source, undefined, true));
    // Once reaches paragraphs and definitions; twice would read the text in them.
    subtokenize(events);
  } catch {
    return null;
  }
  // micromark leaves a byte order mark out of its offsets.
  const bom = source.startsWith("\uFEFF") ? 1 : 0;
  const starts: Array<Blocks["starts"][number]> = [];
  const definitions: Array<Blocks["definitions"][number]> = [];
  let depth = 0;
  for (const [kind, { type, start, end }] of events) {
    // Holds a paragraph and the definitions before it.
    if (type === "content") continue;
    if (kind === "exit") {
      depth -= 1;
      continue;
    }
    const isDefinition = type === "definition";
    if (isDefinition) definitions.push([start.offset + bom, end.offset + bom]);
    // The blank lines that end a list, with their indentation, come after it.
    if (depth === 0 && !type.startsWith("line") && type !== "listItemIndent") {
      let offset = start.offset + bom;
      while (source[offset - 1] === " " || source[offset - 1] === "\t") offset -= 1;
      starts.push({ offset, line: start.line, isDefinition });
    }
    depth += 1;
  }
  return { starts, definitions, endLine: events.at(-1)?.[1].end.line ?? 1 };
}

export interface MarkdownPiece {
  readonly text: string;
  readonly lines: number;
  /** Link definitions in the piece, one line each. */
  readonly definitions: readonly string[];
}

/** The whole top-level blocks from `start` on that fill about one screen; null when one is too large. */
function nextMarkdownPiece(text: string, start: number): MarkdownPiece | null {
  for (let size = PIECE_TARGET_CHARS; size <= PIECE_MAX_CHARS; size *= 2) {
    // Whole lines only: `#tag` cut to `#` would read as a heading.
    const end = start + size < text.length ? text.lastIndexOf("\n", start + size) + 1 : text.length;
    if (end <= start && end < text.length) continue;
    const source = text.slice(start, end);
    const blocks = readBlocks(source);
    if (blocks === null) return null;
    let count = blocks.starts.length;
    if (end < text.length) {
      // The last block may go on past `end`, and a definition before it may still gain a title.
      do count -= 1;
      while (count > 0 && blocks.starts[count - 1]!.isDefinition);
      if (count <= 0) continue;
    }
    const next = blocks.starts[count];
    const cut = next?.offset ?? source.length;
    return {
      text: source.slice(0, cut),
      lines: next ? next.line - 1 : blocks.endLine,
      definitions: blocks.definitions
        .filter(([at]) => at < cut)
        .map(([from, to]) => source.slice(from, to))
        // This parser reads a one-word footnote, `[^1]: word`, as a link definition.
        .filter((definition) => !definition.startsWith("[^"))
        // One that wraps inside a quote has the quote's marker on its later lines.
        .map((definition) => definition.replace(/[ \t]*[\r\n][ \t\r\n>]*/g, " ")),
    };
  }
  return null;
}

export interface MarkdownSplit {
  readonly pieces: readonly MarkdownPiece[];
  /** Link definitions from every piece, so a reference resolves outside its own. */
  readonly definitions: string;
  /** How much of the text `pieces` covers. */
  readonly end: number;
  /** A block is too large to render, so the split stopped there. */
  readonly tooLarge: boolean;
}

/**
 * Cuts Markdown between top-level blocks, for a renderer that parses each piece on its own.
 * Stops after `budgetMs`; pass the result back as `previous` to go on from there.
 */
export function splitMarkdown(
  text: string,
  { previous, budgetMs = Infinity }: { previous?: MarkdownSplit; budgetMs?: number } = {},
): MarkdownSplit {
  const pieces = previous ? [...previous.pieces] : [];
  let definitions = previous?.definitions ?? "";
  let end = previous?.end ?? 0;
  const deadline = performance.now() + budgetMs;
  do {
    const piece = nextMarkdownPiece(text, end);
    if (piece === null) return { pieces, definitions, end, tooLarge: true };
    pieces.push(piece);
    end += piece.text.length;
    for (const definition of piece.definitions) {
      if (definitions.length + definition.length < SHARED_DEFINITIONS_MAX_CHARS)
        definitions += `${definition}\n`;
    }
  } while (end < text.length && performance.now() < deadline);
  return { pieces, definitions, end, tooLarge: false };
}

/** Leads a piece with the file's definitions: the first of a label wins, as in the whole file. */
export function withMarkdownDefinitions(text: string, definitions: string): string {
  return definitions ? `${definitions}\n${text}` : text;
}

// "inline-code" is a paragraph line that starts inside a code span opened on an earlier line,
// "comment" a line that starts inside an HTML comment opened on an earlier one.
// "code-end" is the last non-blank line of a code block nested in a list item or quote.
type FlowLineKind = "indented-code" | "paragraph" | "inline-code" | "comment" | "code-end";

/** Classifies candidate lines in ascending, 1-based order, with one parse budget per document. */
export function markdownFlowLineLookup(source: string) {
  const isWhole = source.length <= FLOW_SCAN_MAX_CHARS;
  const scanned = isWhole
    ? source
    : source.slice(0, source.lastIndexOf("\n", FLOW_SCAN_MAX_CHARS) + 1);
  const starts = source.length > FLOW_PARSE_BUDGET_CHARS ? (readBlocks(scanned)?.starts ?? []) : [];
  let parseBudget = FLOW_PARSE_BUDGET_CHARS;
  let precedingLines = 0;
  let start = 0;
  let next = 0;
  let end = 0;
  let endLine = 0;
  let kinds: ReturnType<typeof classifyFlowLines> | undefined;
  /** The whole blocks from `end` on that fill about one screen, or one larger block. */
  const nextPiece = () => {
    start = end;
    precedingLines = endLine;
    kinds = undefined;
    next += 1;
    while (
      next < starts.length &&
      (starts[next + 1]?.offset ?? scanned.length) - start <= PIECE_TARGET_CHARS
    )
      next += 1;
    end = starts[next]?.offset ?? scanned.length;
    endLine = next < starts.length ? starts[next]!.line - 1 : Infinity;
  };
  nextPiece();
  const scannedLines = isWhole ? Infinity : scanned.split(/\r\n?|\n/u).length - 1;

  return (line: number) => {
    if (line > scannedLines) return undefined;
    while (line > endLine) nextPiece();
    if (kinds === undefined) {
      if (parseBudget < MIN_FLOW_PARSE_COST) return undefined;
      // Of a block past the budget, the lines that still fit in it.
      const cut =
        end - start <= parseBudget ? end : scanned.lastIndexOf("\n", start + parseBudget) + 1;
      const text = scanned.slice(start, cut);
      parseBudget -= Math.max(text.length, MIN_FLOW_PARSE_COST);
      kinds = classifyFlowLines(text);
      if (cut < end || (end === scanned.length && !isWhole)) {
        // Nested code that reaches the cut may go on past it.
        const cutLine = text.trimEnd().split(/\r\n?|\n/u).length;
        if (kinds.get(cutLine) === "code-end") kinds.delete(cutLine);
      }
    }
    return kinds.get(line - precedingLines);
  };
}

function classifyFlowLines(source: string) {
  const kinds = new Map<number, FlowLineKind>();
  const nodes: Nodes[] = [];
  try {
    nodes.push(...flowParser.parse(source).children);
  } catch {
    // Nested too deep for micromark's stack.
  }
  const topLevelCount = nodes.length;
  const bomOffset = source.startsWith("\uFEFF") ? 1 : 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const position = node.position;
    if (node.type === "paragraph" && position) {
      for (let line = position.start.line; line <= position.end.line; line++) {
        kinds.set(line, "paragraph");
      }
      if (position.end.line > position.start.line) nodes.push(...node.children);
    } else if (node.type === "inlineCode" && position) {
      for (let line = position.start.line + 1; line <= position.end.line; line++) {
        kinds.set(line, "inline-code");
      }
    } else if (node.type === "html" && position && node.value.startsWith("<!--")) {
      for (let line = position.start.line + 1; line <= position.end.line; line++) {
        kinds.set(line, "comment");
      }
    } else if (node.type === "code" && position && i < topLevelCount) {
      // From the line start, so a fence indented one to three spaces counts too.
      const first = source[(position.start.offset ?? 0) - position.start.column + 1 + bomOffset];
      if (first !== " " && first !== "\t") continue;
      for (let line = position.start.line; line <= position.end.line; line++) {
        kinds.set(line, "indented-code");
      }
    } else if (node.type === "code" && position) {
      // Nested code ends on its last non-blank line, closer or not. A fence's first line opens it;
      // an indented block's first line is already code.
      const start = (position.start.offset ?? 0) + bomOffset;
      const text = source.slice(start, (position.end.offset ?? 0) + bomOffset).trimEnd();
      const last = position.start.line + text.split(/\r\n?|\n/u).length - 1;
      const first = position.start.line + (source[start] === " " || source[start] === "\t" ? 0 : 1);
      for (let at = first; at < last; at++) kinds.set(at, "indented-code");
      kinds.set(last, "code-end");
    } else if ("children" in node) nodes.push(...node.children);
  }
  return kinds;
}
