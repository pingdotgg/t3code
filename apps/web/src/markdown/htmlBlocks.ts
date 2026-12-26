import type { Nodes } from "hast";

export const VOID = new Set(
  "area base br col embed hr img input link meta source track wbr".split(" "),
);

// Unlike CommonMark, an HTML parser keeps `=` in an unquoted attribute value (`src=a.png?size=2`).
// As in an HTML parser, an attribute can follow a quoted value directly, and a `/` after a space
// or quote that does not end the tag (`<img src="a" / >`) separates attributes like a space.
export const TAG =
  /<(\/?)([a-zA-Z][\w:-]*)((?:(?:(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))+|(?<=["']))[^\t\n\f\r "'>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'<>`]+))?)*)(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))*(\/?)>|<!--(?:-?>|[\s\S]*?-->)|<![^>]*>|<\?[\s\S]*?\?>/g;

// Start tags an HTML parser closes an open `<p>` for.
export const CLOSES_PARAGRAPH = new Set(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp dd dt".split(
    " ",
  ),
);

const HEADING = /^h[1-6]$/;
const LISTS = new Set(["ul", "ol", "dl", "menu"]);
const LIST_ITEMS = new Set(["li", "dd", "dt"]);
const TABLE_PARENTS = new Map<string, readonly string[]>([
  ["col", []],
  ["td", ["tr"]],
  ["th", ["tr"]],
  ["tr", ["thead", "tbody", "tfoot", "table"]],
  ...["thead", "tbody", "tfoot", "caption", "colgroup"].map((tag) => [tag, ["table"]] as const),
]);
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
// What keeps `</p>` from closing a `<p>` around it.
const PARAGRAPH_SCOPE = [
  "applet",
  "caption",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
  "button",
];

/** Roughly how much an element adds to a block's size, in characters of text. */
const ELEMENT_SIZE = 8;

export function hastSize(node: Nodes): number {
  let size = 0;
  const pending: Nodes[] = [node];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.type === "text") size += next.value.length;
    else if ("children" in next) {
      size += ELEMENT_SIZE;
      for (const child of next.children) pending.push(child);
    }
  }
  return size;
}

export interface HtmlBlock {
  readonly tagName: string;
  readonly start: number;
  readonly end: number;
  /** Characters of text, plus ELEMENT_SIZE for each element. */
  readonly size: number;
}

/** Whether an HTML parser may close or drop an element for this start tag, given what is open. */
function mayImplyEndTag(tagName: string, open: readonly string[]): boolean {
  const parent = open.at(-1);
  if (tagName === "a") return open.includes("a");
  if (CLOSES_PARAGRAPH.has(tagName) && open.includes("p")) return true;
  if (LIST_ITEMS.has(tagName))
    return !LISTS.has(parent ?? "") && open.some((tag) => LIST_ITEMS.has(tag));
  if (HEADING.test(tagName)) return HEADING.test(parent ?? "");
  const parents = TABLE_PARENTS.get(tagName);
  if (parents) return !parents.includes(parent ?? "");
  return RUBY_PARTS.has(tagName);
}

/**
 * The top-level elements of Words' HTML, found without building a tree, which costs several times
 * what Words does. This follows only tags that nest as written; `readBlock` reads one whose raw
 * HTML relies on an HTML parser's implied end tags, and returns where it ends and its size.
 */
export function htmlBlocks(
  html: string,
  readBlock: (start: number) => { readonly end: number; readonly size: number },
): HtmlBlock[] {
  const blocks: HtmlBlock[] = [];
  const tag = new RegExp(TAG.source, "y");
  const open: string[] = [];
  let svgDepth = 0;
  let start = 0;
  let blockTag = "";
  let size = 0;
  let last = 0;
  for (let at = html.indexOf("<"); at >= 0; at = html.indexOf("<", last)) {
    const parent = open.at(-1);
    size += at - last;
    // Most tags are Words' own, `<p>` or `</p>`, which need no pattern to read.
    if (
      parent !== undefined &&
      html.charCodeAt(at + 1) === 47 &&
      html.startsWith(parent, at + 2) &&
      html.charCodeAt(at + 2 + parent.length) === 62
    ) {
      last = at + 3 + parent.length;
      open.pop();
      if (parent === "svg") svgDepth--;
    } else {
      tag.lastIndex = at;
      const match = tag.exec(html);
      if (!match) {
        last = at + 1;
        size++;
        continue;
      }
      last = tag.lastIndex;
      const tagName = match[2]?.toLowerCase();
      if (!tagName) continue;
      let implied = false;
      if (match[1]) {
        const heading = HEADING.test(tagName);
        implied = heading && open.some((name) => HEADING.test(name));
        const opened = open.lastIndexOf(tagName);
        if (opened < 0 && !implied) continue;
        const closed = open.slice(Math.max(opened, 0));
        implied ||= tagName === "p" && closed.some((name) => PARAGRAPH_SCOPE.includes(name));
        if (!implied) {
          svgDepth -= closed.filter((name) => name === "svg").length;
          open.length = opened;
        }
      } else {
        const inSvg = svgDepth > 0 || tagName === "svg";
        if (open.length === 0) {
          // An HTML parser ignores table parts outside a table.
          if (TABLE_PARENTS.has(tagName)) continue;
          start = at;
          blockTag = tagName;
          size = 0;
        }
        // An `<a>` without attributes is text unless it closes, and SVG tags keep their case.
        implied =
          (tagName === "a" && !match[3]?.trim()) ||
          (inSvg ? tagName !== match[2] : mayImplyEndTag(tagName, open));
        size += ELEMENT_SIZE;
        if (!implied && !VOID.has(tagName) && (!match[4] || !inSvg)) {
          open.push(tagName);
          if (tagName === "svg") svgDepth++;
        }
      }
      if (implied) {
        ({ end: last, size } = readBlock(start));
        open.length = 0;
        svgDepth = 0;
      }
    }
    if (open.length === 0) blocks.push({ tagName: blockTag, start, end: last, size });
  }
  if (open.length > 0) {
    blocks.push({ tagName: blockTag, start, end: html.length, size: size + html.length - last });
  }
  return blocks;
}
