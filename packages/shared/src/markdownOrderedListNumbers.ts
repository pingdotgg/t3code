import type { Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Transformer } from "unified";

interface MarkdownListNode {
  readonly type: string;
  readonly ordered?: boolean | null | undefined;
  readonly start?: number | null | undefined;
  readonly position?:
    | { readonly start?: { readonly offset?: number | undefined } | undefined }
    | undefined;
  data?: { hProperties?: Record<string, unknown> | undefined } | undefined;
  children?: MarkdownListNode[] | undefined;
}

const WRITTEN_NUMBER = /[ \t]*(\d{1,9})[.)]/y;

/**
 * CommonMark numbers an ordered list from its first marker only, so answers to questions 3 and 5
 * would render as 3 and 4. An item whose written number breaks the sequence keeps it. `source` is
 * the text the node's offsets point into.
 */
export function keepOrderedListNumbers(node: MarkdownListNode, source: string): void {
  if (!node.children) return;
  if (node.type === "list" && node.ordered) {
    let expected = node.start ?? 1;
    for (const item of node.children) {
      const offset = item.position?.start?.offset;
      WRITTEN_NUMBER.lastIndex = offset ?? 0;
      const digits = offset === undefined ? undefined : WRITTEN_NUMBER.exec(source)?.[1];
      const value = digits === undefined ? expected : Number(digits);
      if (value !== expected) {
        item.data = {
          ...item.data,
          hProperties: { ...item.data?.hProperties, value: String(value) },
        };
      }
      expected = value + 1;
    }
  }
  for (const child of node.children) keepOrderedListNumbers(child, source);
}

const sourceParser = unified().use(remarkParse).use(remarkGfm);
const LINE_WITH_NUMBER = /^[ \t>]*(?:[-+*][ \t]+)*\d{1,9}[.)](?=\s|$)/gm;

/**
 * `keepOrderedListNumbers` for the phones' native renderers, which count up from a list's first
 * number. Changing the delimiter (`3.` then `5)`) starts a new list there, and both draw as `5.`.
 */
export function markdownWithWrittenListNumbers(markdown: string): string {
  if ((markdown.match(LINE_WITH_NUMBER)?.length ?? 0) < 2) return markdown;
  // remark-parse leaves one leading BOM out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const characters = source.split("");
  const visit = (node: MarkdownListNode) => {
    // Lists next to each other have different delimiters, or they would be one list.
    let previous: string | undefined;
    for (const child of node.children ?? []) {
      if (child.type !== "list" || !child.ordered) {
        previous = undefined;
        visit(child);
        continue;
      }
      let delimiter: string | undefined;
      let expected = 0;
      for (const item of child.children ?? []) {
        visit(item);
        WRITTEN_NUMBER.lastIndex = item.position?.start?.offset ?? source.length;
        const number = WRITTEN_NUMBER.exec(source)?.[1];
        if (number === undefined) continue;
        const at = WRITTEN_NUMBER.lastIndex - 1;
        delimiter ??= source[at] === previous ? other(source[at]!) : source[at]!;
        if (expected > 0 && Number(number) !== expected) delimiter = other(delimiter);
        characters[at] = delimiter;
        expected = Number(number) + 1;
      }
      previous = delimiter;
    }
  };
  visit(sourceParser.parse(source));
  return bom + characters.join("");
}

const other = (delimiter: string) => (delimiter === "." ? ")" : ".");

const enabledProcessors = new WeakSet<object>();

export function keepsOrderedListNumbers(processor: object): boolean {
  return enabledProcessors.has(processor);
}

/** Sits before list recovery so offsets still point into the file. */
export function remarkKeepOrderedListNumbers(this: object): Transformer<Root> {
  return (tree, file) => {
    if (enabledProcessors.has(this)) keepOrderedListNumbers(tree, String(file));
  };
}
