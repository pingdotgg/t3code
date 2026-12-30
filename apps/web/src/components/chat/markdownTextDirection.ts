import { LETTER, reorderedNumbers, RTL_LETTER, textDirection } from "~/textDirection";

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

/** Isolates inline code and the numbers bidi would reorder. Returns `reorderedNumbers`' `afterRtl`. */
function isolateLeftToRight(node: HastNode, rtlBlock: boolean, afterRtl: boolean): boolean {
  if (node.tagName === "pre") return rtlBlock;
  if (node.tagName === "code") {
    node.properties = { ...node.properties, dir: "ltr" };
    return afterRtl;
  }
  if (!node.children || node.properties?.dataMarkdownMath !== undefined) return afterRtl;
  const isBlock = node.tagName !== undefined && BLOCK_TAGS.has(node.tagName);
  let after = isBlock ? rtlBlock : afterRtl;
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text") {
      after = isolateLeftToRight(child, rtlBlock, after);
      return child;
    }
    const value = child.value ?? "";
    const found = reorderedNumbers(value, after);
    after = found.afterRtl;
    if (found.numbers.length === 0) return child;
    const parts: HastNode[] = [];
    let cursor = 0;
    for (const { start, end } of found.numbers) {
      if (start > cursor) parts.push({ type: "text", value: value.slice(cursor, start) });
      const number = { type: "text", value: value.slice(start, end) };
      parts.push({
        type: "element",
        tagName: "span",
        properties: { dir: "ltr" },
        children: [number],
      });
      cursor = end;
    }
    if (cursor < value.length) parts.push({ type: "text", value: value.slice(cursor) });
    return parts;
  });
  return isBlock ? rtlBlock : after;
}

/**
 * Each top-level block takes the direction of its own words, and lines inside a list or quote
 * follow it, keeping markers and rules on one side. Inline code, math and the numbers bidi would
 * reorder are isolated left to right.
 */
export function rehypeTextDirection() {
  return (tree: HastNode) => {
    blockTextDirections(tree);
    for (const block of tree.children ?? []) {
      const rtl = String(block.properties?.dir).toLowerCase() === "rtl";
      isolateLeftToRight(block, rtl, rtl);
    }
  };
}

/** Each top-level block's direction: an authored ltr or rtl dir, else what its prose says. */
function blockTextDirections(tree: HastNode) {
  for (const block of tree.children ?? []) {
    if (block.type !== "element" || block.tagName === "pre") continue;
    const authored = block.properties?.dir;
    if (typeof authored === "string" && /^(?:ltr|rtl)$/i.test(authored)) continue;
    // A block whose letters are all inside inline math, like `$x$`, takes the formula's direction.
    const dir = directionOf(block, true) ?? directionOf(block, false);
    if (dir) block.properties = { ...block.properties, dir };
  }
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

function directionOf(block: HastNode, skipMath: boolean): "rtl" | "ltr" | undefined {
  const script = scriptOf(block, skipMath);
  return script === "rtl" ? textDirection(proseText(block, skipMath)) : script;
}
