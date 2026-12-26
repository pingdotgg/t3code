import { sameDataIgnoring } from "@t3tools/client-runtime/state/same-data";
import type { Element, Nodes, Root } from "hast";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import type { ReactElement } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import { wordsHast, type WordsHastOptions } from "../../markdown/wordsHast";
import { rehypeSpeechOffsets } from "../../speech/rehypeSpeechOffsets";

export type MarkdownUrlTransform = (url: string, key: string, node: Element) => string;

export interface MarkdownParseOptions extends WordsHastOptions {
  readonly speechOffsets?: boolean;
}

interface MarkdownRendererOptions {
  readonly markdown: MarkdownParseOptions;
  readonly components: Partial<Components>;
  readonly urlTransform: MarkdownUrlTransform;
}

// Elements are immutable, so a remount (a thread switch, a row scrolled back into view)
// reuses one instead of parsing again. Parsing is most of the cost of rendering markdown.
// An element and the hast it keeps hold about 20 bytes per source character, so ~10 MB.
const MAX_CACHED_CHARS = 500_000;
interface Rendered {
  readonly key: string;
  readonly tree: Root;
  element?: ReactElement;
}
const rendered = new Map<string, Rendered>();
let cachedChars = 0;
let nextRendererId = 0;
const addSpeechOffsets = rehypeSpeechOffsets();

// A short block still holds a whole element tree.
const ENTRY_OVERHEAD_CHARS = 200;
const entrySize = (key: string) => key.length + ENTRY_OVERHEAD_CHARS;

function remember(key: string, entry: Rendered) {
  // One huge message would otherwise evict everything else.
  if (entrySize(key) > MAX_CACHED_CHARS / 4) return;
  rendered.set(key, entry);
  cachedChars += entrySize(key);
  for (const oldest of rendered.keys()) {
    if (cachedChars <= MAX_CACHED_CHARS) break;
    rendered.delete(oldest);
    cachedChars -= entrySize(oldest);
  }
}

// Authored markdown for inline links (`[label](dest)`), kept off the node so ordinary links
// do not subscribe to the full streaming message text just to serialize clipboard copy.
const linkSourceByNode = new WeakMap<Element, string>();
const recordedLinkTrees = new WeakSet<Root>();

function recordLinkSource(node: Element, text: string) {
  if (node.tagName !== "a") return;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  const source = text.slice(start, end);
  if (source.startsWith("[") && source.includes("](")) {
    linkSourceByNode.set(node, detached(source));
  }
}

export function authoredMarkdownLinkSource(node: Element | undefined): string {
  return (node && linkSourceByNode.get(node)) ?? "";
}

export function recordMarkdownLinkSources(tree: Root, text: string) {
  if (recordedLinkTrees.has(tree)) return;
  recordedLinkTrees.add(tree);
  const visit = (node: Nodes) => {
    if (!("children" in node)) return;
    for (const child of node.children) {
      if (child.type !== "element") continue;
      recordLinkSource(child, text);
      visit(child);
    }
  };
  visit(tree);
}

/** Passes every URL attribute in `node` through `urlTransform`, as react-markdown did. */
export function transformMarkdownUrls(
  node: Nodes,
  urlTransform: MarkdownUrlTransform,
  text?: string,
) {
  if (!("children" in node)) return;
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (text !== undefined) recordLinkSource(child, text);
    const { properties } = child;
    for (const key in properties) {
      if (!Object.hasOwn(urlAttributes, key)) continue;
      const tags = urlAttributes[key];
      if (tags === null || tags?.includes(child.tagName)) {
        properties[key] = urlTransform(String(properties[key] || ""), key, child);
      }
    }
    transformMarkdownUrls(child, urlTransform, text);
  }
}

const CHILDREN: ReadonlySet<string> = new Set(["children"]);

// A slice keeps the whole string it was cut from alive. Reused nodes outlive their parse, so without
// a copy a long reply would hold the HTML of every streamed update.
const detached = (value: string) => ` ${value}`.slice(1);

function detachStrings(node: Nodes) {
  if (node.type === "text") node.value = detached(node.value);
  if (node.type !== "element") return;
  const { properties } = node;
  for (const key in properties) {
    const value = properties[key];
    if (typeof value === "string") properties[key] = detached(value);
    else if (Array.isArray(value)) {
      properties[key] = value.map((item) => (typeof item === "string" ? detached(item) : item));
    }
  }
}

/** Puts the nodes `next` shares with `previous` into `next`. Returns whether the two are equal. */
function reuseNodes(previous: Nodes | undefined, next: Nodes): boolean {
  let same = previous !== undefined && sameDataIgnoring(previous, next, CHILDREN);
  if ("children" in next) {
    const known: Nodes[] = previous && "children" in previous ? previous.children : [];
    const children: Nodes[] = next.children;
    same &&= known.length === children.length;
    for (let index = 0; index < children.length; index += 1) {
      if (reuseNodes(known[index], children[index]!)) children[index] = known[index]!;
      else same = false;
    }
  }
  if (!same) detachStrings(next);
  return same;
}

/** Renders markdown with Words, keeping one parse cache per option set. */
export function createMarkdownRenderer({
  markdown,
  components,
  urlTransform,
}: MarkdownRendererOptions) {
  const keyPrefix = `${nextRendererId++}\u0000`;
  // The last parse. Some syntax spans blocks, so a reply that has it is parsed whole on each
  // streamed update; nodes that keep their identity let React skip everything already on screen.
  let last: { readonly text: string; readonly offset: number; readonly tree: Root } | undefined;

  const parse = (text: string, offset = 0): Rendered => {
    // Read Aloud addresses the entire reply, even when this tree covers just one block.
    const key = keyPrefix + offset + "\u0000" + text;
    const cached = rendered.get(key);
    if (cached !== undefined) {
      // Refresh its place in the eviction order.
      rendered.delete(key);
      rendered.set(key, cached);
      return cached;
    }
    const tree = wordsHast(text, markdown);
    if (markdown.speechOffsets) addSpeechOffsets(tree, offset);
    transformMarkdownUrls(tree, urlTransform, text);
    recordedLinkTrees.add(tree);
    if (last !== undefined && last.offset === offset && text.startsWith(last.text)) {
      reuseNodes(last.tree, tree);
    }
    last = { text, offset, tree };
    return { key, tree };
  };

  return {
    /** A cached entry, or a fresh one that `remember` can keep. Cached trees are shared, so callers must not change them. */
    parse,
    element: (entry: Rendered): ReactElement =>
      (entry.element ??= toJsxRuntime(entry.tree, {
        Fragment,
        components,
        ignoreInvalidStyle: true,
        jsx,
        jsxs,
        passKeys: true,
        passNode: true,
      })),
    remember(entry: Rendered) {
      if (!rendered.has(entry.key)) remember(entry.key, entry);
    },
  };
}
