import type { Element, Nodes, Root } from "hast";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import type { ReactElement } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import { wordsHast, type WordsHastOptions } from "../../markdown/wordsHast";
import { rehypeSpeechOffsets } from "../../speech/rehypeSpeechOffsets";
import type { OpenCodeFenceTail } from "./markdownStreamBlocks";

export type MarkdownUrlTransform = (url: string, key: string, node: Element) => string;

interface MarkdownRendererOptions {
  readonly markdown: WordsHastOptions;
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

const SIMPLE_FENCE_LANGUAGE = /^[A-Za-z0-9_+.-]*$/;

/**
 * Builds the exact HAST `wordsHast` produces for a column-0 unclosed code fence without
 * re-running the full WASM/HTML/sanitize pipeline on every streamed token burst.
 */
function parseOpenCodeFenceTree(
  text: string,
  offset: number,
  openCodeFence: OpenCodeFenceTail,
  markdown: WordsHastOptions,
): Root | null {
  const { extensions } = markdown;
  if (
    extensions.inert ||
    extensions.preview ||
    extensions.footnotes ||
    extensions.leadingWhitespace ||
    extensions.changeRequest ||
    extensions.githubEmoji ||
    extensions.userMessage
  ) {
    return null;
  }
  const info = openCodeFence.info.trim();
  if (info.includes("\\") || info.includes("&")) return null;
  const spaceIndex = info.search(/[ \t]/);
  const language = spaceIndex === -1 ? info : info.slice(0, spaceIndex);
  const meta = spaceIndex === -1 ? "" : info.slice(spaceIndex + 1).trim();
  if (!SIMPLE_FENCE_LANGUAGE.test(language)) return null;
  if (markdown.math && language.toLowerCase() === "math") return null;

  const body = text.slice(openCodeFence.bodyOffset);
  if (body.includes("\0")) return null;
  const codeValue = body.length > 0 ? (body.endsWith("\n") ? body : `${body}\n`) : "";
  const endOffset = text.endsWith("\n") ? text.length - 1 : text.length;
  const codeProperties: Element["properties"] = {};
  if (language.length > 0) codeProperties.className = [`language-${language}`];
  if (meta.length > 0) codeProperties.dataCodeMeta = meta;

  return {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "pre",
        properties: {
          dataSpeechStart: offset,
          dataSpeechEnd: offset + endOffset,
        },
        position: {
          start: { line: 1, column: 1, offset: 0 },
          end: { line: 1, column: endOffset + 1, offset: endOffset },
        },
        children: [
          {
            type: "element",
            tagName: "code",
            properties: codeProperties,
            children: codeValue.length > 0 ? [{ type: "text", value: codeValue }] : [],
          },
        ],
      },
    ],
  };
}

/** Renders markdown with Words, keeping one parse cache per option set. */
export function createMarkdownRenderer({
  markdown,
  components,
  urlTransform,
}: MarkdownRendererOptions) {
  const keyPrefix = `${nextRendererId++}\u0000`;

  // URL attributes, as react-markdown transformed them.
  const prepare = (node: Nodes) => {
    if (!("children" in node)) return;
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const { properties } = child;
      for (const key in properties) {
        if (!Object.hasOwn(urlAttributes, key)) continue;
        const tags = urlAttributes[key];
        if (tags === null || tags?.includes(child.tagName)) {
          properties[key] = urlTransform(String(properties[key] || ""), key, child);
        }
      }
      prepare(child);
    }
  };

  const parse = (text: string, offset = 0, openCodeFence?: OpenCodeFenceTail): Rendered => {
    if (openCodeFence !== undefined) {
      const fastTree = parseOpenCodeFenceTree(text, offset, openCodeFence, markdown);
      if (fastTree !== null) {
        // Streaming open fences are never remembered in the shared LRU cache.
        return { key: "", tree: fastTree };
      }
    }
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
    addSpeechOffsets(tree, offset);
    prepare(tree);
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
      if (entry.key.length > 0 && !rendered.has(entry.key)) remember(entry.key, entry);
    },
  };
}
