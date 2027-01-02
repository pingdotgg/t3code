import { LETTER, RTL_LETTER, textDirection } from "@t3tools/shared/textDirection";

// Raw HTML such as `<li>a</li><li>b</li>` has no whitespace between its
// blocks, so they add their own to keep the words apart.
const BLOCK_TAGS = new Set([
  "BLOCKQUOTE",
  "BR",
  "DD",
  "DETAILS",
  "DIV",
  "DT",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HR",
  "LI",
  "OL",
  "P",
  "SUMMARY",
  "TABLE",
  "TD",
  "TH",
  "TR",
  "UL",
]);

const isLeftOut = (element: Element, skipMath: boolean) =>
  element.tagName === "CODE" ||
  (skipMath && element.getAttribute("data-markdown-math") === "inline");

function proseText(node: Node, skipMath: boolean): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element)) return "";
  if (isLeftOut(node, skipMath)) return " ";
  const text = Array.from(node.childNodes, (child) => proseText(child, skipMath)).join("");
  return BLOCK_TAGS.has(node.tagName) ? ` ${text} ` : text;
}

/** "rtl" when any prose letter is right-to-left; otherwise what textDirection would say. */
function scriptOf(node: Node, skipMath: boolean): "rtl" | "ltr" | undefined {
  let found: "ltr" | undefined;
  const visit = (current: Node): boolean => {
    if (current.nodeType === Node.TEXT_NODE) {
      const value = current.textContent ?? "";
      if (RTL_LETTER.test(value)) return true;
      if (!found && LETTER.test(value)) found = "ltr";
      return false;
    }
    if (current instanceof Element && isLeftOut(current, skipMath)) return false;
    return Array.from(current.childNodes).some(visit);
  };
  return visit(node) ? "rtl" : found;
}

function directionOf(block: Element, skipMath: boolean): "rtl" | "ltr" | undefined {
  const script = scriptOf(block, skipMath);
  return script === "rtl" ? textDirection(proseText(block, skipMath)) : script;
}

/**
 * apps/web's rehypeTextDirection: each top-level block takes the direction of its own words, so
 * an Arabic or Hebrew reply reads right to left beside English ones. Lines inside a list or quote
 * follow it, keeping markers and rules on one side. Inline code and math stay out of the count and
 * are isolated left to right, so their punctuation stays put.
 */
export function applyTextDirection(root: ParentNode): void {
  for (const block of Array.from(root.children)) {
    if (block.tagName === "PRE") continue;
    const authored = block.getAttribute("dir");
    if (authored !== null && /^(?:ltr|rtl)$/i.test(authored)) continue;
    // A block whose letters are all inside inline math, like `$x$`, takes the formula's direction.
    const dir = directionOf(block, true) ?? directionOf(block, false);
    if (dir) block.setAttribute("dir", dir);
  }
  for (const code of root.querySelectorAll("code")) {
    if (code.parentElement?.tagName !== "PRE") code.setAttribute("dir", "ltr");
  }
}
