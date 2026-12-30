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
 * Each top-level block follows its own words; lines in a list or quote follow it, so markers stay on
 * one side. Inline code and math are not counted and stay left to right, so their punctuation stays put.
 * `byLine` gives each line of a top-level paragraph its own direction, as in the composer.
 */
export function rehypeTextDirection() {
  return (tree: HastNode, options?: { readonly byLine: boolean }) => {
    blockTextDirections(tree, options?.byLine === true);
    isolateInlineCode(tree);
  };
}

/** Each top-level block's direction: an authored ltr or rtl dir, else what its prose says. */
function blockTextDirections(tree: HastNode, byLine: boolean) {
  for (const block of tree.children ?? []) {
    if (block.type !== "element" || block.tagName === "pre") continue;
    const authored = block.properties?.dir;
    if (typeof authored === "string" && /^(?:ltr|rtl)$/i.test(authored)) continue;
    // A block whose letters are all inside inline math, like `$x$`, takes the formula's direction.
    const script = scriptOf(block, true) ?? scriptOf(block, false);
    if (!script) continue;
    const dir = script === "rtl" ? (directionOf(block, true) ?? directionOf(block, false)) : script;
    block.properties = { ...block.properties, dir };
    if (
      byLine &&
      script === "rtl" &&
      block.tagName === "p" &&
      block.children?.some((child) => child.tagName === "br")
    ) {
      lineTextDirections(block);
    }
  }
}

/**
 * One block per line where lines differ in direction; a line without letters continues the one above.
 * Each `<br>` ends its line's block, where it adds no height, so copied text keeps its line breaks.
 */
function lineTextDirections(block: HastNode) {
  const lines: HastNode[][] = [[]];
  for (const child of block.children ?? []) {
    const line = lines.at(-1)!;
    // The line ending after a `<br>` stays beside it: a copy leaves it out only there.
    if (lines.length > 1 && line.length === 0 && child.value?.startsWith("\n")) {
      lines.at(-2)!.push({ type: "text", value: "\n" });
      line.push({ ...child, value: child.value.slice(1) });
    } else line.push(child);
    if (child.tagName === "br") lines.push([]);
  }
  let previous: "rtl" | "ltr" | undefined;
  const directions = lines.map((children) => {
    const line = { children };
    previous = directionOf(line, true) ?? directionOf(line, false) ?? previous;
    return previous;
  });
  if (new Set(directions.filter(Boolean)).size < 2) return;
  block.children = lines.flatMap((children, index) =>
    children.length === 0
      ? []
      : [
          {
            type: "element",
            tagName: "span",
            properties: { className: ["block"], dir: directions[index] },
            children,
          },
        ],
  );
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
