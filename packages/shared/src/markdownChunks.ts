import type { Nodes, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

// About one screen of rendered Markdown.
const PIECE_TARGET_CHARS = 4 * 1024;
// One block past this is too slow to render at once.
const PIECE_MAX_CHARS = 128 * 1024;
const SHARED_DEFINITIONS_MAX_CHARS = 16 * 1024;
// Pull request bodies are anyone's text, and deep nesting can take 20 ms per KB to parse.
const FLOW_PARSE_BUDGET_CHARS = 16 * 1024;
const FLOW_SCAN_BUDGET_CHARS = 64 * 1024;
// Charge for parser startup even when a piece is only a few characters long.
const MIN_FLOW_PARSE_COST = 512;

// Blocks do not depend on the text inside them, and leaving it unparsed is about three times faster.
// Not `lineEnding`: without it micromark never gets past the end of a line.
const INLINE_CONSTRUCTS = [
  "attention",
  "autolink",
  "characterEscape",
  "characterReference",
  "codeText",
  "hardBreakEscape",
  "htmlText",
  "labelEnd",
  "labelStartImage",
  "labelStartLink",
];
function remarkBlocksOnly(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({ disable: { null: INLINE_CONSTRUCTS } });
}

const flowParser = unified().use(remarkParse).use(remarkGfm).freeze();
const blockParser = unified().use(remarkParse).use(remarkBlocksOnly).freeze();

export interface MarkdownPiece {
  readonly text: string;
  readonly lines: number;
  /** Link definitions in the piece, one line each. */
  readonly definitions: readonly string[];
}

function linkDefinitions(source: string, nodes: readonly RootContent[]): string[] {
  const definitions: string[] = [];
  // A loop, as nested quotes can go deeper than the call stack.
  const pending: Nodes[] = [...nodes].reverse();
  for (let node = pending.pop(); node; node = pending.pop()) {
    // This parser reads a one-word footnote, `[^1]: word`, as a link definition.
    if (node.type === "definition" && !node.identifier.startsWith("^")) {
      const definition = source.slice(node.position?.start.offset, node.position?.end.offset);
      // One that wraps inside a quote has the quote's marker on its later lines.
      definitions.push(definition.replace(/[ \t]*[\r\n][ \t\r\n>]*/g, " "));
    } else if ("children" in node) pending.push(...[...node.children].reverse());
  }
  return definitions;
}

/** Null for text nested so deep, such as thousands of `>`, that micromark overflows the stack. */
function parseOrNull(parser: typeof flowParser | typeof blockParser, source: string): Root | null {
  try {
    return parser.parse(source);
  } catch {
    return null;
  }
}

/** The whole top-level blocks from `start` on that fill about one screen; null when one is too large. */
function nextMarkdownPiece(
  text: string,
  start: number,
  maxChars = PIECE_MAX_CHARS,
): MarkdownPiece | null {
  for (let size = PIECE_TARGET_CHARS; size <= maxChars; size *= 2) {
    // Whole lines only: `#tag` cut to `#` would read as a heading.
    const end = start + size < text.length ? text.lastIndexOf("\n", start + size) + 1 : text.length;
    if (end <= start && end < text.length) continue;
    // remark-parse leaves a byte order mark out of its offsets.
    const bom = text.startsWith("\uFEFF", start) ? 1 : 0;
    const source = text.slice(start + bom, end);
    const root = parseOrNull(blockParser, source);
    if (root === null) return null;
    const nodes = root.children;
    let count = nodes.length;
    if (end < text.length) {
      // The last block may go on past `end`, and a definition before it may still gain a title.
      do count -= 1;
      while (count > 0 && nodes[count - 1]!.type === "definition");
      if (count <= 0) continue;
    }
    const next = nodes[count]?.position?.start;
    let cut = next?.offset ?? source.length;
    while (next && (source[cut - 1] === " " || source[cut - 1] === "\t")) cut -= 1;
    return {
      text: text.slice(start, start + bom + cut),
      lines: next ? next.line - 1 : (root.position?.end.line ?? 1),
      definitions: linkDefinitions(source, nodes.slice(0, count)),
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
  let parseBudget = FLOW_PARSE_BUDGET_CHARS;
  let scanBudget = FLOW_SCAN_BUDGET_CHARS;
  let start = 0;
  let precedingLines = 0;
  let kinds: ReturnType<typeof classifyFlowLines> | undefined;
  // The piece at `start`, or all that is left when its first block alone is past the budget.
  const nextPiece = (): Pick<MarkdownPiece, "text" | "lines"> => {
    scanBudget -= PIECE_TARGET_CHARS;
    const piece = nextMarkdownPiece(source, start, FLOW_PARSE_BUDGET_CHARS);
    if (piece) scanBudget -= Math.max(piece.text.length - PIECE_TARGET_CHARS, 0);
    return piece ?? { text: source.slice(start), lines: Infinity };
  };
  let piece =
    source.length <= FLOW_PARSE_BUDGET_CHARS ? { text: source, lines: Infinity } : nextPiece();

  return (line: number) => {
    while (line > precedingLines + piece.lines) {
      if (scanBudget <= 0) return undefined;
      precedingLines += piece.lines;
      start += piece.text.length;
      piece = nextPiece();
      kinds = undefined;
    }
    if (kinds === undefined) {
      if (parseBudget < MIN_FLOW_PARSE_COST) return undefined;
      // Of a block past the budget, the lines that still fit in it.
      const text =
        piece.text.length <= parseBudget
          ? piece.text
          : piece.text.slice(0, piece.text.lastIndexOf("\n", parseBudget) + 1);
      parseBudget -= Math.max(text.length, MIN_FLOW_PARSE_COST);
      kinds = classifyFlowLines(text);
      if (text.length < piece.text.length) {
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
  const nodes: Nodes[] = [...(parseOrNull(flowParser, source)?.children ?? [])];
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
