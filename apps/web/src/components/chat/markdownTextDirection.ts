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
  return (tree: HastNode, lines = false) => {
    blockTextDirections(tree, lines);
    isolateInlineCode(tree);
  };
}

/**
 * The composer gives every line its own direction, and a sent message shows the lines of one
 * paragraph with breaks between them. When those lines disagree, each becomes a block with its
 * own direction, so it stays on the side it was typed on. A line without letters continues the
 * one above, as in the composer.
 */
function lineTextDirections(paragraph: HastNode) {
  const lines: HastNode[][] = [[]];
  for (const child of paragraph.children ?? []) {
    lines.at(-1)!.push(child);
    if (child.tagName === "br") lines.push([]);
  }
  if (lines.length === 1) return;
  if (lines.at(-1)!.length === 0) lines.pop();
  let previous: "rtl" | "ltr" | undefined;
  const directions = lines.map((children) => {
    const line = { children };
    previous = directionOf(line, true) ?? directionOf(line, false) ?? previous;
    return previous;
  });
  if (!directions.includes("rtl") || !directions.includes("ltr")) return;
  paragraph.children = lines.map((children, index) => ({
    type: "element",
    tagName: "span",
    properties: { className: ["block"], dir: directions[index] },
    children,
  }));
}

/** Each top-level block's direction: an authored ltr or rtl dir, else what its prose says. */
function blockTextDirections(tree: HastNode, lines: boolean) {
  for (const block of tree.children ?? []) {
    if (block.type !== "element" || block.tagName === "pre") continue;
    const authored = block.properties?.dir;
    if (typeof authored === "string" && /^(?:ltr|rtl)$/i.test(authored)) continue;
    // A block whose letters are all inside inline math, like `$x$`, takes the formula's direction.
    const script = scriptOf(block, true);
    const dir =
      (script === "rtl" ? textDirection(proseText(block, true)) : script) ??
      directionOf(block, false);
    if (dir) block.properties = { ...block.properties, dir };
    // Only a paragraph already found to hold a right-to-left letter can have lines that disagree.
    if (lines && script === "rtl" && block.tagName === "p") lineTextDirections(block);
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
