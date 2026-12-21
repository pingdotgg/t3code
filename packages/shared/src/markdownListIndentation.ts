import { keepLeadingWhitespace, keepsLeadingWhitespace } from "./markdownLeadingWhitespace.ts";
import { keepOrderedListNumbers, keepsOrderedListNumbers } from "./markdownOrderedListNumbers.ts";

interface MarkdownPosition {
  readonly start?: {
    readonly line?: number;
    readonly offset?: number;
  };
  readonly end?: {
    readonly line?: number;
    readonly offset?: number;
  };
}

interface MarkdownAstNode {
  readonly type: string;
  readonly identifier?: unknown;
  readonly value?: unknown;
  readonly position?: MarkdownPosition;
  spread?: boolean | null;
  children?: MarkdownAstNode[];
}

interface MarkdownFile {
  readonly value?: unknown;
}

interface MarkdownParser {
  parse(markdown: string): unknown;
}

interface RecoveredMarkdown {
  readonly blocks: MarkdownAstNode[];
  readonly source: string;
  readonly loose: boolean;
}

const INLINE_PARSE_PREFIX = "t3-markdown-inline-prefix ";
export const recoveredListItemBlocks = new WeakMap<object, ReadonlySet<object>>();

function isSameLineOverIndentedCode(
  node: MarkdownAstNode,
  parent: MarkdownAstNode | undefined,
  markdown: string,
): boolean {
  if (
    node.type !== "code" ||
    parent?.type !== "listItem" ||
    typeof node.value !== "string" ||
    !/^[\t ]/.test(node.value)
  ) {
    return false;
  }

  const nodeStart = node.position?.start;
  const parentStart = parent.position?.start;
  if (
    nodeStart?.line === undefined ||
    nodeStart.offset === undefined ||
    parentStart?.line === undefined ||
    parentStart.offset === undefined ||
    nodeStart.line !== parentStart.line
  ) {
    return false;
  }

  const sourceCharacter = markdown[nodeStart.offset];
  return sourceCharacter !== "`" && sourceCharacter !== "~";
}

function parseRecoveredMarkdown(value: string, parser: MarkdownParser, refs: string) {
  // Prefix block-looking input to parse inline extensions; retain later block children after blank lines.
  const source = `${refs}${INLINE_PARSE_PREFIX}${value}`;
  const document = parser.parse(source) as MarkdownAstNode;
  const blocks = document.children?.filter((n) => (n.position?.start?.offset ?? 0) >= refs.length);
  const block = blocks?.[0];
  const children = block?.children;
  const first = children?.[0];
  if (
    !blocks ||
    (block?.type !== "paragraph" && block?.type !== "heading") ||
    !children ||
    first?.type !== "text" ||
    typeof first.value !== "string" ||
    !first.value.startsWith(INLINE_PARSE_PREFIX)
  ) {
    return { blocks: [{ type: "text", value }], source };
  }

  const firstValue = first.value.slice(INLINE_PARSE_PREFIX.length);
  return {
    blocks: [
      {
        ...block,
        children: [...(firstValue ? [{ ...first, value: firstValue }] : []), ...children.slice(1)],
      },
      ...blocks.slice(1),
    ],
    source,
  };
}

/**
 * Indented code in an item starts five columns past the marker, so its tabs reach tab stops
 * measured from there. Expands the leading tabs up to the first line's content as the source
 * columns place them, since the recovered text is measured again from column zero.
 */
export function expandIndentedCodeTabs(value: string, source: string, start: number): string {
  if (!value.includes("\t")) return value;
  const columns = (text: string, col = 0) => {
    for (const c of text) col += c === "\t" ? 4 - (col % 4) : 1;
    return col;
  };
  const marker = /^([-*+]|\d{1,9}[.)])/.exec(source.slice(start))?.[0];
  if (marker === undefined) return value;
  let lineStart = start;
  while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r") {
    lineStart--;
  }
  const prefix = source.slice(lineStart, start);
  const base = columns(prefix + marker) + 5;
  const end = columns(/^[\t ]*/.exec(value)![0], base);
  // Not the `m` flag: its `^` also matches after U+2028/U+2029, which Markdown treats as text.
  return value.replace(/(?<=^|[\r\n])[\t ]+/g, (indent) => {
    let col = base;
    let at = 0;
    while (at < indent.length && col < end) col += indent[at++] === "\t" ? 4 - (col % 4) : 1;
    return " ".repeat(col - base) + indent.slice(at);
  });
}

/**
 * Strips up to the first line's indentation from every line of tab-expanded code, so later lines
 * read at the item's content column and keep only what they add past it.
 */
export function dedentIndentedCode(value: string): string {
  const indent = /^ */.exec(value)![0].length;
  return indent > 0
    ? value.replace(new RegExp(`(?<=^|[\\r\\n]) {1,${indent}}`, "g"), "").trimEnd()
    : value.trim();
}

function hasBlankLineBetweenBlocks(blocks: readonly MarkdownAstNode[], source: string): boolean {
  const rendered = blocks.filter((block) => block.type !== "definition");
  for (let index = 1; index < rendered.length; index++) {
    const prevEnd = rendered[index - 1]?.position?.end?.offset;
    const nextStart = rendered[index]?.position?.start?.offset;
    if (
      prevEnd !== undefined &&
      nextStart !== undefined &&
      /(?:\r\n|\r(?!\n)|\n)[ \t]*(?:\r\n|\r(?!\n)|\n)/.test(source.slice(prevEnd, nextStart))
    ) {
      return true;
    }
  }
  return false;
}

function blocksFromIndentedCode(
  node: MarkdownAstNode,
  parser: MarkdownParser,
  refs: string,
): RecoveredMarkdown {
  const value = dedentIndentedCode(typeof node.value === "string" ? node.value : "");
  const recovered = parseRecoveredMarkdown(value, parser, refs);
  const loose = hasBlankLineBetweenBlocks(recovered.blocks, recovered.source);
  if (keepsOrderedListNumbers(parser)) {
    for (const block of recovered.blocks) keepOrderedListNumbers(block, recovered.source);
  }
  if (keepsLeadingWhitespace(parser)) {
    keepLeadingWhitespace({ type: "root", children: recovered.blocks }, recovered.source);
  }
  const first = recovered.blocks[0];
  return {
    ...recovered,
    loose,
    blocks:
      first && node.position
        ? [{ ...first, position: node.position }, ...recovered.blocks.slice(1)]
        : recovered.blocks,
  };
}

function definitionIdentifiers(tree: MarkdownAstNode): string[] {
  const identifiers: string[] = [];
  const collect = (node: MarkdownAstNode) => {
    if (node.type === "definition" && typeof node.identifier === "string") {
      identifiers.push(node.identifier);
    }
    node.children?.forEach(collect);
  };
  collect(tree);
  return identifiers;
}

// CommonMark treats four or more spaces after a list marker as code.
function attachListItemIndentationNormalizer(this: MarkdownParser) {
  return (tree: MarkdownAstNode, file: MarkdownFile) => {
    if (typeof file.value !== "string") {
      return;
    }
    // Remark omits the leading BOM from its offsets.
    const markdown = file.value.replace(/^\uFEFF/, "");
    let identifiers: string[] | undefined;
    // micromark only parses `[text][label]` as a reference when the label is defined; the href
    // still comes from the document's own definition when mdast becomes hast. Stubs are limited
    // to labels the text can name, matched as mdast normalizes identifiers, to keep reparses small.
    const definitionsFor = (value: string) => {
      // First called before any item is replaced, so recovered definitions are never collected.
      identifiers ??= definitionIdentifiers(tree);
      if (identifiers.length === 0) return "";
      const text = value
        .replace(/[\t\n\r ]+/g, " ")
        .toLowerCase()
        .toUpperCase()
        .toLowerCase();
      return identifiers
        .filter((identifier) => text.includes(identifier))
        .map((identifier) => `[${identifier}]: <>\n\n`)
        .join("");
    };

    const visit = (node: MarkdownAstNode, source: string) => {
      if (
        !node.children ||
        node.type === "paragraph" ||
        node.type === "heading" ||
        node.type === "table"
      ) {
        return;
      }
      if (
        node.type !== "listItem" ||
        !node.children.some((child) => isSameLineOverIndentedCode(child, node, source))
      ) {
        for (const child of node.children) visit(child, source);
        return;
      }
      node.children = node.children.flatMap((child) => {
        if (isSameLineOverIndentedCode(child, node, source)) {
          const start = node.position!.start!.offset!;
          const value = expandIndentedCodeTabs(String(child.value), source, start);
          const recovered = blocksFromIndentedCode(
            { ...child, value },
            this,
            definitionsFor(value),
          );
          if (recovered.loose) node.spread = true;
          if (recovered.blocks[0]?.type === "paragraph" || recovered.blocks[0]?.type === "heading")
            recoveredListItemBlocks.set(node, new Set(recovered.blocks));
          for (const block of recovered.blocks) {
            visit(block, recovered.source);
          }
          return recovered.blocks;
        }
        visit(child, source);
        return [child];
      });
    };

    visit(tree, markdown);
  };
}

export const remarkNormalizeListItemIndentation = attachListItemIndentationNormalizer;
