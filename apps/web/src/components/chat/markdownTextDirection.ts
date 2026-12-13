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
  "details",
  "div",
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

type InlineMath = { skipped: boolean };

function skipsInlineMath(node: HastNode, inlineMath?: InlineMath): boolean {
  if (!inlineMath || node.properties?.dataMarkdownMath !== "inline") return false;
  inlineMath.skipped = true;
  return true;
}

function proseText(node: HastNode, inlineMath?: InlineMath): string {
  if (node.type === "text") return node.value ?? "";
  if (node.tagName === "code" || skipsInlineMath(node, inlineMath)) return " ";
  const text = (node.children ?? []).map((child) => proseText(child, inlineMath)).join("");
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
    const inlineMath = { skipped: false };
    const dir =
      directionOf(block, inlineMath) ?? (inlineMath.skipped ? directionOf(block) : undefined);
    if (dir) block.properties = { ...block.properties, dir };
  }
}

/** "rtl" when any prose letter is right-to-left; otherwise what textDirection would say. */
function scriptOf(node: HastNode, inlineMath?: InlineMath): "rtl" | "ltr" | undefined {
  let found: "ltr" | undefined;
  const visit = (current: HastNode): boolean => {
    if (current.type === "text") {
      const value = current.value ?? "";
      if (RTL_LETTER.test(value)) return true;
      if (!found && LETTER.test(value)) found = "ltr";
      return false;
    }
    if (current.tagName === "code" || skipsInlineMath(current, inlineMath)) return false;
    return (current.children ?? []).some(visit);
  };
  return visit(node) ? "rtl" : found;
}

function directionOf(block: HastNode, inlineMath?: InlineMath): "rtl" | "ltr" | undefined {
  const script = scriptOf(block, inlineMath);
  return script === "rtl" ? textDirection(proseText(block, inlineMath)) : script;
}
