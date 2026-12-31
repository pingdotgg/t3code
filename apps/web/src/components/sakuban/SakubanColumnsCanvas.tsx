import {
  alignmentTargets,
  buildColumns,
  cardLights,
  columnNeighbor,
  compileContext,
  getAncestors,
  getChildren,
  getSection,
  relocationPlan,
  withChildSlot,
  type CardLight,
  type Placement,
  type RunScope,
  type Section,
  type SpecWorkspace,
} from "@t3tools/shared/sakuban";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, GripVerticalIcon, PlusIcon } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  focusIfNothingFocused,
  focusUnlessTyping,
  isControlActivation,
  isEditableTarget,
  isOwnClick,
} from "./sakubanKeys";
import { SakubanInlineMarkdown, SakubanMarkdown } from "./SakubanMarkdown";
import { SakubanSectionEditor } from "./SakubanSectionEditor";

import "./sakubanCanvas.css";

export interface SakubanColumnsCanvasProps {
  readonly workspace: SpecWorkspace;
  readonly selectedRef: string | null;
  readonly editingRef: string | null;
  readonly scope: RunScope;
  readonly contextHighlight: boolean;
  readonly saving?: boolean;
  readonly canWrite?: boolean;
  readonly editorKeyPrefix?: string | undefined;
  readonly onEditorDirtyChange?: ((dirty: boolean) => void) | undefined;
  /** Changing it lines the columns up again, and takes focus nothing else has. */
  readonly revealKey?: string;
  readonly showTrail?: boolean;
  readonly onSelectSection: (ref: string) => void;
  readonly onStartEdit: (ref: string) => void;
  readonly onCancelEdit: () => void;
  readonly onSaveSection: (ref: string, title: string, body: string) => void | Promise<unknown>;
  readonly onAddSibling?: (ref: string, position: "above" | "below") => void | Promise<unknown>;
  readonly onAddChild?: (ref: string) => void | Promise<unknown>;
  readonly onAddFirstSection?: (chapterKey: string) => void | Promise<unknown>;
  readonly onMoveSibling?: (ref: string, dir: "up" | "down") => void | Promise<unknown>;
  readonly onRelocateCard?: (
    fromRef: string,
    targetRef: string,
    placement: Placement,
  ) => void | Promise<unknown>;
  readonly renderCardMeta?: (section: Section, isSelected: boolean) => ReactNode;
  readonly renderCardFooter?: (section: Section) => ReactNode;
}

interface DropPreview {
  readonly targetRef: string;
  readonly placement: Placement;
  readonly allowed: boolean;
}

const LIGHT_CLASS: Record<CardLight, string> = {
  selected: "z-2 rounded-lg bg-(--sakuban-paper) text-foreground",
  within: "bg-(--sakuban-paper) text-foreground",
  lineage:
    "bg-(--sakuban-paper-near) text-foreground/90 hover:bg-(--sakuban-paper) hover:text-foreground",
  near: "bg-(--sakuban-paper-near) text-foreground/90 hover:bg-(--sakuban-paper) hover:text-foreground",
  far: "bg-(--sakuban-paper-far) text-foreground/65 hover:bg-(--sakuban-paper-near) hover:text-foreground/90",
};

const smoothUnlessReduced = (): ScrollBehavior =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

/** Centres a run of cards in their column. One taller than the column starts at the top. */
function centerInColumn(
  column: HTMLElement,
  first: HTMLElement,
  last: HTMLElement,
  behavior: ScrollBehavior,
): void {
  const offset = column.scrollTop - column.getBoundingClientRect().top;
  const top = first.getBoundingClientRect().top + offset;
  const bottom = last.getBoundingClientRect().bottom + offset;
  const fits = bottom - top <= column.clientHeight - 24;
  column.scrollTo({
    top: fits ? (top + bottom - column.clientHeight) / 2 : top - 16,
    behavior,
  });
}

/** Sits on the edge of the selected card, so selecting one does not move the others. */
function InsertButton({
  label,
  edge,
  onClick,
}: {
  readonly label: string;
  readonly edge: "top" | "bottom";
  readonly onClick: () => void;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 z-20 flex justify-center",
        edge === "top" ? "-top-2.5" : "-bottom-2.5",
      )}
    >
      <span className="pointer-events-auto flex rounded-full border border-border bg-background">
        <Button size="icon-tiny" variant="ghost-muted" aria-label={label} onClick={onClick}>
          <PlusIcon />
        </Button>
      </span>
    </div>
  );
}

export function SakubanColumnsCanvas({
  workspace,
  selectedRef,
  editingRef,
  scope,
  contextHighlight,
  saving = false,
  canWrite = true,
  editorKeyPrefix,
  onEditorDirtyChange,
  revealKey = "",
  showTrail = true,
  onSelectSection,
  onStartEdit,
  onCancelEdit,
  onSaveSection,
  onAddSibling,
  onAddChild,
  onAddFirstSection,
  onMoveSibling,
  onRelocateCard,
  renderCardMeta,
  renderCardFooter,
}: SakubanColumnsCanvasProps) {
  const gt = useGT();
  const [draggingRef, setDraggingRef] = useState<string | null>(null);
  const [dropPreview, setDropPreview] = useState<DropPreview | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const columnRefs = useRef<Map<number, HTMLElement>>(new Map());
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const slotRef = useRef<HTMLButtonElement | null>(null);
  const alignedOnce = useRef(false);

  const selected = getSection(workspace, selectedRef);
  const ancestors = selected ? getAncestors(workspace, selected) : [];
  const lights = cardLights(workspace, selected?.ref ?? null);
  const baseColumns = buildColumns(workspace);
  const columns = withChildSlot(baseColumns, workspace, selected?.ref ?? null);

  const includedSet =
    contextHighlight && selected
      ? new Set(compileContext(workspace, selected.ref, scope)?.includedRefs ?? [])
      : null;

  const revealRef = selected?.ref ?? null;
  const isEditing = editingRef !== null;

  const cardOrder = columns
    .flatMap((column) => column.groups.flatMap((group) => group.sections.map((card) => card.ref)))
    .join("\n");

  const align = useStableCallback((behavior: ScrollBehavior) => {
    if (selected === null) return;
    const targets = alignmentTargets(workspace, selected.ref);
    for (const [depth, column] of columnRefs.current) {
      const refs = targets.get(depth) ?? [];
      const slot = depth === selected.depth + 1 ? slotRef.current : null;
      const first = cardRefs.current.get(refs[0] ?? "") ?? slot;
      const last = cardRefs.current.get(refs.at(-1) ?? "") ?? slot;
      if (first && last) centerInColumn(column, first, last, behavior);
    }
    const canvas = canvasRef.current;
    const own = columnRefs.current.get(selected.depth);
    if (canvas && own) {
      canvas.scrollTo({
        left: own.offsetLeft - (canvas.clientWidth - own.offsetWidth) / 2,
        behavior,
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM so the selection, its parents and its subsections sit side by side
  useLayoutEffect(() => {
    align(alignedOnce.current ? smoothUnlessReduced() : "auto");
    alignedOnce.current = true;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- not on every refetch, which would undo the user's own scrolling
  }, [align, revealRef, revealKey, editingRef, cardOrder]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lines the columns up again when the canvas changes size
  useEffect(() => {
    if (canvasRef.current === null) return;
    return observeResize(canvasRef.current, () => align("auto"));
  }, [align, canvasRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus to the board on opening, so its keys work at once
  useEffect(() => focusUnlessTyping(containerRef.current), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes DOM focus back when a removed card or editor drops it
  useEffect(() => {
    if (!isEditing) focusIfNothingFocused(containerRef.current);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a deleted card or closed dock takes focus with it
  }, [isEditing, revealRef, revealKey]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isEditableTarget(event.target) || isControlActivation(event)) {
      return;
    }
    if (editingRef !== null || !selected) return;

    const mod = event.metaKey || event.ctrlKey;

    if (canWrite && mod && event.key === "Enter") {
      event.preventDefault();
      void onAddSibling?.(selected.ref, event.shiftKey ? "above" : "below");
      return;
    }

    if (canWrite && mod && event.key === "ArrowRight") {
      event.preventDefault();
      void onAddChild?.(selected.ref);
      return;
    }

    if (
      canWrite &&
      !mod &&
      event.altKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      event.preventDefault();
      void onMoveSibling?.(selected.ref, event.key === "ArrowUp" ? "up" : "down");
      return;
    }

    if (mod || event.altKey) return;

    if (event.key === "ArrowDown" || event.key === "j") {
      event.preventDefault();
      const next = columnNeighbor(workspace, selected.ref, "down");
      if (next) onSelectSection(next);
      return;
    }

    if (event.key === "ArrowUp" || event.key === "k") {
      event.preventDefault();
      const prev = columnNeighbor(workspace, selected.ref, "up");
      if (prev) onSelectSection(prev);
      return;
    }

    if (event.key === "ArrowLeft" || event.key === "h") {
      event.preventDefault();
      const parent = ancestors[ancestors.length - 1];
      if (parent) onSelectSection(parent.ref);
      return;
    }

    if (event.key === "ArrowRight" || event.key === "l") {
      event.preventDefault();
      const children = getChildren(workspace, selected);
      if (children[0]) onSelectSection(children[0].ref);
      return;
    }

    if (event.key === "Enter") {
      if (!canWrite) return;
      event.preventDefault();
      onStartEdit(selected.ref);
    }
  };

  // The first click moves the columns, so the second can land on another card.
  const handleCardClick = (event: MouseEvent<HTMLElement>, ref: string) => {
    if (event.detail > 1 || !isOwnClick(event) || window.getSelection()?.toString()) return;
    if (ref !== selected?.ref) onSelectSection(ref);
  };

  const handleCardDoubleClick = (event: MouseEvent<HTMLElement>) => {
    if (!canWrite || !isOwnClick(event) || !selected) return;
    window.getSelection()?.removeAllRanges();
    onStartEdit(selected.ref);
  };

  const computeDropPlacement = (event: DragEvent<HTMLElement>): Placement => {
    const rect = event.currentTarget.getBoundingClientRect();
    const relX = (event.clientX - rect.left) / Math.max(rect.width, 1);
    const relY = (event.clientY - rect.top) / Math.max(rect.height, 1);
    if (relX > 0.72) return "child";
    return relY < 0.5 ? "before" : "after";
  };

  const handleCardDragOver = (event: DragEvent<HTMLElement>, target: Section) => {
    if (!canWrite || !draggingRef || draggingRef === target.ref || !onRelocateCard) return;
    event.preventDefault();
    const placement = computeDropPlacement(event);
    const fromSection = getSection(workspace, draggingRef);
    const fromChapter = fromSection
      ? workspace.chapters.find((c) => c.key === fromSection.chapterKey)
      : null;
    const targetChapter = workspace.chapters.find((c) => c.key === target.chapterKey);
    const plan =
      fromSection && fromChapter && targetChapter && fromChapter.path === targetChapter.path
        ? relocationPlan(fromChapter, fromSection, target, placement)
        : { refused: "unsafe" as const };
    setDropPreview({
      targetRef: target.ref,
      placement,
      allowed: !("refused" in plan),
    });
  };

  const handleCardDrop = (event: DragEvent<HTMLElement>, target: Section) => {
    event.preventDefault();
    const sourceRef = draggingRef;
    const preview = dropPreview;
    setDraggingRef(null);
    setDropPreview(null);
    if (!canWrite || !sourceRef || !preview || !preview.allowed || sourceRef === target.ref) return;
    void onRelocateCard?.(sourceRef, target.ref, preview.placement);
  };

  const lineageTrail = selected ? [...ancestors, selected] : [];

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-sakuban="canvas-frame"
      className="relative flex h-full min-h-0 flex-col bg-(--sakuban-desk) outline-none"
    >
      {showTrail && lineageTrail.length > 0 ? (
        <div data-sakuban="trail-strip">
          <nav aria-label={gt`Section lineage`} data-sakuban="trail">
            {lineageTrail.map((step, index) => (
              <div key={step.ref} className="flex shrink-0 items-center gap-0.5">
                {index > 0 ? <ChevronRightIcon className="size-3 opacity-50" /> : null}
                <button
                  type="button"
                  onClick={() => onSelectSection(step.ref)}
                  className={cn(
                    "rounded-full px-1.5 py-0.5 transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    step.ref === selected?.ref && "font-medium text-foreground",
                  )}
                >
                  {step.title}
                </button>
              </div>
            ))}
          </nav>
        </div>
      ) : null}

      <div
        ref={canvasRef}
        data-sakuban="canvas"
        className="relative flex min-h-0 flex-1 gap-px overflow-x-auto overflow-y-hidden bg-(--sakuban-desk)"
      >
        {columns.map((column) => (
          <div
            key={column.depth}
            ref={(node) => {
              if (node) {
                columnRefs.current.set(column.depth, node);
              } else {
                columnRefs.current.delete(column.depth);
              }
            }}
            data-sakuban="column"
            className="h-full shrink-0 overflow-x-hidden overflow-y-auto overscroll-contain"
          >
            {column.groups.map((group) => {
              const preamble = group.preamble?.trim() ? group.preamble : null;
              const lastIndex = group.sections.length - 1;

              return (
                <div key={group.key} className="mb-2 flex flex-col gap-px">
                  {group.label !== null ? (
                    <div className="flex items-center justify-between gap-2 px-1 pb-1">
                      <span dir="ltr" className="truncate font-mono text-2xs text-muted-foreground">
                        {group.label}
                      </span>
                      {group.sections.length === 0 && canWrite && onAddFirstSection ? (
                        <Button
                          size="micro"
                          variant="ghost-muted"
                          onClick={() => void onAddFirstSection(group.chapterKey)}
                        >
                          <PlusIcon />
                          <T>Add section</T>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}

                  {preamble !== null ? (
                    <div
                      className={cn(
                        "rounded-t-lg px-5 py-3 italic",
                        LIGHT_CLASS.far,
                        lastIndex === -1 && "rounded-b-lg",
                      )}
                    >
                      <SakubanMarkdown
                        text={preamble}
                        workspace={workspace}
                        chapterKey={group.chapterKey}
                        onSelectSection={onSelectSection}
                      />
                    </div>
                  ) : null}

                  {group.sections.map((section, index) => {
                    const isSelected = section.ref === selected?.ref;
                    const isCardEditing = section.ref === editingRef;
                    const isEmpty = section.body.trim().length === 0;
                    const preview = dropPreview?.targetRef === section.ref ? dropPreview : null;
                    const footerContent = isSelected ? renderCardFooter?.(section) : null;

                    return (
                      <article
                        key={section.ref}
                        ref={(node) => {
                          if (node) {
                            cardRefs.current.set(section.ref, node);
                          } else {
                            cardRefs.current.delete(section.ref);
                          }
                        }}
                        aria-current={isSelected || undefined}
                        className={cn(
                          "relative transition duration-150",
                          index === 0 && preamble === null && "rounded-t-lg",
                          index === lastIndex && "rounded-b-lg",
                          LIGHT_CLASS[lights.get(section.ref) ?? "far"],
                          includedSet !== null &&
                            !includedSet.has(section.ref) &&
                            "opacity-25 hover:opacity-60",
                        )}
                        onDragOver={(event) => handleCardDragOver(event, section)}
                        onDragLeave={() => {
                          if (dropPreview?.targetRef === section.ref) {
                            setDropPreview(null);
                          }
                        }}
                        onDrop={(event) => handleCardDrop(event, section)}
                      >
                        {isSelected ? (
                          <span
                            aria-hidden
                            className="pointer-events-none absolute inset-0 z-10 rounded-lg border border-s-3 border-primary"
                          />
                        ) : null}
                        {preview !== null ? (
                          <span
                            aria-hidden
                            className={cn(
                              "pointer-events-none absolute z-20",
                              preview.allowed ? "border-primary" : "border-destructive",
                              preview.placement === "before" && "inset-x-0 top-0 border-t-2",
                              preview.placement === "after" && "inset-x-0 bottom-0 border-b-2",
                              preview.placement === "child" && "inset-0 border-2",
                            )}
                          />
                        ) : null}

                        {isCardEditing ? (
                          <div className="px-5 py-3">
                            <SakubanSectionEditor
                              key={`${editorKeyPrefix ?? ""}:${section.ref}`}
                              section={section}
                              workspace={workspace}
                              saving={saving}
                              {...(onEditorDirtyChange
                                ? { onDirtyChange: onEditorDirtyChange }
                                : {})}
                              onSave={(title, body) => onSaveSection(section.ref, title, body)}
                              onCancel={onCancelEdit}
                            />
                          </div>
                        ) : (
                          <div
                            onClick={(event) => handleCardClick(event, section.ref)}
                            onDoubleClick={handleCardDoubleClick}
                            className={cn(
                              "group flex flex-col gap-1 px-5 pt-3 pb-3.5",
                              !isSelected && "cursor-pointer",
                            )}
                          >
                            <div className="flex min-w-0 items-start gap-2">
                              {canWrite && onRelocateCard ? (
                                <span
                                  draggable
                                  onDragStart={(event) => {
                                    event.dataTransfer.effectAllowed = "move";
                                    event.dataTransfer.setData("text/plain", section.ref);
                                    setDraggingRef(section.ref);
                                  }}
                                  onDragEnd={() => {
                                    setDraggingRef(null);
                                    setDropPreview(null);
                                  }}
                                  className={cn(
                                    "absolute start-1 top-4 cursor-grab opacity-0 transition-opacity group-hover:opacity-50 active:cursor-grabbing",
                                    isSelected && "opacity-50",
                                  )}
                                  aria-label={gt`Drag to move or reparent`}
                                >
                                  <GripVerticalIcon className="size-3.5" />
                                </span>
                              ) : null}
                              <h3
                                dir={textDirection(section.title)}
                                className="min-w-0 flex-1 text-base leading-snug font-semibold wrap-anywhere"
                              >
                                <SakubanInlineMarkdown
                                  text={section.title}
                                  workspace={workspace}
                                  chapterKey={section.chapterKey}
                                  onSelectSection={onSelectSection}
                                />
                              </h3>
                              {renderCardMeta ? (
                                <div className="flex h-5.5 shrink-0 items-center">
                                  {renderCardMeta(section, isSelected)}
                                </div>
                              ) : null}
                            </div>
                            <SakubanMarkdown
                              text={section.body}
                              workspace={workspace}
                              chapterKey={section.chapterKey}
                              onSelectSection={onSelectSection}
                            />
                            {isSelected && isEmpty && canWrite ? (
                              <p className="text-sm text-muted-foreground italic">
                                <T>Double-click or press Enter to write prose…</T>
                              </p>
                            ) : null}
                          </div>
                        )}

                        {isSelected && !isCardEditing ? (
                          <>
                            {footerContent ? (
                              <div className="sticky bottom-0 rounded-b-lg bg-(--sakuban-paper) px-2 pb-1">
                                {footerContent}
                              </div>
                            ) : null}
                            {canWrite && onAddSibling ? (
                              <>
                                <InsertButton
                                  edge="top"
                                  label={gt`Add section above`}
                                  onClick={() => void onAddSibling(section.ref, "above")}
                                />
                                <InsertButton
                                  edge="bottom"
                                  label={gt`Add section below`}
                                  onClick={() => void onAddSibling(section.ref, "below")}
                                />
                              </>
                            ) : null}
                          </>
                        ) : null}
                      </article>
                    );
                  })}

                  {group.slot && canWrite && onAddChild ? (
                    <button
                      ref={slotRef}
                      type="button"
                      onClick={() => void onAddChild(group.slot!)}
                      className="mt-1.5 flex min-h-11 items-center gap-1.5 rounded-lg border border-dashed border-muted-foreground/40 px-5 text-start text-xs text-muted-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring hover:border-primary/50 hover:text-foreground"
                    >
                      <PlusIcon className="size-3.5" />
                      <T>Add subsection</T>
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
