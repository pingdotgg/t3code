import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { type Processor, unified } from "unified";
import { hasWindowsRoot, markdownLinkDestinationScanner } from "./markdownLinks.ts";
import { splitMarkdownBlocks } from "./markdownStreamBlocks.ts";

// Parsers get these characters instead, which a destination can hold, so source offsets stay the
// same. The parentheses are for Windows paths, whose `\(` a parser reads as an escape.
const STAND_INS: ReadonlyArray<readonly [character: string, standIn: string]> = [
  [" ", "\u1680"],
  ["(", "\uF0F1"],
  [")", "\uF0F2"],
];
// A message that has one already, also as an entity or percent-encoded, cannot be restored.
const HAS_STAND_IN =
  /[\u1680\uF0F1\uF0F2]|&#(?:x0*(?:1680|f0f[12])|0*(?:5760|6168[12]));|%E1%9A%80|%EF%83%B[12]/i;

type Destination = ReturnType<typeof candidates>[number];

/** What only the spaced path rule reads as a destination; `insideLink` tells those apart. */
function candidates(markdown: string) {
  const scan = markdownLinkDestinationScanner(markdown);
  return Array.from(markdown.matchAll(/\]\(/g), ({ index }) => scan(index + 1, true)).filter(
    (destination) => destination !== null && "insideLink" in destination,
  );
}

function replacePaths(
  markdown: string,
  paths: readonly Destination[],
  replace: (path: string) => string,
): string {
  let result = "";
  let cursor = 0;
  for (const { hrefStart, hrefEnd } of paths) {
    result += markdown.slice(cursor, hrefStart) + replace(markdown.slice(hrefStart, hrefEnd));
    cursor = hrefEnd;
  }
  return result + markdown.slice(cursor);
}

const mask = (path: string) =>
  (hasWindowsRoot(path) ? STAND_INS : STAND_INS.slice(0, 1)).reduce(
    (text, [character, standIn]) => text.replaceAll(character, standIn),
    path,
  );

// GFM, because a footnote or table decides what is a definition, which shows nothing.
const parser = unified().use(remarkParse).use(remarkGfm);
const MAX_CACHED_BLOCKS = 256;
// Room for a list of about 100 links. The parser takes quadratic time on open brackets.
const MAX_BLOCK_CHARS = 32_000;
const MAX_BLOCK_BRACKETS = 512;
const pathsByBlock = new Map<string, readonly Destination[]>();

/** The destinations in `block` that a parser reads as links or images once masked. */
function blockPaths(block: string): readonly Destination[] {
  const cached = pathsByBlock.get(block);
  if (cached) return cached;
  if (block.length > MAX_BLOCK_CHARS || block.split("[").length - 1 > MAX_BLOCK_BRACKETS) return [];
  const found = candidates(block);
  if (found.length === 0) return found;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = block.startsWith("\uFEFF") ? 1 : 0;
  const typeByEnd = new Map<number, string>();
  // Without recursion: Markdown can nest deeper than the call stack.
  const pending: Nodes[] = [];
  try {
    pending.push(parser.parse(replacePaths(block, found, mask)));
  } catch {
    // The GFM parser does recurse, so a block nested past its stack stays as written.
  }
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.position && (node.type === "image" || node.type === "link"))
      typeByEnd.set(node.position.end.offset! + bom, node.type);
    if ("children" in node) for (const child of node.children) pending.push(child);
  }
  const paths = found.filter(({ end, insideLink }) => {
    const type = typeByEnd.get(end);
    return type === "image" || (type === "link" && !insideLink);
  });
  if (pathsByBlock.size >= MAX_CACHED_BLOCKS)
    pathsByBlock.delete(pathsByBlock.keys().next().value!);
  pathsByBlock.set(block, paths);
  return paths;
}

function replaceSpacedPaths(markdown: string, replace: (path: string) => string): string {
  if (!markdown.includes("](") || HAS_STAND_IN.test(markdown) || candidates(markdown).length === 0)
    return markdown;
  // By block, so a growing reply parses only its open block again. The splitter takes no `\r`.
  let end = 0;
  const lines = markdown.replaceAll("\r\n", " \n").replaceAll("\r", "\n");
  return (splitMarkdownBlocks(lines) ?? [markdown])
    .map(({ length }) => markdown.slice(end, (end += length)))
    .map((block) => replacePaths(block, blockPaths(block), replace))
    .join("");
}

/**
 * `markdown` for a parser that must read a bare local destination with spaces as if it were in
 * angle brackets. Same length, so offsets hold. `unmaskPathSpaces` restores what the parser returns.
 */
export const maskPathSpaces = (markdown: string) => replaceSpacedPaths(markdown, mask);

export function unmaskPathSpaces(text: string): string {
  return STAND_INS.reduce(
    (result, [character, standIn]) =>
      result
        .replaceAll(standIn, character)
        .replaceAll(encodeURIComponent(standIn), encodeURIComponent(character)),
    text,
  );
}

/** Writes those destinations in angle brackets, for the native parsers, which take text. */
export const markdownWithAngledPaths = (markdown: string, only?: (path: string) => boolean) =>
  replaceSpacedPaths(markdown, (path) => (only?.(path) === false ? path : `<${path}>`));

/** Reads bare local destinations with spaces as links and images. Must follow `remarkParse`. */
export function remarkKeepPathSpaces(this: Processor) {
  const parse = this.parser;
  if (!parse) return;
  this.parser = (document, file) => {
    const masked = maskPathSpaces(document);
    const tree = parse(masked, file);
    if (masked === document) return tree;
    const pending: object[] = [tree];
    for (let node = pending.pop(); node; node = pending.pop()) {
      for (const [key, value] of Object.entries(node)) {
        if (typeof value === "string") Object.assign(node, { [key]: unmaskPathSpaces(value) });
        else if (typeof value === "object" && value !== null) pending.push(value);
      }
    }
    return tree;
  };
}
