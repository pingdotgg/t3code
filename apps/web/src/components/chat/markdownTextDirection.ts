import {
  LETTER,
  RTL_LETTER,
  textDirection,
  unquotedDirection,
  type OpposingQuote,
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

/**
 * Wraps `quotes`, given at offsets in the block's `proseText`, in elements with their own direction.
 * Changes nothing and returns false when one starts and ends in different elements.
 */
function isolateQuotes(
  block: HastNode,
  quotes: ReadonlyArray<OpposingQuote>,
  skipMath: boolean,
): boolean {
  const wraps: Array<() => void> = [];
  const plan = (node: HastNode, offset: number, inside: ReadonlyArray<OpposingQuote>): boolean => {
    if (node.tagName === "svg" || isLeftOut(node, true)) return false;
    let position = node.tagName && BLOCK_TAGS.has(node.tagName) ? offset + 1 : offset;
    const from = position;
    const children = (node.children ?? []).map((child) => {
      const start = position;
      position += proseText(child, skipMath).length;
      return { child, start, end: position };
    });
    const own: OpposingQuote[] = [];
    let index = 0;
    for (let at = 0; at < inside.length;) {
      const quote = inside[at]!;
      while (index < children.length && children[index]!.end < quote.start) index += 1;
      const open = children[index];
      if (!open) return false;
      if (open.child.type !== "text") {
        let next = at;
        while (next < inside.length && inside[next]!.end < open.end) next += 1;
        if (next === at || !plan(open.child, open.start, inside.slice(at, next))) return false;
        at = next;
        continue;
      }
      let last = index;
      while (last < children.length && children[last]!.end <= quote.end) last += 1;
      if (children[last]?.child.type !== "text") return false;
      own.push(quote);
      at += 1;
    }
    if (own.length === 0) return true;
    wraps.push(() => {
      let next = 0;
      let cursor = from;
      const take = (to: number): HastNode[] => {
        const taken: HastNode[] = [];
        for (; next < children.length; next += 1) {
          const { child, start, end } = children[next]!;
          if (child.type !== "text") {
            if (end > to) break;
            taken.push(child);
          } else {
            const value = (child.value ?? "").slice(cursor - start, to - start);
            if (value) taken.push({ ...child, value });
            if (end > to) {
              cursor = to;
              break;
            }
          }
          cursor = end;
        }
        return taken;
      };
      node.children = [
        ...own.flatMap((quote) => [
          ...take(quote.start),
          {
            type: "element",
            tagName: "span",
            properties: { dir: quote.direction },
            children: take(quote.end),
          },
        ]),
        ...take(position),
      ];
    });
    return true;
  };
  if (!plan(block, 0, quotes)) return false;
  for (const wrap of wraps) wrap();
  return true;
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

/** The block's direction. Isolates the quotes in it that read the other way. */
function directionOf(block: HastNode, skipMath: boolean): "rtl" | "ltr" | undefined {
  const script = scriptOf(block, skipMath);
  if (script !== "rtl") return script;
  const text = proseText(block, skipMath);
  const { direction, quotes } = unquotedDirection(text);
  if (quotes.length === 0 || isolateQuotes(block, quotes, skipMath)) return direction;
  return textDirection(text);
}
