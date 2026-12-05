import { type ComponentProps, type ReactNode, type Ref, use, useId, useState } from "react";
import * as Schema from "effect/Schema";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSqueezeContext } from "./ThreadDetailsSqueezeList";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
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
export const THREAD_DETAILS_COMPOSER_CLASS_NAME = "surface-composer rounded-lg p-0.5";

/** Cards remember their collapse state and move by dragging their heading. */
export function ThreadDetailsSection({
  title,
  children,
  contentRef,
  summary,
  action,
  variant = "card",
  squeeze,
  ...props
}: Omit<
  ComponentProps<"section">,
  "className" | "style" | "title" | "aria-labelledby" | "hidden"
> & {
  title: string;
  contentRef?: Ref<HTMLDivElement>;
  summary?: ReactNode;
  action?: ReactNode;
  variant?: "card" | "workspace" | "usage";
  /** A squeezed inline card folds this card to its header line, or drops it, as one section. */
  squeeze?: {
    readonly id: string;
    /** It shows running or waiting things, so it folds and drops last. */
    readonly active: boolean;
    /** Shown on the folded header line when it has no summary. */
    readonly count?: number;
  };
}) {
  const contentId = useId();
  const [isCollapsed, setCollapsed] = useLocalStorage(
    "thread-details:collapsed:" + title,
    false,
    Schema.Boolean,
  );
  const order = useClientSettings(resolveThreadDetailsOrder);
  const card = variant === "card";
  const squeezeState = use(ThreadDetailsSqueezeContext);
  const unit = card && squeeze ? `card:${squeeze.id}` : undefined;
  // Opened from its folded header line, the card holds whole for this thread until folded back.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const opened = unit !== undefined && openedFor !== null && openedFor === squeezeState.threadKey;
  const foldable = unit !== undefined && !opened && !isCollapsed && children != null;
  const clip = foldable ? squeezeState.headers[unit] : undefined;
  const folded = clip !== undefined;
  const peeking = foldable && !folded && squeezeState.peeks.has(unit);
  // Folded or peeking, the header line opens the card; opened, it folds it back.
  const asRow = folded || peeking || opened;
  const shownSummary = summary || (asRow ? squeeze?.count : undefined);
  return (
    <section
      {...props}
      aria-label={title}
      data-thread-details-card={card || undefined}
      data-thread-details-unit={unit}
      data-thread-details-squeeze-active={(unit !== undefined && squeeze?.active) || undefined}
      data-thread-details-fold-section={foldable ? unit : undefined}
      data-thread-details-folded={folded || undefined}
      hidden={(unit !== undefined && squeezeState.cut.has(unit)) || undefined}
      className={cn(
        card && "surface-tray rounded-pane p-1",
        variant === "usage" && "contents",
        folded && "overflow-clip",
      )}
      // Folded, the body stays laid out under the clip, so the card still measures it whole.
      style={folded ? { maxHeight: clip } : undefined}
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
          className={cn(
            "flex h-7 items-center gap-1",
            // As a row, the row's own inset keeps the title where the heading has it.
            asRow ? "ps-0.5" : "ps-3",
            action ? "pe-0" : "pe-1",
          )}
          draggable
          onDragStart={(event) => {
            const block: ThreadDetailsBlockId | undefined = blockIdOf(event.currentTarget);
            if (block === undefined) return;
            event.dataTransfer.setData(CARD_DRAG_TYPE, block);
            event.dataTransfer.effectAllowed = "move";
          }}
        >
          <ThreadDetailsControl
            part={asRow ? "row" : "heading"}
            className={asRow ? "min-w-0 flex-1" : undefined}
            aria-expanded={asRow ? opened : !isCollapsed}
            aria-controls={contentId}
            onClick={() => {
              if (!asRow) {
                setCollapsed(!isCollapsed);
                return;
              }
              setOpenedFor(opened ? null : squeezeState.threadKey);
              squeezeState.onOpenChange();
            }}
          >
            <span className="shrink-0">{title}</span>
            {shownSummary ? (
              <span className="ms-auto truncate text-caption text-muted-foreground">
                {shownSummary}
              </span>
            ) : null}
            {asRow ? (
              opened ? (
                <ChevronUpIcon
                  aria-hidden
                  className={cn(
                    THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                    Boolean(shownSummary) && "ms-0",
                  )}
                />
              ) : (
                <ChevronDownIcon
                  aria-hidden
                  className={cn(
                    THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                    Boolean(shownSummary) && "ms-0",
                  )}
                />
              )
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
          data-thread-details-section-body={unit !== undefined || undefined}
          data-thread-details-open-list={opened || undefined}
          className={cn(
            variant === "usage" ? "contents" : "flex flex-col",
            card && THREAD_DETAILS_COMPOSER_CLASS_NAME,
            card && isCollapsed && "hidden",
            folded && "invisible",
          )}
        >
          {unit === undefined ? (
            children
          ) : (
            <ThreadDetailsSqueezeContext
              value={
                opened
                  ? { ...squeezeState, squeezable: false }
                  : peeking
                    ? { ...squeezeState, peeking: true }
                    : squeezeState
              }
            >
              {children}
            </ThreadDetailsSqueezeContext>
          )}
        </div>
      )}
    </section>
  );
}
