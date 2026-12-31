import {
  LETTER,
  opposingQuotes,
  RTL_LETTER,
  textDirection,
  type TextDirection,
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

/** Isolates quotes that read against `direction`, so their words keep their own order. */
function isolateQuotes(node: HastNode, direction: TextDirection): void {
  if (!node.children || node.tagName === "pre" || node.tagName === "svg" || isLeftOut(node, true)) {
    return;
  }
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text") {
      isolateQuotes(child, direction);
      return [child];
    }
    const text = child.value ?? "";
    const quotes = opposingQuotes(text, direction);
    if (quotes.length === 0) return [child];
    const parts: HastNode[] = [];
    let offset = 0;
    for (const quote of quotes) {
      parts.push({ ...child, value: text.slice(offset, quote.start) });
      parts.push({
        type: "element",
        tagName: "span",
        properties: { dir: quote.direction },
        children: [{ ...child, value: text.slice(quote.start, quote.end) }],
      });
      offset = quote.end;
    }
    parts.push({ ...child, value: text.slice(offset) });
    return parts;
  });
}

/**
 * Gives each top-level block the direction of its own words, so an Arabic or
 * Hebrew reply reads right to left beside English ones. Lines inside a list or
 * quote follow it, keeping markers and rules on one side. Inline code and math
 * stay out of the count and isolated left to right, so their punctuation stays put.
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
    if (typeof authored === "string" && /^(?:ltr|rtl)$/i.test(authored)) continue;
    // A block whose letters are all inside inline math, like `$x$`, takes the formula's direction.
    if (!setDirection(block, true)) setDirection(block, false);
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

function setDirection(block: HastNode, skipMath: boolean): boolean {
  const script = scriptOf(block, skipMath);
  const dir = script === "rtl" ? textDirection(proseText(block, skipMath)) : script;
  if (!dir) return false;
  block.properties = { ...block.properties, dir };
  if (script === "rtl") isolateQuotes(block, dir);
  return true;
}
