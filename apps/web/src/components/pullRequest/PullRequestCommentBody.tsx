import { useUiTranslation } from "~/hooks/useUiTranslation";

import { useId, useRef, useState, type ComponentProps } from "react";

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
  const t = useUiTranslation();
  const [expanded, setExpandedState] = useState(() => expandedComments.get(expandedKey) ?? false);
  const setExpanded = (next: boolean) => {
    expandedComments.set(expandedKey, next, 8 + expandedKey.length * 2);
    setExpandedState(next);
  };
  const [overflowing, setOverflowing] = useState(false);
  const clip = useRef<HTMLDivElement>(null);
  const id = useId();

  return (
    <div className={cn("min-w-0", className)}>
      <div
        ref={clip}
        id={id}
        className={cn("relative", !expanded && "max-h-[240px] overflow-hidden")}
        onFocusCapture={() => setExpanded(true)}
      >
        <div
          data-privacy="message"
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
            if (expanded) clip.current?.scrollIntoView({ block: "nearest" });
            setExpanded(!expanded);
          }}
        >
          {expanded ? t("Show less") : t("Show full comment")}
        </Button>
      ) : null}
    </div>
  );
}
