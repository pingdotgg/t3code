import {
  LETTER,
  mayReorderNumbers,
  reorderedNumbers,
  RTL_LETTER,
  textDirection,
} from "~/textDirection";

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

function isolateInlineCode(node: HastNode): void {
  if (node.tagName === "pre") return;
  if (node.tagName === "code") {
    node.properties = { ...node.properties, dir: "ltr" };
    return;
  }
  node.children?.forEach(isolateInlineCode);
}

/** Isolates the numbers bidi would reorder. Takes and returns `reorderedNumbers`' `afterRtl`. */
function isolateNumbers(node: HastNode, rtlBlock: boolean, afterRtl: boolean): boolean {
  if (node.tagName === "pre") return rtlBlock;
  if (!node.children || isLeftOut(node, true)) return afterRtl;
  const isBlock = node.tagName !== undefined && BLOCK_TAGS.has(node.tagName);
  let after = isBlock ? rtlBlock : afterRtl;
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text") {
      after = isolateNumbers(child, rtlBlock, after);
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
    isolateInlineCode(tree);
  };
}

/** Each top-level block's direction: an authored ltr or rtl dir, else what its prose says. */
function blockTextDirections(tree: HastNode) {
  for (const block of tree.children ?? []) {
    if (block.type !== "element" || block.tagName === "pre") continue;
    const authored = block.properties?.dir;
    if (typeof authored === "string" && /^(?:ltr|rtl)$/i.test(authored)) {
      if (/^rtl$/i.test(authored) && mayReorderNumbers(proseText(block, true)))
        isolateNumbers(block, true, true);
      continue;
    }
    // A block whose letters are all inside inline math, like `$x$`, takes the formula's direction.
    const prose = proseDirection(block, true);
    const { dir, rtlText = prose.rtlText } = prose.dir ? prose : proseDirection(block, false);
    if (dir) block.properties = { ...block.properties, dir };
    if (rtlText !== undefined && mayReorderNumbers(rtlText))
      isolateNumbers(block, dir === "rtl", dir === "rtl");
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

/** `rtlText` is the block's prose when it holds right-to-left letters. */
function proseDirection(
  block: HastNode,
  skipMath: boolean,
): { readonly dir?: "rtl" | "ltr" | undefined; readonly rtlText?: string } {
  const script = scriptOf(block, skipMath);
  if (script !== "rtl") return { dir: script };
  const rtlText = proseText(block, skipMath);
  return { dir: textDirection(rtlText), rtlText };
}
