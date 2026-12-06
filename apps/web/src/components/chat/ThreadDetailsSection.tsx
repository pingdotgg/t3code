import { type ComponentProps, type ReactNode, type Ref, useId } from "react";
import * as Schema from "effect/Schema";
import { ChevronDownIcon } from "lucide-react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  THREAD_DETAILS_BLOCKS,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";

const CARD_DRAG_TYPE = "application/x-t3-details-card";

// Cards drag by their heading too; the drop moves the block holding them in the saved order.
const blockIdOf = (element: Element) => {
  const id = element.closest<HTMLElement>("[data-thread-details-block-id]")?.dataset
    .threadDetailsBlockId;
  return THREAD_DETAILS_BLOCKS.find((block) => block.id === id)?.id;
};

/** The rounded body cards and the workspace tray hold their rows in. */
export const THREAD_DETAILS_COMPOSER_CLASS_NAME = "surface-composer rounded-row-card p-0.5";

/** Cards remember their collapse state and move by dragging their heading. */
export function ThreadDetailsSection({
  title,
  children,
  contentRef,
  summary,
  collapsedSummary,
  action,
  variant = "card",
  ...props
}: Omit<
  ComponentProps<"section">,
  "className" | "style" | "title" | "aria-labelledby" | "hidden"
> & {
  title: string;
  contentRef?: Ref<HTMLDivElement>;
  summary?: ReactNode;
  /** Shown on the header when collapsed and `summary` is absent. */
  collapsedSummary?: ReactNode;
  action?: ReactNode;
  variant?: "card" | "usage";
}) {
  const contentId = useId();
  const [isCollapsed, setCollapsed] = useLocalStorage(
    "thread-details:collapsed:" + title,
    false,
    Schema.Boolean,
  );
  const order = useClientSettings(resolveThreadDetailsOrder);
  const card = variant === "card";
  const shownSummary = summary ?? (isCollapsed ? collapsedSummary : undefined);
  return (
    <section
      {...props}
      aria-label={title}
      data-thread-details-card={card || undefined}
      className={cn(card && "surface-tray rounded-pane p-1", variant === "usage" && "contents")}
      onDragOver={
        card
          ? (event) => {
              if (event.dataTransfer.types.includes(CARD_DRAG_TYPE)) event.preventDefault();
            }
          : undefined
      }
      onDrop={
        card
          ? (event) => {
              const source = THREAD_DETAILS_BLOCKS.find(
                (block) => block.id === event.dataTransfer.getData(CARD_DRAG_TYPE),
              )?.id;
              const target = blockIdOf(event.currentTarget);
              if (source === undefined || target === undefined || source === target) return;
              event.preventDefault();
              void updateClientSettings({
                threadDetailsOrder: moveThreadDetailsBlock(order, source, target),
              });
            }
          : undefined
      }
    >
      {card ? (
        <div
          className={cn("flex h-7 items-center gap-1 ps-3", action ? "pe-0" : "pe-1.5")}
          draggable
          onDragStart={(event) => {
            const block: ThreadDetailsBlockId | undefined = blockIdOf(event.currentTarget);
            if (block === undefined) return;
            event.dataTransfer.setData(CARD_DRAG_TYPE, block);
            event.dataTransfer.effectAllowed = "move";
          }}
        >
          <ThreadDetailsControl
            part="heading"
            className="self-stretch"
            aria-expanded={!isCollapsed}
            aria-controls={children == null ? undefined : contentId}
            onClick={() => setCollapsed(!isCollapsed)}
          >
            {children == null ? null : (
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3 shrink-0 text-dim-foreground transition-transform duration-150 motion-reduce:transition-none",
                  isCollapsed && "-rotate-90",
                )}
              />
            )}
            <span className="shrink-0">{title}</span>
            {shownSummary !== undefined ? (
              <span className="ms-auto truncate text-caption text-muted-foreground">
                {shownSummary}
              </span>
            ) : null}
          </ThreadDetailsControl>
          {action}
        </div>
      ) : null}
      {/* A card with only a heading (Lineage keeping its menu) draws no empty tray. */}
      {children == null ? null : (
        <div
          id={contentId}
          ref={contentRef}
          hidden={card && isCollapsed}
          className={cn(
            variant === "usage" ? "contents" : "flex flex-col",
            card && THREAD_DETAILS_COMPOSER_CLASS_NAME,
            card && isCollapsed && "hidden",
          )}
        >
          {children}
        </div>
      )}
    </section>
  );
}
