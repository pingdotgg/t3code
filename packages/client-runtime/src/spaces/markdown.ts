import type { Blockquote, List, PhrasingContent, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { spaceTableChunks } from "./markdownTable.ts";
import {
  SpaceBlockId,
  spaceNestingAllowed,
  type SpaceBlock,
  type SpaceMark,
  type SpaceRichRun,
  type SpaceRichText,
} from "@t2code/contracts/spaces";

const DEFAULT_MAX_BLOCK_BYTES = 32_768;
const DEFAULT_MAX_DEPTH = 16;
const BLOCK_OVERHEAD_BYTES = 1_024;
const SAFE_LINK = /^(?:https?:|mailto:)/i;
const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\r?\n?/i;
const ALERT_ICONS: Readonly<Record<string, string>> = {
  NOTE: "💡",
  TIP: "💡",
  IMPORTANT: "❗",
  WARNING: "⚠️",
  CAUTION: "🛑",
};

const parser = unified().use(remarkParse).use(remarkGfm);
const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).length;

export interface SpaceMarkdownOptions {
  readonly mintId: () => SpaceBlockId;
  readonly maxBlocks: number;
  readonly maxBlockBytes?: number;
  readonly maxDepth?: number;
  /** Turn GFM tables into table blocks; off keeps them as Markdown code blocks. */
  readonly tables?: boolean;
}

export interface SpaceMarkdownBlocks {
  readonly blocks: SpaceBlock[];
  readonly truncated: boolean;
}

/** Evenly spaced ranks inside the 128-bit space the editor allocates from. */
const rank = (index: number) => (BigInt(index + 1) << 100n).toString(16).padStart(32, "0");

const mark = (type: string, extra: Record<string, string> = {}): SpaceMark => ({
  type,
  version: 1,
  ...extra,
});

const markKey = (marks: readonly SpaceMark[]) => JSON.stringify(marks);

function normalizeRuns(runs: readonly SpaceRichRun[]): SpaceRichText {
  const merged: SpaceRichRun[] = [];
  for (const run of runs) {
    if (run.text === "") continue;
    const last = merged.at(-1);
    if (last !== undefined && markKey(last.marks) === markKey(run.marks)) {
      merged[merged.length - 1] = { ...last, text: last.text + run.text };
    } else {
      merged.push(run);
    }
  }
  return merged;
}

function trimRuns(runs: SpaceRichText): SpaceRichText {
  const first = runs[0];
  const last = runs.at(-1);
  if (first === undefined || last === undefined) return runs;
  const trimmed = runs.slice();
  trimmed[0] = { ...first, text: first.text.replace(/^\s+/, "") };
  const end = trimmed.length - 1;
  trimmed[end] = { ...trimmed[end]!, text: trimmed[end]!.text.replace(/\s+$/, "") };
  return normalizeRuns(trimmed);
}

function inlineRuns(
  nodes: readonly PhrasingContent[],
  marks: readonly SpaceMark[] = [],
): SpaceRichRun[] {
  return nodes.flatMap((node): SpaceRichRun[] => {
    switch (node.type) {
      case "text":
        return [{ text: node.value.replace(/[ \t]*\r?\n[ \t]*/g, " "), marks: [...marks] }];
      case "inlineCode":
        return [{ text: node.value, marks: [...marks, mark("code")] }];
      case "break":
        return [{ text: "\n", marks: [...marks] }];
      case "strong":
        return inlineRuns(node.children, [...marks, mark("bold")]);
      case "emphasis":
        return inlineRuns(node.children, [...marks, mark("italic")]);
      case "delete":
        return inlineRuns(node.children, [...marks, mark("strike")]);
      case "link":
        return inlineRuns(
          node.children,
          SAFE_LINK.test(node.url) ? [...marks, mark("link", { href: node.url })] : marks,
        );
      case "image":
        return [
          {
            text: node.alt || node.url,
            marks: SAFE_LINK.test(node.url)
              ? [...marks, mark("link", { href: node.url })]
              : [...marks],
          },
        ];
      case "html":
        return [{ text: /^<br\s*\/?>$/i.test(node.value) ? "\n" : node.value, marks: [...marks] }];
      case "linkReference":
        return inlineRuns(node.children, marks);
      case "footnoteReference":
        return [{ text: `[^${node.identifier}]`, marks: [...marks] }];
      case "imageReference":
        return [{ text: node.alt || node.identifier, marks: [...marks] }];
      default:
        return [];
    }
  });
}

const runsOf = (nodes: readonly PhrasingContent[]) => trimRuns(normalizeRuns(inlineRuns(nodes)));

function plainText(node: RootContent | Root): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "code":
    case "html":
      return node.value;
    case "break":
      return "\n";
    case "list":
    case "blockquote":
    case "listItem":
    case "table":
    case "tableRow":
      return node.children.map(plainText).join("\n");
    default:
      return "children" in node ? node.children.map(plainText).join("") : "";
  }
}

function stripFrontMatter(markdown: string): string {
  const match = /^---[ \t]*\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (match === null || !/^[A-Za-z0-9_-]+[ \t]*:/m.test(match[1]!.trimStart())) return markdown;
  return markdown.slice(match[0].length);
}

/** Longest prefix of `text` that fits `budget` JSON bytes, cut after a line break when it can. */
function fittingLength(text: string, budget: number): number {
  let used = 0;
  let end = 0;
  let lastBreak = 0;
  for (const char of text) {
    const cost = byteLength(JSON.stringify(char)) - 2;
    if (used + cost > budget && end > 0) break;
    used += cost;
    end += char.length;
    if (char === "\n") lastBreak = end;
  }
  return end < text.length && lastBreak > 0 ? lastBreak : end;
}

function splitText(text: string, budget: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest !== "") {
    const length = fittingLength(rest, budget);
    parts.push(rest.slice(0, length));
    rest = rest.slice(length);
  }
  return parts;
}

function splitRuns(runs: SpaceRichText, budget: number): SpaceRichText[] {
  const chunks: SpaceRichRun[][] = [[]];
  let used = 0;
  for (const run of runs) {
    let rest = run.text;
    const overhead = byteLength(JSON.stringify({ ...run, text: "" }));
    while (rest !== "") {
      const room = budget - used - overhead;
      if (room < 8 && chunks.at(-1)!.length > 0) {
        chunks.push([]);
        used = 0;
        continue;
      }
      const length = fittingLength(rest, Math.max(room, 8));
      chunks.at(-1)!.push({ ...run, text: rest.slice(0, length) });
      used += overhead + byteLength(JSON.stringify(rest.slice(0, length))) - 2;
      rest = rest.slice(length);
    }
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

interface Parent {
  readonly id: SpaceBlockId;
  readonly type: string;
}
/** Ancestors, nearest first. */
type Chain = readonly Parent[];

/** Markdown to Spaces blocks, parent first in document order. */
export function spaceBlocksFromMarkdown(
  markdown: string,
  options: SpaceMarkdownOptions,
): SpaceMarkdownBlocks {
  const source = stripFrontMatter(markdown);
  const maxBlockBytes = options.maxBlockBytes ?? DEFAULT_MAX_BLOCK_BYTES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const blocks: SpaceBlock[] = [];
  const counts = new Map<string, number>();
  let truncated = false;

  const place = (type: string, chain: Chain): Chain => {
    let parents = chain;
    while (
      parents.length > 0 &&
      (parents.length >= maxDepth ||
        !spaceNestingAllowed(
          type,
          parents.map((parent) => parent.type),
        ))
    ) {
      parents = parents.slice(1);
    }
    return parents;
  };

  const push = (type: string, content: SpaceBlock["content"], chain: Chain): Chain | null => {
    if (blocks.length >= options.maxBlocks) {
      truncated = true;
      return null;
    }
    const parents = place(type, chain);
    const parentId = parents[0]?.id ?? null;
    const key = parentId ?? "";
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    const id = options.mintId();
    blocks.push({ id, parentId, order: rank(index), version: 1, type, content });
    return [{ id, type }, ...parents];
  };

  const fits = (type: string, content: SpaceBlock["content"]) =>
    byteLength(JSON.stringify({ type, content })) + BLOCK_OVERHEAD_BYTES <= maxBlockBytes;

  const emitText = (
    type: string,
    runs: SpaceRichText,
    extra: Record<string, string | number | boolean>,
    chain: Chain,
  ): Chain | null => {
    const content = { runs, ...extra };
    if (fits(type, content)) return push(type, content, chain);
    const [head, ...tail] = splitRuns(runs, maxBlockBytes - BLOCK_OVERHEAD_BYTES);
    const placed = push(type, { runs: head ?? [], ...extra }, chain);
    for (const part of tail) {
      if (placed === null) break;
      push("paragraph", { runs: part }, place("paragraph", chain));
    }
    return placed;
  };

  const emitCode = (text: string, language: string, chain: Chain) => {
    const content = { text, language };
    if (fits("code", content)) return push("code", content, chain);
    for (const part of splitText(
      text,
      maxBlockBytes - BLOCK_OVERHEAD_BYTES - byteLength(language),
    )) {
      if (push("code", { text: part.replace(/\n$/, ""), language }, chain) === null) return null;
    }
    return chain;
  };

  const emitTextOnly = (
    type: string,
    runs: SpaceRichText,
    chain: Chain,
    extra: Record<string, number> = {},
  ) => {
    if (runs.length > 0) emitText(type, runs, extra, chain);
  };

  const emitQuote = (node: Blockquote, chain: Chain) => {
    const [first, ...others] = node.children;
    const lead = first?.type === "paragraph" ? first.children[0] : undefined;
    const alert = lead?.type === "text" ? ALERT_MARKER.exec(lead.value) : null;
    if (first?.type === "paragraph" && lead?.type === "text" && alert !== null) {
      const body: PhrasingContent[] = [
        { ...lead, value: lead.value.slice(alert[0].length) },
        ...first.children.slice(1),
      ];
      const parts = [runsOf(body)];
      for (const next of others) {
        if (next.type === "paragraph") parts.push(runsOf(next.children));
      }
      const runs = normalizeRuns(
        parts.flatMap((part, index) =>
          index === 0 || part.length === 0 ? part : [{ text: "\n", marks: [] }, ...part],
        ),
      );
      emitText("callout", runs, { icon: ALERT_ICONS[alert[1]!.toUpperCase()]! }, chain);
      return;
    }
    for (const child of node.children) {
      for (const runs of quoteParts(child)) emitTextOnly("quote", runs, chain);
    }
  };

  const quoteParts = (node: RootContent): SpaceRichText[] => {
    switch (node.type) {
      case "paragraph":
      case "heading":
        return [runsOf(node.children)];
      case "blockquote":
        return node.children.flatMap(quoteParts);
      case "list":
        return node.children.flatMap((item) => item.children.flatMap(quoteParts));
      case "thematicBreak":
      case "definition":
      case "footnoteDefinition":
      case "yaml":
        return [];
      default: {
        const text = plainText(node).trim();
        return text === "" ? [] : [[{ text, marks: [] }]];
      }
    }
  };

  const emitList = (list: List, chain: Chain) => {
    for (const item of list.children) {
      if (blocks.length >= options.maxBlocks) {
        truncated = true;
        return;
      }
      const type =
        item.checked === null || item.checked === undefined
          ? list.ordered === true
            ? "numbered_item"
            : "bulleted_item"
          : "todo_item";
      const first = item.children[0];
      const lead = first?.type === "paragraph";
      const runs = lead ? runsOf(first.children) : [];
      const extra: Record<string, boolean> =
        type === "todo_item" ? { checked: item.checked === true } : {};
      const placed = emitText(type, runs, extra, chain);
      if (placed === null) return;
      emitNodes(lead ? item.children.slice(1) : item.children, placed);
    }
  };

  const emitNodes = (nodes: readonly RootContent[], chain: Chain) => {
    for (const node of nodes) {
      if (blocks.length >= options.maxBlocks) {
        truncated = true;
        return;
      }
      switch (node.type) {
        case "heading":
          emitTextOnly("heading", runsOf(node.children), chain, { level: Math.min(node.depth, 3) });
          break;
        case "paragraph":
          emitTextOnly("paragraph", runsOf(node.children), chain);
          break;
        case "blockquote":
          emitQuote(node, chain);
          break;
        case "list":
          emitList(node, chain);
          break;
        case "code":
          emitCode(node.value, node.lang ?? "", chain);
          break;
        case "thematicBreak":
          push("divider", {}, chain);
          break;
        case "table": {
          const chunks =
            options.tables === true
              ? spaceTableChunks(
                  node,
                  (cell) => runsOf(cell.children),
                  (rows) => fits("table", { headerRow: true, rows }),
                )
              : null;
          if (chunks === null) {
            emitCode(
              source.slice(node.position?.start.offset, node.position?.end.offset),
              "markdown",
              chain,
            );
          } else {
            for (const rows of chunks) {
              if (push("table", { headerRow: true, rows }, chain) === null) break;
            }
          }
          break;
        }
        case "html":
          emitTextOnly("paragraph", normalizeRuns([{ text: node.value.trim(), marks: [] }]), chain);
          break;
        default:
          break;
      }
    }
  };

  emitNodes(parser.parse(source).children, []);
  return { blocks, truncated };
}

const FENCE = /^ {0,3}(?:```|~~~)/m;
const MARKDOWN_LINE =
  /^ {0,3}(?:#{1,6}[ \t]+\S|[-*+][ \t]+\S|\d{1,9}[.)][ \t]+\S|>[ \t]?\S|(?:-{3,}|\*{3,}|_{3,})[ \t]*$|\|.+\|[ \t]*$)/;

/** Whether pasted plain text reads as Markdown block structure, not just inline marks. */
export function looksLikeMarkdown(text: string): boolean {
  if (FENCE.test(text)) return true;
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  return lines.length >= 2 && lines.some((line) => MARKDOWN_LINE.test(line));
}
