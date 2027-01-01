import { useGT } from "gt-react";
import { useId, useRef, useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { observeResize } from "~/lib/observeResize";
import { LRUCache } from "~/lib/lruCache";

// Right-panel tabs unmount when switched away, so expansion outlives the component.
const expandedComments = new LRUCache<boolean>(256, 64 * 1024);

export function PullRequestCommentBody({
  className,
  expandedKey,
  ...props
}: ComponentProps<typeof PullRequestMarkdown> & { expandedKey: string }) {
  const gt = useGT();
  const [expanded, setExpandedState] = useState(() => expandedComments.get(expandedKey) ?? false);
  const setExpanded = (next: boolean) => {
    expandedComments.set(expandedKey, next, 8 + expandedKey.length * 2);
    setExpandedState(next);
  };
  const [overflowing, setOverflowing] = useState(false);
  const id = useId();
  const comment = useRef<HTMLDivElement>(null);

  return (
    // The scroll margin is the height of the summary's sticky section heading.
    <div ref={comment} className={cn("min-w-0 scroll-mt-10", className)}>
      <div
        id={id}
        className={cn("relative", !expanded && "max-h-[240px] overflow-hidden")}
        onFocusCapture={() => setExpanded(true)}
      >
        <div
          ref={(element) => {
            if (element === null) return;
            return observeResize(element, ([entry]) => {
              if (entry) setOverflowing(entry.contentRect.height > 240);
            });
          }}
        >
          <PullRequestMarkdown {...props} />
        </div>
        {overflowing && !expanded ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background to-transparent"
          />
        ) : null}
      </div>
      {overflowing ? (
        <Button
          size="xs"
          variant="ghost-muted"
          className="mt-2"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => {
            if (!expanded) {
              setExpanded(true);
              return;
            }
            // "nearest" leaves a comment taller than the view where it is, so collapse it first.
            flushSync(() => setExpanded(false));
            comment.current?.scrollIntoView({ block: "nearest" });
          }}
        >
          {expanded ? gt`Show less` : gt`Show full comment`}
        </Button>
      ) : null}
    </div>
  );
}
