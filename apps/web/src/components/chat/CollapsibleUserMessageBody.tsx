import { memo, useId, useState, type ReactNode } from "react";
import { T } from "gt-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { findRevealRef } from "./markdownFindContext";
import { useTallEnoughToFold } from "./useTallEnoughToFold";

const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;

const COLLAPSED_USER_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;

export const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  readonly collapsible: boolean;
  readonly preserveComposerFocus?: boolean;
  readonly timelineFind?: boolean;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const timelineFind = props.timelineFind !== false;
  const revealForFind = () => setExpanded(true);
  const revealRef = timelineFind ? findRevealRef(revealForFind) : undefined;
  const { ref: contentRef, tallEnough: canCollapse } = useTallEnoughToFold(props.collapsible);
  const isCollapsed = canCollapse && !expanded;

  return (
    <div>
      <div
        id={bodyId}
        ref={revealRef}
        className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
        data-user-message-body="true"
        data-thread-find-text={timelineFind ? "true" : undefined}
        data-thread-find-fold={timelineFind && isCollapsed ? "" : undefined}
        data-user-message-collapsed={isCollapsed ? "true" : "false"}
        data-user-message-collapsible={canCollapse ? "true" : "false"}
        data-user-message-fade={isCollapsed ? "true" : "false"}
        onFocusCapture={() => {
          if (isCollapsed) setExpanded(true);
        }}
        style={
          isCollapsed
            ? {
                WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
              }
            : undefined
        }
      >
        <div ref={contentRef}>{props.children}</div>
      </div>
      {canCollapse ? (
        <div className="mt-1.5 flex items-center justify-end gap-2" data-user-message-footer="true">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            aria-expanded={expanded}
            aria-controls={bodyId}
            data-scroll-anchor-ignore
            onPointerDown={
              props.preserveComposerFocus ? (event) => event.preventDefault() : undefined
            }
            onClick={() => setExpanded((value) => !value)}
            className="-ml-1"
          >
            {expanded ? <T>Show less</T> : <T>Show full message</T>}
          </Button>
        </div>
      ) : null}
    </div>
  );
});
