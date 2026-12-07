import type { LanGroupMention } from "@t3tools/contracts";
import type { Element, ElementContent, Root, RootContent } from "hast";
import type { ComponentProps } from "react";

import { createMarkdownRenderer } from "../../components/chat/markdownRenderer";
import { messageSegments, type MentionCandidate } from "./mentions";

// Only web and mail links; a group message never points into this machine or runs anything.
const SAFE_URL = /^(?:https?:|mailto:)/i;

function ChatLink({
  href,
  children,
  node: _node,
  ...props
}: ComponentProps<"a"> & { node?: unknown }) {
  if (href === undefined || href === "") return <span>{children}</span>;
  return (
    <a
      {...props}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline underline-offset-2"
    >
      {children}
    </a>
  );
}

// Images in the text would load from anywhere; their description stands in for them.
function ImageText({ alt }: ComponentProps<"img"> & { node?: unknown }) {
  return alt ? <span>{alt}</span> : null;
}

const renderer = createMarkdownRenderer({
  markdown: {
    math: false,
    breaks: true,
    escapeHtml: true,
    insights: false,
    extensions: { userMessage: true },
  },
  components: { a: ChatLink, img: ImageText },
  urlTransform: (url) => (SAFE_URL.test(url) ? url : ""),
});

// An @ inside these is text, not a mention.
const INERT = new Set(["a", "code", "pre"]);

const FENCE = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n {0,3}\1[`~]*[ \t]*(?=\n|$)|$)|$)/gm;
const INLINE_CODE = /(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g;

/** Where `text` has code and links, as offsets into it. */
export function inertRanges(text: string): ReadonlyArray<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  const inside = (at: number) => ranges.some(([start, end]) => at >= start && at < end);
  // The parser marks where links come from, not code, so code is found in the text itself.
  for (const match of text.matchAll(FENCE))
    ranges.push([match.index, match.index + match[0].length]);
  for (const match of text.matchAll(INLINE_CODE)) {
    if (!inside(match.index)) ranges.push([match.index, match.index + match[0].length]);
  }
  const walk = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (INERT.has(child.tagName) && child.position?.start.offset !== undefined) {
        ranges.push([child.position.start.offset, child.position.end.offset ?? text.length]);
        continue;
      }
      walk(child);
    }
  };
  walk(renderer.parse(text).tree);
  return ranges.toSorted(([a], [b]) => a - b);
}

/** The tree with each mention in its plain text drawn as a chip; `mine` ones stand out. */
function withMentionChips(
  root: Root,
  chip: (text: string) => ReadonlyArray<ElementContent> | null,
): Root {
  const visit = <T extends RootContent | ElementContent>(node: T): T | ReadonlyArray<T> => {
    if (node.type === "text") return (chip(node.value) as ReadonlyArray<T> | null) ?? node;
    if (node.type !== "element" || INERT.has(node.tagName)) return node;
    return { ...node, children: node.children.flatMap((child) => visit(child)) };
  };
  return { ...root, children: root.children.flatMap((child) => visit(child)) };
}

/**
 * A chat message as Markdown: links open in a new window, images and raw HTML stay text, and the
 * mentions it carries are highlighted, except inside code and links.
 */
export function LanGroupMarkdown({
  text,
  mentions,
  candidates,
  myKey,
}: {
  readonly text: string;
  readonly mentions: ReadonlyArray<LanGroupMention>;
  readonly candidates: ReadonlyArray<MentionCandidate>;
  /** The mention key that names the reader. */
  readonly myKey: string;
}) {
  const tree = withMentionChips(renderer.parse(text).tree, (value) => {
    const segments = messageSegments(value, mentions, candidates);
    if (!segments.some((segment) => segment.type === "mention")) return null;
    return segments.map((segment): ElementContent =>
      segment.type === "text"
        ? { type: "text", value: segment.text }
        : {
            type: "element",
            tagName: "span",
            properties: {
              className: [
                "rounded-sm",
                "px-0.5",
                "font-medium",
                "text-primary",
                ...(segment.keys.includes(myKey) ? ["bg-primary/10"] : []),
              ],
            },
            children: [{ type: "text", value: segment.text }],
          },
    );
  });
  return (
    <div className="chat-markdown min-w-0 [overflow-wrap:anywhere] [word-break:break-word]">
      {renderer.element({ tree })}
    </div>
  );
}
