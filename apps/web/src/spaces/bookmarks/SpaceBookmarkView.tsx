import { T } from "gt-react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { isSpaceBookmarkBlock, spaceBookmarkDisplay } from "@t2code/client-runtime/spaces";
import type { SpaceBlock } from "@t2code/contracts/spaces";

import { useBookmarkPending } from "./bookmarkPreview";

/** A link card from stored data only; the page never fetches anything to draw it. */
export function SpaceBookmarkView({ node }: NodeViewProps) {
  const block = node.attrs.block as SpaceBlock;
  const pending = useBookmarkPending(block.id);
  if (!isSpaceBookmarkBlock(block)) return null;
  const { href, title, description, host } = spaceBookmarkDisplay(block);
  const body = (
    <>
      <span className="block truncate font-medium text-sm">{title}</span>
      {description === null ? null : (
        <span className="mt-0.5 line-clamp-2 block text-muted-foreground text-sm">
          {description}
        </span>
      )}
      <span className="mt-1 block truncate text-muted-foreground text-xs">
        {block.content.siteName ?? host}
        {" · "}
        {block.content.url}
      </span>
      {pending ? (
        <span className="mt-1 block text-muted-foreground text-xs">
          <T>Loading preview…</T>
        </span>
      ) : null}
    </>
  );
  const className = "block rounded-lg border px-3 py-2 text-foreground no-underline";
  return (
    <NodeViewWrapper data-space-block={block.id} data-space-type="bookmark" contentEditable={false}>
      {href === null ? (
        <span className={className}>{body}</span>
      ) : (
        <a
          data-space-bookmark-link=""
          href={href}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className={`${className} hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring`}
        >
          {body}
        </a>
      )}
    </NodeViewWrapper>
  );
}
