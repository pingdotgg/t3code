import { projectEntryPath } from "@t3tools/client-runtime/project-entry-path";
import type { SakubanSectionThreads } from "@t3tools/client-runtime/sakuban";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  getAncestors,
  getChildren,
  getSection,
  type Section,
  type SpecWorkspace,
} from "@t3tools/shared/sakuban";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import FileBrowserPanel from "~/components/files/FileBrowserPanel";
import { FileExplorerPane } from "~/components/files/FileExplorerPane";
import { joinHostPath } from "~/components/files/filePath";
import { cn } from "~/lib/utils";
import { SectionStatusDot } from "./SakubanSectionMeta";

const DEPTH_PADDING_CLASSES = ["ps-1.5", "ps-4", "ps-7", "ps-10", "ps-12", "ps-14"] as const;

function depthPaddingClass(depth: number): string {
  const clamped = Math.max(0, Math.min(depth, DEPTH_PADDING_CLASSES.length - 1));
  return DEPTH_PADDING_CLASSES[clamped] ?? "ps-1.5";
}

interface OutlineRow {
  readonly section: Section;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly isExpanded: boolean;
}

function buildOutlineRows(
  workspace: SpecWorkspace,
  chapterKey: string,
  collapsedRefs: ReadonlySet<string>,
): readonly OutlineRow[] {
  const rows: OutlineRow[] = [];
  const visit = (section: Section, depth: number) => {
    const children = getChildren(workspace, section);
    const hasChildren = children.length > 0;
    const isExpanded = hasChildren && !collapsedRefs.has(section.ref);
    rows.push({ section, depth, hasChildren, isExpanded });
    if (isExpanded) {
      for (const child of children) {
        visit(child, depth + 1);
      }
    }
  };
  const roots = workspace.sections.filter(
    (section) => section.chapterKey === chapterKey && section.parentId === null,
  );
  for (const root of roots) {
    visit(root, 0);
  }
  return rows;
}

export interface SakubanSpecBrowserProps {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly specDir: string;
  readonly workspace: SpecWorkspace;
  readonly selectedRef: string | null;
  readonly selectedChapterKey?: string | null | undefined;
  readonly threadsBySection: ReadonlyMap<string, SakubanSectionThreads>;
  readonly showRunCounts?: boolean;
  readonly specMutationId: string;
  readonly syncRevealId: number;
  readonly onSelectSection: (ref: string) => void;
  readonly onSelectChapter?: ((chapterKey: string) => void) | undefined;
  readonly onRefresh: () => void;
}

export function SakubanSpecBrowser({
  environmentId,
  workspaceRoot,
  specDir,
  workspace,
  selectedRef,
  selectedChapterKey,
  threadsBySection,
  showRunCounts = true,
  specMutationId,
  syncRevealId,
  onSelectSection,
  onSelectChapter,
  onRefresh,
}: SakubanSpecBrowserProps) {
  const gt = useGT();
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [collapsedRefs, setCollapsedRefs] = useState<ReadonlySet<string>>(() => new Set());
  const activeOutlineButtonRef = useRef<HTMLButtonElement | null>(null);

  const specRoot = joinHostPath(workspaceRoot, specDir);
  const activeSection = selectedRef ? getSection(workspace, selectedRef) : null;
  const activeChapter =
    (selectedChapterKey
      ? workspace.chapters.find((chapter) => chapter.key === selectedChapterKey)
      : null) ??
    (activeSection
      ? workspace.chapters.find((chapter) => chapter.key === activeSection.chapterKey)
      : null) ??
    workspace.chapters[0] ??
    null;

  const allowedPaths = new Set<string>();
  for (const chapter of workspace.chapters) {
    allowedPaths.add(chapter.path);
    const segments = chapter.path.split("/");
    for (let i = 1; i < segments.length; i++) {
      allowedPaths.add(segments.slice(0, i).join("/"));
    }
  }

  const [prevSelectedRef, setPrevSelectedRef] = useState(selectedRef);
  if (selectedRef !== prevSelectedRef) {
    setPrevSelectedRef(selectedRef);
    if (selectedRef) {
      const section = getSection(workspace, selectedRef);
      const ancestors = section ? getAncestors(workspace, section) : [];
      if (ancestors.some((ancestor) => collapsedRefs.has(ancestor.ref))) {
        const next = new Set(collapsedRefs);
        for (const ancestor of ancestors) {
          next.delete(ancestor.ref);
        }
        setCollapsedRefs(next);
      }
    }
  }

  const outlineRows = activeChapter
    ? buildOutlineRows(workspace, activeChapter.key, collapsedRefs)
    : [];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the active outline row into view when section selection changes externally
  useEffect(() => {
    if (!outlineOpen || !selectedRef) return;
    activeOutlineButtonRef.current?.scrollIntoView({ block: "nearest" });
  }, [outlineOpen, selectedRef]);

  const toggleCollapsed = (ref: string) => {
    setCollapsedRefs((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  };

  return (
    <FileExplorerPane
      resizable
      side="left"
      storageKey="t3code.sakubanSpecBrowserWidth"
      defaultWidth={248}
      minWidth={188}
      resizeLabel={gt`Resize spec browser`}
    >
      <div
        data-sakuban="spec-browser"
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <div className="flex min-h-32 flex-1 flex-col overflow-hidden">
          <FileBrowserPanel
            key={`${environmentId}:${specRoot}`}
            environmentId={environmentId}
            cwd={specRoot}
            projectName={specDir}
            selectedPath={activeChapter?.path ?? null}
            selectedPathRevealId={syncRevealId}
            mentionPathPrefix={specDir}
            allowOpenInNewTab={false}
            allowAddToChat={false}
            captureFindShortcut={false}
            focusOnExternalReveal={false}
            filterEntry={(entry) => allowedPaths.has(entry.path)}
            workspaceMutationId={specMutationId}
            onRefreshSelectedFile={onRefresh}
            onOpenFile={(relativePath) => {
              const normalized = projectEntryPath(relativePath).replaceAll("\\", "/");
              const chapter = workspace.chapters.find((item) => item.path === normalized);
              if (!chapter) return;
              const first = chapter.sections[0];
              if (first) {
                onSelectSection(
                  activeSection?.chapterKey === chapter.key ? activeSection.ref : first.ref,
                );
                return;
              }
              onSelectChapter?.(chapter.key);
            }}
          />
        </div>

        <div
          className={cn(
            "border-t border-border/60",
            outlineOpen ? "flex min-h-40 flex-2 flex-col overflow-hidden" : "shrink-0",
          )}
        >
          <div className="flex h-8 shrink-0 items-center justify-between gap-2 bg-background px-2 text-2xs">
            <button
              type="button"
              onClick={() => setOutlineOpen((prev) => !prev)}
              aria-expanded={outlineOpen}
              className="flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-semibold uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {outlineOpen ? (
                <ChevronDownIcon className="size-3.5 shrink-0" />
              ) : (
                <ChevronRightIcon className="size-3.5 shrink-0" />
              )}
              <span>
                <T>Outline</T>
              </span>
            </button>
            {activeChapter ? (
              <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                {activeChapter.path}
              </span>
            ) : null}
          </div>

          {outlineOpen ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
              {outlineRows.length === 0 ? (
                <p className="px-2 py-2 text-2xs text-muted-foreground">
                  <T>No sections in this file yet.</T>
                </p>
              ) : (
                <nav aria-label={gt`Section outline`}>
                  <ul className="flex flex-col gap-0.5">
                    {outlineRows.map(({ section, depth, hasChildren, isExpanded }) => {
                      const isSelected = section.ref === selectedRef;
                      const threads = threadsBySection.get(section.ref);
                      const activeThreads = threads?.active ?? [];
                      const activeCount = activeThreads.length;
                      const needsAttention = activeThreads.some((thread) =>
                        threads?.needsAttention.includes(thread),
                      );

                      return (
                        <li
                          key={section.ref}
                          className={cn("flex items-center gap-0.5", depthPaddingClass(depth))}
                        >
                          {hasChildren ? (
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? gt`Collapse section` : gt`Expand section`}
                              onClick={() => toggleCollapsed(section.ref)}
                              className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              {isExpanded ? (
                                <ChevronDownIcon className="size-3" />
                              ) : (
                                <ChevronRightIcon className="size-3" />
                              )}
                            </button>
                          ) : (
                            <span aria-hidden className="size-4 shrink-0" />
                          )}
                          <button
                            ref={isSelected ? activeOutlineButtonRef : undefined}
                            type="button"
                            aria-current={isSelected ? "location" : undefined}
                            onClick={() => onSelectSection(section.ref)}
                            className={cn(
                              "flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 pe-1.5 ps-1 text-start text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              isSelected
                                ? "bg-accent font-medium text-accent-foreground"
                                : "text-foreground/85 hover:bg-accent/50 hover:text-foreground",
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate">{section.title}</span>
                            {showRunCounts !== false && activeCount > 0 ? (
                              <span
                                className={cn(
                                  "shrink-0 text-2xs tabular-nums",
                                  needsAttention
                                    ? "text-warning-foreground"
                                    : "text-info-foreground",
                                )}
                              >
                                {activeCount}
                              </span>
                            ) : null}
                            <SectionStatusDot status={section.status} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </nav>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </FileExplorerPane>
  );
}
