import { useId, useState, type ReactNode } from "react";
import { T } from "gt-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { findRevealRef } from "./markdownFindContext";
import { useTallEnoughToFold } from "./useTallEnoughToFold";

const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;

export function CollapsibleUserMessageBody(props: {
  readonly collapsible: boolean;
  readonly preserveComposerFocus?: boolean;
  readonly timelineFind?: boolean;
  readonly foldedHeightRem?: number;
  readonly foldThresholdRem?: number;
  readonly contentClassName?: string | undefined;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const timelineFind = props.timelineFind !== false;
  const foldedHeightRem = props.foldedHeightRem ?? 11;
  const foldThresholdRem = props.foldThresholdRem ?? foldedHeightRem * 2;
  const fadeHeightRem = Math.min(COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM, foldedHeightRem / 3);
  const fadeMask = `linear-gradient(to bottom, black calc(100% - ${fadeHeightRem}rem), transparent)`;
  const revealForFind = () => setExpanded(true);
  const revealRef = timelineFind ? findRevealRef(revealForFind) : undefined;
  const { ref: contentRef, tallEnough: canCollapse } = useTallEnoughToFold(
    props.collapsible,
    foldedHeightRem,
    foldThresholdRem,
  );
  const isCollapsed = canCollapse && !expanded;

  return (
    <div>
      <div
        id={bodyId}
        ref={revealRef}
        className={cn("relative", isCollapsed && "overflow-hidden")}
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
                maxHeight: `${foldedHeightRem}rem`,
                WebkitMaskImage: fadeMask,
                maskImage: fadeMask,
              }
            : undefined
        }
      >
        <div ref={contentRef} className={props.contentClassName}>
          {props.children}
        </div>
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
}
