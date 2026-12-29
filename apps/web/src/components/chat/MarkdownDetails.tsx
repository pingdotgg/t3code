import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { flushSync } from "react-dom";
import {
  Children,
  isValidElement,
  use,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { findRevealRef, MarkdownFindContext } from "./markdownFindContext";
import { HoldTimelinePositionCtx } from "./timelineRowContext";

const focusOnMount = (element: HTMLElement | null) => {
  if (element && element.ownerDocument.activeElement === element.ownerDocument.body)
    element.focus();
};

const armMode = (target: HTMLElement) =>
  target.ownerDocument.activeElement === target ? "focus" : "hover";

/** The height the panel adds to its row when open, whatever its animation shows now. */
const panelHeight = (body: HTMLElement | null) => body?.parentElement?.scrollHeight ?? 0;

export function MarkdownDetails({
  children,
  open = false,
  dir,
}: Pick<ComponentProps<"details">, "children" | "open" | "dir">) {
  const gt = useGT();
  const [isOpen, setIsOpen] = useState(open);
  const [armed, setArmed] = useState<"hover" | "focus" | null>(null);
  const searching = use(MarkdownFindContext);
  const holdTimelinePosition = use(HoldTimelinePositionCtx);
  const body = useRef<HTMLDivElement | null>(null);
  const openedByReader = useRef(false);
  const followOnceClosed = useRef<(() => void) | undefined>(undefined);
  // Created once: a new ref callback would detach and attach again on every render.
  const [bodyRef] = useState(() => (element: HTMLDivElement) => {
    body.current = element;
    if (openedByReader.current) {
      openedByReader.current = false;
      holdTimelinePosition?.(panelHeight(element))?.();
    }
    return () => {
      body.current = null;
      followOnceClosed.current?.();
      followOnceClosed.current = undefined;
    };
  });
  const expanded = isOpen;
  const revealForFind = () => setIsOpen(true);
  // Base UI only listens for `beforematch` on a panel mounted at its first
  // render; a closed panel mounts later, when find starts, so listen here.
  const revealRef = findRevealRef(revealForFind);
  const childNodes = Children.toArray(children);
  const summaryIndex = childNodes.findIndex(
    (child) => isValidElement(child) && child.type === "summary",
  );
  const summaryNode = summaryIndex >= 0 ? childNodes[summaryIndex] : null;
  const summary =
    isValidElement<{ children?: ReactNode }>(summaryNode) && summaryNode.props.children
      ? summaryNode.props.children
      : gt({ context: "fallback title of a collapsible section" })`Details`;
  const content = childNodes.filter((_, index) => index !== summaryIndex);

  // Most details stay closed: mount Base UI on hover or focus, before the first click.
  if (!armed && !expanded && !searching) {
    return (
      <div className="my-2 border-y border-border/60" dir={dir}>
        <div data-slot="collapsible" data-markdown-details="" data-markdown-details-open="false">
          <button
            type="button"
            aria-expanded="false"
            className="flex w-full cursor-pointer items-center gap-2 py-2 text-start text-sm font-medium text-foreground"
            data-slot="collapsible-trigger"
            data-markdown-details-summary=""
            // Synchronously, so the pointer's next events reach Base UI's trigger.
            onPointerEnter={(event) => flushSync(() => setArmed(armMode(event.currentTarget)))}
            // Swapping between mousedown and mouseup drops the click, so only keyboard focus arms.
            onFocus={(event) => {
              if (!event.currentTarget.matches(":focus-visible")) return;
              flushSync(() => setArmed("focus"));
            }}
            onClick={(event) => {
              holdTimelinePosition?.();
              openedByReader.current = true;
              setArmed(armMode(event.currentTarget));
              setIsOpen(true);
            }}
          >
            <ChevronRightIcon
              className="size-4 shrink-0 text-muted-foreground transition-transform [&:dir(rtl)]:rotate-180"
              aria-hidden
            />
            <span>{summary}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="my-2 border-y border-border/60" dir={dir}>
      <Collapsible
        open={expanded}
        onOpenChange={(nextOpen) => {
          openedByReader.current = nextOpen;
          followOnceClosed.current = holdTimelinePosition?.(
            nextOpen ? undefined : -panelHeight(body.current),
          );
          setArmed((current) => current ?? "hover");
          setIsOpen(nextOpen);
        }}
        data-markdown-details=""
        data-markdown-details-open={expanded ? "true" : "false"}
      >
        <CollapsibleTrigger
          className="group/details-summary flex w-full items-center gap-2 py-2 text-start text-sm font-medium text-foreground"
          data-markdown-details-summary=""
          // The swap replaced a focused placeholder button.
          ref={armed === "focus" ? focusOnMount : undefined}
        >
          <ChevronRightIcon
            className="size-4 shrink-0 text-muted-foreground transition-transform [&:dir(rtl)]:group-not-data-panel-open/details-summary:rotate-180 group-data-panel-open/details-summary:rotate-90"
            aria-hidden
          />
          <span>{summary}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel ref={revealRef} hiddenUntilFound={searching}>
          <div
            className="pb-3 ps-6 text-foreground/[calc(90%+var(--appearance-contrast-boost)/10)]"
            data-markdown-details-content=""
            ref={bodyRef}
          >
            {content}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
