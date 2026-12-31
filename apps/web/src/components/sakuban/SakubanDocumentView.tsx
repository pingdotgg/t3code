import { getSection, type SpecWorkspace } from "@t3tools/shared/sakuban";
import { useEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import { focusIfNothingFocused, isControlActivation, isOwnClick } from "./sakubanKeys";
import { SakubanInlineMarkdown, SakubanMarkdown } from "./SakubanMarkdown";
import { SakubanSectionEditor } from "./SakubanSectionEditor";

import "./sakubanCanvas.css";

export interface SakubanDocumentViewProps {
  readonly workspace: SpecWorkspace;
  readonly selectedRef: string | null;
  readonly selectedChapterKey?: string | null | undefined;
  readonly editingRef: string | null;
  readonly editorKeyPrefix?: string | undefined;
  readonly saving?: boolean;
  readonly canWrite?: boolean;
  readonly revealKey: string;
  readonly onSelectSection: (ref: string) => void;
  readonly onStartEdit: (ref: string) => void;
  readonly onCancelEdit: () => void;
  readonly onSaveSection: (ref: string, title: string, body: string) => void | Promise<unknown>;
  readonly onEditorDirtyChange?: ((dirty: boolean) => void) | undefined;
}

function headingClass(level: number): string {
  switch (level) {
    case 1:
      return "text-xl font-semibold tracking-tight";
    case 2:
      return "text-lg font-semibold tracking-tight";
    case 3:
      return "text-base font-semibold";
    default:
      return "text-sm font-semibold";
  }
}

export function SakubanDocumentView({
  workspace,
  selectedRef,
  selectedChapterKey = null,
  editingRef,
  editorKeyPrefix,
  saving = false,
  canWrite = false,
  revealKey,
  onSelectSection,
  onStartEdit,
  onCancelEdit,
  onSaveSection,
  onEditorDirtyChange,
}: SakubanDocumentViewProps) {
  const selected = getSection(workspace, selectedRef);
  const revealRef = selected?.ref ?? null;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());
  const chapterRefs = useRef<Map<string, HTMLElement>>(new Map());
  const hasRevealedRef = useRef(false);
  const lastEditedRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM to the section or chapter selected via search, outline, or wikilink
  useEffect(() => {
    const target = selectedChapterKey
      ? chapterRefs.current.get(selectedChapterKey)
      : revealRef
        ? sectionRefs.current.get(revealRef)
        : null;
    if (!target) return;
    const isFirstReveal = !hasRevealedRef.current;
    hasRevealedRef.current = true;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({
      block: "start",
      behavior: isFirstReveal || reduceMotion ? "auto" : "smooth",
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new revealKey scrolls the same target back into view
  }, [sectionRefs, chapterRefs, revealRef, selectedChapterKey, revealKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns keyboard focus to the edited section or revealed section when closing the editor or search modal
  useEffect(() => {
    if (editingRef !== null) {
      lastEditedRef.current = editingRef;
      return;
    }
    const target =
      (lastEditedRef.current ? sectionRefs.current.get(lastEditedRef.current) : null) ??
      (revealRef ? sectionRefs.current.get(revealRef) : null) ??
      rootRef.current;
    lastEditedRef.current = null;
    focusIfNothingFocused(target);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- revealKey re-runs focus restoration after modal close
  }, [editingRef, revealRef, revealKey]);

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-sakuban="document"
      className="h-full overflow-y-auto bg-(--sakuban-desk) px-4 py-8 outline-none scrollbar-gutter-both sm:px-6"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-10 rounded-xl border border-border/60 bg-card px-6 py-8 shadow-xs sm:px-10 sm:py-10">
        {workspace.chapters.map((chapter) => (
          <section
            key={chapter.key}
            ref={(node) => {
              if (node) {
                chapterRefs.current.set(chapter.key, node);
              } else {
                chapterRefs.current.delete(chapter.key);
              }
            }}
            className="flex scroll-mt-6 flex-col gap-5"
          >
            <div className="flex items-center gap-3 border-b border-border/70 pb-2">
              <span dir="ltr" className="font-mono text-xs font-medium text-muted-foreground">
                {chapter.path}
              </span>
            </div>

            {chapter.preamble.trim().length > 0 ? (
              <div className="pl-4 italic text-muted-foreground">
                <SakubanMarkdown
                  text={chapter.preamble}
                  workspace={workspace}
                  chapterKey={chapter.key}
                  onSelectSection={onSelectSection}
                />
              </div>
            ) : null}

            <div className="flex flex-col gap-4">
              {chapter.sections.map((section) => {
                const isSelected = section.ref === revealRef;
                const isEditing = section.ref === editingRef;

                return (
                  <article
                    key={section.ref}
                    ref={(node) => {
                      if (node) {
                        sectionRefs.current.set(section.ref, node);
                      } else {
                        sectionRefs.current.delete(section.ref);
                      }
                    }}
                    tabIndex={isEditing ? undefined : 0}
                    onClick={
                      isEditing
                        ? undefined
                        : (event) => {
                            if (!isOwnClick(event)) return;
                            if (window.getSelection()?.toString()) return;
                            onSelectSection(section.ref);
                          }
                    }
                    onDoubleClick={
                      isEditing
                        ? undefined
                        : (event) => {
                            if (!canWrite || !isOwnClick(event)) return;
                            onStartEdit(section.ref);
                          }
                    }
                    onKeyDown={
                      isEditing
                        ? undefined
                        : (event) => {
                            if (
                              !canWrite ||
                              event.key !== "Enter" ||
                              event.target !== event.currentTarget ||
                              isControlActivation(event)
                            ) {
                              return;
                            }
                            event.preventDefault();
                            onStartEdit(section.ref);
                          }
                    }
                    className={cn(
                      "scroll-my-6 rounded-md px-3 py-2 transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isSelected && "bg-muted/25",
                    )}
                  >
                    {isEditing ? (
                      <SakubanSectionEditor
                        key={`${editorKeyPrefix ?? ""}:${section.ref}`}
                        section={section}
                        workspace={workspace}
                        saving={saving}
                        onSave={(title, body) => onSaveSection(section.ref, title, body)}
                        onCancel={onCancelEdit}
                        {...(onEditorDirtyChange ? { onDirtyChange: onEditorDirtyChange } : {})}
                      />
                    ) : (
                      <>
                        <h2 className={cn("mb-1.5", headingClass(section.level))}>
                          <SakubanInlineMarkdown
                            text={section.title}
                            workspace={workspace}
                            chapterKey={section.chapterKey}
                            onSelectSection={onSelectSection}
                          />
                        </h2>
                        {section.body.trim().length > 0 ? (
                          <SakubanMarkdown
                            text={section.body}
                            workspace={workspace}
                            chapterKey={section.chapterKey}
                            onSelectSection={onSelectSection}
                          />
                        ) : null}
                      </>
                    )}
                  </article>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
