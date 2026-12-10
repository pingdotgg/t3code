import { SpacePageId, spaceTableMarkdown, type SpaceBlock } from "@t2code/contracts/spaces";

import { isSpaceTableBlock } from "./values.ts";

const SAFE_LINK = /^(?:https?:|mailto:)/i;
const LIST_TYPES: ReadonlySet<string> = new Set([
  "bulleted_item",
  "numbered_item",
  "todo_item",
  "toggle",
]);

export interface SpaceMarkdownRenderOptions {
  readonly titles?: ReadonlyMap<SpacePageId, string>;
}

interface Run {
  readonly text: string;
  readonly code: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly href: string | null;
}

interface Node {
  readonly block: SpaceBlock;
  readonly children: Node[];
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function runsOf(block: SpaceBlock): Run[] {
  return parseRuns(record(block.content)?.runs);
}

function parseRuns(value: unknown): Run[] {
  return list(value).flatMap((raw): Run[] => {
    const run = record(raw);
    if (run === null || typeof run.text !== "string") return [];
    const marks = list(run.marks).flatMap((entry) => {
      const found = record(entry);
      return found === null ? [] : [found];
    });
    const has = (type: string) => marks.some((found) => found.type === type);
    const link = marks.find((found) => found.type === "link");
    const href = typeof link?.href === "string" && SAFE_LINK.test(link.href) ? link.href : null;
    return [
      {
        text: run.text,
        code: has("code"),
        bold: has("bold"),
        italic: has("italic"),
        strike: has("strike"),
        href,
      },
    ];
  });
}

const contentString = (block: SpaceBlock, key: string) => {
  const value = record(block.content)?.[key];
  return typeof value === "string" ? value : "";
};

function captionOf(block: SpaceBlock): string {
  return list(record(block.content)?.caption)
    .map((raw) => record(raw)?.text)
    .filter((text): text is string => typeof text === "string")
    .join("");
}

function escapeText(text: string): string {
  return text
    .replace(/[\\*`[\]~]/g, "\\$&")
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_")
    .replace(/<(?=[A-Za-z/!?])/g, "\\<")
    .replace(/&(?=#|[A-Za-z][A-Za-z0-9]*;)/g, "\\&");
}

const LINE_START: readonly [RegExp, string][] = [
  [/^(\s*)([-+*])(?=\s|$)/, "$1\\$2"],
  [/^(\s*)(\d{1,9})([.)])(?=\s|$)/, "$1$2\\$3"],
  [/^(\s*)(#{1,6}(?=\s|$)|>)/, "$1\\$2"],
  [/^(\s*)(=+|-+|_+)\s*$/, "$1\\$2"],
];

function escapeLineStarts(line: string): string {
  for (const [pattern, replacement] of LINE_START) {
    if (pattern.test(line)) return line.replace(pattern, replacement);
  }
  return line;
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const fence = "`".repeat(longest + 1);
  const pad =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "");
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function emphasisOf(run: Run): string[] {
  return [run.bold ? "**" : "", run.italic ? "_" : "", run.strike ? "~~" : ""].filter(
    (delimiter) => delimiter !== "",
  );
}

function renderEmphasis(runs: readonly Run[]): string {
  let out = "";
  let open: string[] = [];
  const close = (delimiters: readonly string[]) => {
    if (delimiters.length === 0) return;
    const trailing = /\s*$/.exec(out)![0];
    out =
      out.slice(0, out.length - trailing.length) + [...delimiters].reverse().join("") + trailing;
  };
  for (const run of runs) {
    const body = run.code ? codeSpan(run.text) : escapeText(run.text);
    if (run.text.trim() === "") {
      out += body;
      continue;
    }
    const wanted = emphasisOf(run);
    let keep = 0;
    while (keep < open.length && open[keep] === wanted[keep]) keep += 1;
    close(open.slice(keep));
    open = open.slice(0, keep);
    const opening = wanted.slice(keep);
    const lead = /^\s*/.exec(body)![0];
    out += lead + opening.join("") + body.slice(lead.length);
    open = wanted;
  }
  close(open);
  return out;
}

function linkDestination(href: string): string {
  return /[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, encodeURIComponent)}>` : href;
}

function renderRuns(runs: readonly Run[]): string {
  const segments: { href: string | null; runs: Run[] }[] = [];
  for (const run of runs) {
    const last = segments.at(-1);
    if (last !== undefined && last.href === run.href) last.runs.push(run);
    else segments.push({ href: run.href, runs: [run] });
  }
  return segments
    .map((segment) => {
      const text = renderEmphasis(segment.runs);
      return segment.href === null || text.trim() === ""
        ? text
        : `[${text}](${linkDestination(segment.href)})`;
    })
    .join("");
}

function renderInline(runs: readonly Run[]): string {
  return renderRuns(runs).split("\n").map(escapeLineStarts).join("\\\n");
}

const prefixLines = (text: string, prefix: string) =>
  text
    .split("\n")
    .map((line) => (line === "" ? prefix.trimEnd() : prefix + line))
    .join("\n");

const indentLines = (text: string, width: number) =>
  text
    .split("\n")
    .map((line) => (line === "" ? line : " ".repeat(width) + line))
    .join("\n");

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, " ");

function buildTree(blocks: readonly SpaceBlock[]): Node[] {
  const nodes = new Map<string, Node>();
  for (const block of blocks) nodes.set(block.id, { block, children: [] });
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    const parent = node.block.parentId === null ? undefined : nodes.get(node.block.parentId);
    (parent?.children ?? roots).push(node);
  }
  const byOrder = (left: Node, right: Node) =>
    left.block.order < right.block.order ? -1 : left.block.order > right.block.order ? 1 : 0;
  for (const node of nodes.values()) node.children.sort(byOrder);
  return roots.sort(byOrder);
}

const quoted = (text: string) => prefixLines(text, "> ");

interface Chunk {
  readonly text: string;
  readonly item: boolean;
}

function renderNodes(nodes: readonly Node[], options: SpaceMarkdownRenderOptions): string {
  const chunks: Chunk[] = [];
  let number = 0;
  for (const node of nodes) {
    number = node.block.type === "numbered_item" ? number + 1 : 0;
    chunks.push(...renderNode(node, number, options));
  }
  return chunks
    .filter((chunk) => chunk.text !== "")
    .map((chunk, index, all) => {
      const joiner = index === 0 ? "" : chunk.item && all[index - 1]!.item ? "\n" : "\n\n";
      return joiner + chunk.text;
    })
    .join("");
}

function renderItem(node: Node, number: number, options: SpaceMarkdownRenderOptions): Chunk {
  const { block } = node;
  const marker =
    block.type === "numbered_item"
      ? `${number}. `
      : block.type === "todo_item"
        ? `- [${record(block.content)?.checked === true ? "x" : " "}] `
        : "- ";
  const text = renderInline(runsOf(block));
  const head = (marker + text).trimEnd();
  const [first, ...rest] = head
    .split("\n")
    .map((line, index) => (index === 0 ? line : indentLines(line, marker.length)));
  const children = renderNodes(node.children, options);
  const childrenFirstIsItem =
    node.children[0] !== undefined && LIST_TYPES.has(node.children[0].block.type);
  const body = [first, ...rest].join("\n");
  return {
    text:
      children === ""
        ? body
        : `${body}${childrenFirstIsItem ? "\n" : "\n\n"}${indentLines(children, marker.length)}`,
    item: true,
  };
}

function renderBookmark(block: SpaceBlock): Chunk[] {
  const url = contentString(block, "url");
  if (url === "") return [];
  const title = escapeText(oneLine(contentString(block, "title"))).trim();
  const description = escapeLineStarts(
    escapeText(oneLine(contentString(block, "description"))).trim(),
  );
  const link =
    title === "" && !/[\s<>]/.test(url)
      ? `<${url}>`
      : `[${title === "" ? escapeText(url) : title}](${linkDestination(url)})`;
  return [
    { text: link, item: false },
    ...(description === "" ? [] : [{ text: description, item: false }]),
  ];
}

function renderNode(node: Node, number: number, options: SpaceMarkdownRenderOptions): Chunk[] {
  const { block } = node;
  const single = (text: string): Chunk[] => [{ text, item: false }];
  switch (block.type) {
    case "heading": {
      const level = record(block.content)?.level;
      const depth = level === 1 || level === 2 || level === 3 ? level : 2;
      const text = oneLine(renderInline(runsOf(block)));
      return text === "" ? [] : single(`${"#".repeat(depth)} ${text}`);
    }
    case "paragraph":
      return single(renderInline(runsOf(block)));
    case "quote":
      return single(quoted(renderInline(runsOf(block))));
    case "callout": {
      const icon = contentString(block, "icon");
      return single(quoted(`${icon === "" ? "" : `${icon} `}${renderInline(runsOf(block))}`));
    }
    case "bulleted_item":
    case "numbered_item":
    case "todo_item":
    case "toggle":
      return [renderItem(node, number, options)];
    case "code": {
      const text = contentString(block, "text");
      const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
      const fence = "`".repeat(Math.max(3, longest + 1));
      const language = contentString(block, "language").replace(/[\s`]/g, "");
      return single(`${fence}${language}\n${text}\n${fence}`);
    }
    case "divider":
      return single("---");
    case "image":
    case "pdf":
    case "video": {
      const label = block.type === "image" ? "Image" : block.type === "pdf" ? "PDF" : "Video";
      const caption = escapeText(oneLine(captionOf(block))).trim();
      return single(caption === "" ? `[${label}]` : `[${label}: ${caption}]`);
    }
    case "child_page": {
      const pageId = contentString(block, "pageId");
      const title = options.titles?.get(SpacePageId.make(pageId));
      return single(`[Sub-page: ${escapeText(oneLine(title?.trim() || "Untitled page"))}]`);
    }
    case "database":
      return single("[Database]");
    case "tabs":
      return node.children.flatMap((pane) => renderNode(pane, 0, options));
    case "tab_pane": {
      const title = oneLine(escapeText(contentString(block, "title"))).trim();
      const body = renderNodes(node.children, options);
      return single(
        [title === "" ? "" : `### ${title}`, body].filter((part) => part !== "").join("\n\n"),
      );
    }
    case "synced_block":
      return single(renderNodes(node.children, options));
    case "synced_ref":
      return single("[Synced block]");
    case "table":
      return isSpaceTableBlock(block)
        ? single(spaceTableMarkdown(block.content, (cell) => renderRuns(parseRuns(cell))))
        : [];
    case "bookmark":
      return renderBookmark(block);
    case "column_list":
      return node.children.flatMap((column) => renderNode(column, 0, options));
    case "column":
      return single(renderNodes(node.children, options));
    default:
      return [];
  }
}

/** Spaces blocks (a page or a selection, in any order) as Markdown. */
export function spaceBlocksToMarkdown(
  blocks: readonly SpaceBlock[],
  options: SpaceMarkdownRenderOptions = {},
): string {
  return renderNodes(buildTree(blocks), options);
}
