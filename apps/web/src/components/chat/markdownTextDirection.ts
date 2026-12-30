import { LETTER, RTL_LETTER, textDirection } from "~/textDirection";

type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

// Raw HTML such as `<li>a</li><li>b</li>` has no whitespace between its
// blocks, so they add their own to keep the words apart.
const BLOCK_TAGS = new Set([
  "blockquote",
  "br",
  "dd",
  "details",
  "div",
  "dt",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "li",
  "ol",
  "p",
  "summary",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);

function isLeftOut(node: HastNode, skipMath: boolean): boolean {
  return node.tagName === "code" || (skipMath && node.properties?.dataMarkdownMath === "inline");
}

function proseText(node: HastNode, skipMath: boolean): string {
  if (node.type === "text") return node.value ?? "";
  if (isLeftOut(node, skipMath)) return " ";
  const text = (node.children ?? []).map((child) => proseText(child, skipMath)).join("");
  return node.tagName && BLOCK_TAGS.has(node.tagName) ? ` ${text} ` : text;
}

// In right-to-left text the bidi algorithm moves a sign, and digit groups joined by spaces or
// hyphens, to the other side of their digits. A match never starts or ends inside a longer number.
const NUMBER = /\d+(?:[.,:/]\d+)*/.source;
const REORDERED_NUMBER = new RegExp(
  `(?<![\\p{L}\\p{N}+\\-.,:/])(?:\\+${NUMBER}(?:[ -]${NUMBER})*|-?${NUMBER}(?:-${NUMBER}){2,}|-${NUMBER})(?![\\p{L}\\p{N}]|[-.,:/]\\d)`,
  "gu",
);

function isolateNumbers(text: HastNode): HastNode[] | undefined {
  const value = text.value ?? "";
  let parts: HastNode[] | undefined;
  let end = 0;
  for (const match of value.matchAll(REORDERED_NUMBER)) {
    parts ??= [];
    if (match.index > end) parts.push({ type: "text", value: value.slice(end, match.index) });
    parts.push({
      type: "element",
      tagName: "span",
      properties: { dir: "ltr" },
      children: [{ type: "text", value: match[0] }],
    });
    end = match.index + match[0].length;
  }
  if (parts && end < value.length) parts.push({ type: "text", value: value.slice(end) });
  return parts;
}

/** Inline code reads left to right everywhere; so do numbers in a block with right-to-left letters. */
function isolateLeftToRight(node: HastNode, numbers: boolean): void {
  if (node.tagName === "pre") return;
  if (node.tagName === "code") {
    node.properties = { ...node.properties, dir: "ltr" };
    return;
  }
  if (!node.children) return;
  if (node.tagName === "svg" || node.properties?.dataMarkdownMath) numbers = false;
  let isolated: HastNode[] | undefined;
  node.children.forEach((child, index) => {
    const parts = numbers && child.type === "text" ? isolateNumbers(child) : undefined;
    if (parts) isolated ??= node.children!.slice(0, index);
    if (parts) isolated!.push(...parts);
    else {
      isolated?.push(child);
      isolateLeftToRight(child, numbers);
    }
  });
  if (isolated) node.children = isolated;
}

/**
 * Gives each top-level block the direction of its own words, so an Arabic or
 * Hebrew reply reads right to left beside English ones. Lines inside a list or
 * quote follow it, keeping markers and rules on one side. Inline code and math
 * stay out of the count and isolated left to right, so their punctuation stays put.
 */
export function rehypeTextDirection() {
  return (tree: HastNode) => {
    const rightToLeft = blockTextDirections(tree);
    for (const block of tree.children ?? []) isolateLeftToRight(block, rightToLeft.has(block));
  };
}

/**
 * Each top-level block's direction: an authored ltr or rtl dir, else what its prose says.
 * Returns the blocks that hold right-to-left letters or were authored right to left.
 */
function blockTextDirections(tree: HastNode): Set<HastNode> {
  const rightToLeft = new Set<HastNode>();
  for (const block of tree.children ?? []) {
    if (block.type !== "element" || block.tagName === "pre") continue;
    const authored = block.properties?.dir;
    if (typeof authored === "string" && /^(?:ltr|rtl)$/i.test(authored)) {
      if (/^rtl$/i.test(authored)) rightToLeft.add(block);
      continue;
    }
    const directionOf = (skipMath: boolean) => {
      const script = scriptOf(block, skipMath);
      if (script !== "rtl") return script;
      rightToLeft.add(block);
      return textDirection(proseText(block, skipMath));
    };
    // A block whose letters are all inside inline math, like `$x$`, takes the formula's direction.
    const dir = directionOf(true) ?? directionOf(false);
    if (dir) block.properties = { ...block.properties, dir };
  }
  return rightToLeft;
}

/** "rtl" when any prose letter is right-to-left; otherwise what textDirection would say. */
function scriptOf(node: HastNode, skipMath: boolean): "rtl" | "ltr" | undefined {
  let found: "ltr" | undefined;
  const visit = (current: HastNode): boolean => {
    if (current.type === "text") {
      const value = current.value ?? "";
      if (RTL_LETTER.test(value)) return true;
      if (!found && LETTER.test(value)) found = "ltr";
      return false;
    }
    if (isLeftOut(current, skipMath)) return false;
    return (current.children ?? []).some(visit);
  };
  return visit(node) ? "rtl" : found;
}
