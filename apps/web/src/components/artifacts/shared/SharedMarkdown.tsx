import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import type { ComponentProps } from "react";

import { handleMarkdownFragmentClick } from "~/components/chat/markdownFragments";
import { createMarkdownRenderer } from "~/components/chat/markdownRenderer";

const SAFE_URL = /^(?:https?:|mailto:|tel:|#|data:image\/)/i;

function SharedLink({ node: _node, ...props }: ComponentProps<"a"> & { readonly node?: unknown }) {
  const { href } = props;
  // It pointed at a file or chat of the owner's.
  if (!href) return <span>{props.children}</span>;
  return href.startsWith("#") ? (
    <a {...props} onClick={(event) => handleMarkdownFragmentClick(event, href)} />
  ) : (
    <a {...props} target="_blank" rel="noopener noreferrer" />
  );
}

/** A picture kept beside the file was not shared with it, so its description stands in. */
function SharedImage({
  node: _node,
  ...props
}: ComponentProps<"img"> & { readonly node?: unknown }) {
  return props.src ? <img {...props} alt={props.alt ?? ""} /> : <span>{props.alt}</span>;
}

/** A wide table scrolls by itself, so the text around it stays on a phone's screen. */
function ScrollingTable({
  node: _node,
  ...props
}: ComponentProps<"table"> & { readonly node?: unknown }) {
  return (
    <div className="chat-markdown-table-container overflow-x-auto">
      <table {...props} />
    </div>
  );
}

/** The app's Markdown, without the parts that open files, chats and pull requests. */
const markdown = createMarkdownRenderer({
  markdown: { math: true, breaks: false, escapeHtml: false, insights: false, extensions: {} },
  components: { a: SharedLink, img: SharedImage, table: ScrollingTable },
  urlTransform: (url) => (SAFE_URL.test(url.trim()) ? url : ""),
});

export default function SharedMarkdown(props: { readonly text: string }) {
  return (
    <article className="chat-markdown mx-auto w-full max-w-3xl px-5 py-8 text-sm leading-relaxed [overflow-wrap:anywhere] sm:px-8">
      {markdown.element(markdown.parse(maskMarkdownFrontmatter(props.text)))}
    </article>
  );
}
