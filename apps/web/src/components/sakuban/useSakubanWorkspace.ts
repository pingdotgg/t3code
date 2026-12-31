import {
  EMPTY_UNDO_STACK,
  canApplyRedoEntry,
  canApplyUndoEntry,
  commitSpecRedo,
  commitSpecUndo,
  peekSpecRedo,
  peekSpecUndo,
  pushSpecUndo,
  type SpecUndoStack,
} from "@t3tools/client-runtime/sakuban";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import {
  REFUSAL_TEXT,
  buildWorkspace,
  comparePaths,
  deleteSection,
  getSection,
  insertSection,
  moveSection,
  newChapterContent,
  relocateSection,
  replaceSectionSource,
  setSectionStatus,
  shiftSectionLevel,
  type Placement,
  type SectionStatus,
  type SpecFileData,
  type SpecWorkspace,
} from "@t3tools/shared/sakuban";
import { getMessages, useGT } from "gt-react";
import { useState } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useEnvironmentQuery } from "~/state/query";
import { sakubanEnvironment } from "~/state/sakuban";
import { useAtomCommand } from "~/state/use-atom-command";

export interface UseSakubanWorkspaceInput {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
}

export interface SakubanWorkspaceController {
  readonly workspace: SpecWorkspace | null;
  readonly files: ReadonlyArray<SpecFileData>;
  readonly specDir: string | null;
  readonly hasGit: boolean;
  readonly dirtySpecFiles: ReadonlyArray<string>;
  readonly isPending: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly refresh: () => void;
  readonly saveSection: (
    ref: string,
    title: string,
    body: string,
    expectedBaseHash?: string | null,
  ) => Promise<string | null>;
  readonly setStatus: (ref: string, status: SectionStatus | null) => Promise<boolean>;
  readonly addSiblingSection: (ref: string, position: "above" | "below") => Promise<string | null>;
  readonly addChildSection: (ref: string) => Promise<string | null>;
  readonly addFirstSection: (chapterKey: string) => Promise<string | null>;
  readonly deleteSectionByRef: (
    ref: string,
  ) => Promise<{ readonly deleted: boolean; readonly nextRef: string | null }>;
  readonly moveSectionSibling: (ref: string, dir: "up" | "down") => Promise<boolean>;
  readonly relocateCard: (
    fromRef: string,
    targetRef: string,
    placement: Placement,
  ) => Promise<string | null>;
  readonly shiftLevel: (ref: string, delta: -1 | 1) => Promise<boolean>;
  readonly createFirstChapter: (title: string, body: string) => Promise<string | null>;
  readonly saveRawChapter: (path: string, content: string) => Promise<boolean>;
  readonly renameChapter: (fromPath: string, toPath: string) => Promise<boolean>;
  readonly deleteChapter: (path: string) => Promise<boolean>;
  readonly checkpoint: (message: string) => Promise<boolean>;
  readonly undo: () => Promise<string | null>;
  readonly redo: () => Promise<string | null>;
}

function slugifyChapterTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "spec";
}

function mergeOverlayFiles(
  baseFiles: ReadonlyArray<SpecFileData>,
  overlay: ReadonlyMap<string, SpecFileData | null>,
): SpecFileData[] {
  if (overlay.size === 0) return [...baseFiles];
  const byPath = new Map<string, SpecFileData>();
  for (const file of baseFiles) {
    byPath.set(file.path, file);
  }
  for (const [path, file] of overlay) {
    if (file === null) {
      byPath.delete(path);
    } else {
      byPath.set(path, file);
    }
  }
  return Array.from(byPath.values());
}

function findSectionRefAtLine(path: string, content: string, headingLine: number): string | null {
  const nextWorkspace = buildWorkspace([{ path, content, hash: "", mtimeMs: 0 }]);
  return nextWorkspace.sections.find((s) => s.headingLine === headingLine)?.ref ?? null;
}

export function useSakubanWorkspace(input: UseSakubanWorkspaceInput): SakubanWorkspaceController {
  const gt = useGT();
  const { environmentId, projectId } = input;
  const queryAtom =
    environmentId !== null && projectId !== null
      ? sakubanEnvironment.workspaceQuery({ environmentId, input: { projectId } })
      : null;

  const query = useEnvironmentQuery(queryAtom);
  const writeChapterCmd = useAtomCommand(sakubanEnvironment.writeChapter);
  const deleteChapterCmd = useAtomCommand(sakubanEnvironment.deleteChapter);
  const renameChapterCmd = useAtomCommand(sakubanEnvironment.renameChapter);
  const checkpointCmd = useAtomCommand(sakubanEnvironment.checkpoint);

  const scopeKey =
    environmentId !== null && projectId !== null ? `${environmentId}:${projectId}` : "";
  const [overlayState, setOverlayState] = useState<{
    readonly scopeKey: string;
    readonly writtenAt: number;
    readonly files: ReadonlyMap<string, SpecFileData | null>;
  }>({
    scopeKey,
    writtenAt: 0,
    files: new Map(),
  });
  const [undoState, setUndoState] = useState<{
    readonly scopeKey: string;
    readonly stack: SpecUndoStack;
  }>({
    scopeKey,
    stack: EMPTY_UNDO_STACK,
  });
  const [saving, setSaving] = useState(false);

  const activeOverlay =
    overlayState.scopeKey === scopeKey && query.dataUpdatedAt <= overlayState.writtenAt
      ? overlayState.files
      : new Map<string, SpecFileData | null>();
  const undoStack = undoState.scopeKey === scopeKey ? undoState.stack : EMPTY_UNDO_STACK;

  const baseFiles: ReadonlyArray<SpecFileData> = query.data?.files ?? [];
  const files = mergeOverlayFiles(baseFiles, activeOverlay);
  const workspace = query.data !== null ? buildWorkspace(files) : null;

  const showFailure = async (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: atomCommandFailureMessage(result, await getMessages()),
      }),
    );
  };

  const updateOverlayFile = (path: string, file: SpecFileData | null) => {
    const writtenAt = Date.now();
    setOverlayState((prev) => {
      const nextMap =
        prev.scopeKey === scopeKey && query.dataUpdatedAt <= prev.writtenAt
          ? new Map(prev.files)
          : new Map<string, SpecFileData | null>();
      nextMap.set(path, file);
      return {
        scopeKey,
        writtenAt,
        files: nextMap,
      };
    });
    query.refresh();
  };

  const commitWrite = async (options: {
    readonly path: string;
    readonly content: string;
    readonly baseHash: string | null;
    readonly beforeContent: string;
    readonly selectedRefBefore: string | null;
    readonly selectedRefAfter: string | null;
    readonly label: string;
    readonly recordUndo?: boolean;
  }): Promise<SpecFileData | null> => {
    if (environmentId === null || projectId === null) return null;
    setSaving(true);
    const result = await writeChapterCmd({
      environmentId,
      input: {
        projectId,
        path: TrimmedNonEmptyString.make(options.path),
        content: options.content,
        baseHash: options.baseHash !== null ? TrimmedNonEmptyString.make(options.baseHash) : null,
      },
    });
    setSaving(false);

    if (result._tag === "Failure") {
      void showFailure(gt`Could not save the spec`, result);
      return null;
    }

    const reply = result.value;
    if (reply.status === "conflict") {
      toastManager.add({
        title: gt`Spec file changed externally`,
        description: gt`${{ path: options.path }} was updated on disk. Reloaded latest version without overwriting.`,
        type: "warning",
      });
      query.refresh();
      return null;
    }

    const written: SpecFileData = reply.file;
    updateOverlayFile(written.path, written);

    if (options.recordUndo !== false && options.baseHash !== null) {
      setUndoState((prev) => {
        const baseStack = prev.scopeKey === scopeKey ? prev.stack : EMPTY_UNDO_STACK;
        return {
          scopeKey,
          stack: pushSpecUndo(baseStack, {
            path: written.path,
            beforeContent: options.beforeContent,
            afterContent: written.content,
            beforeHash: options.baseHash!,
            afterHash: written.hash,
            selectedRefBefore: options.selectedRefBefore,
            selectedRefAfter: options.selectedRefAfter,
            label: options.label,
          }),
        };
      });
    }

    return written;
  };

  const findChapterAndSection = (ref: string) => {
    if (!workspace) return null;
    const section = getSection(workspace, ref);
    if (!section) return null;
    const chapter = workspace.chapters.find((c) => c.key === section.chapterKey);
    if (!chapter) return null;
    return { chapter, section };
  };

  const saveSection = async (
    ref: string,
    title: string,
    body: string,
    expectedBaseHash?: string | null,
  ): Promise<string | null> => {
    const found = findChapterAndSection(ref);
    if (!found) return null;
    const { chapter, section } = found;
    const trimmedTitle = title.trim() || section.title;
    const heading = `${"#".repeat(section.level)} ${trimmedTitle}`;
    const trimmedBody = body.replace(/\s+$/, "");
    const nextSource = trimmedBody.length > 0 ? `${heading}\n\n${trimmedBody}` : heading;
    const nextContent = replaceSectionSource(chapter, section, nextSource);
    const nextRef =
      findSectionRefAtLine(chapter.path, nextContent, section.headingLine) ?? section.ref;
    const written = await commitWrite({
      path: chapter.path,
      content: nextContent,
      baseHash: expectedBaseHash ?? chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: section.ref,
      selectedRefAfter: nextRef,
      label: gt`Edit ${{ title: trimmedTitle }}`,
    });
    return written
      ? (findSectionRefAtLine(written.path, written.content, section.headingLine) ?? section.ref)
      : null;
  };

  const setStatus = async (ref: string, status: SectionStatus | null): Promise<boolean> => {
    const found = findChapterAndSection(ref);
    if (!found) return false;
    const { chapter, section } = found;
    const nextContent = setSectionStatus(chapter, section, status);
    const written = await commitWrite({
      path: chapter.path,
      content: nextContent,
      baseHash: chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: section.ref,
      selectedRefAfter: section.ref,
      label: gt`Set status ${{ status: status ?? "none" }}`,
    });
    return written !== null;
  };

  const addSiblingSection = async (
    ref: string,
    position: "above" | "below",
  ): Promise<string | null> => {
    const found = findChapterAndSection(ref);
    if (!found) return null;
    const { chapter, section } = found;
    const inserted = insertSection(
      chapter,
      position === "above" ? { after: null, before: section } : { after: section },
    );
    const newRef = findSectionRefAtLine(chapter.path, inserted.content, inserted.headingLine);
    const written = await commitWrite({
      path: chapter.path,
      content: inserted.content,
      baseHash: chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: section.ref,
      selectedRefAfter: newRef,
      label: position === "above" ? gt`Add section above` : gt`Add section below`,
    });
    return written ? newRef : null;
  };

  const addChildSection = async (ref: string): Promise<string | null> => {
    const found = findChapterAndSection(ref);
    if (!found) return null;
    const { chapter, section } = found;
    if (section.level >= 6) {
      toastManager.add({
        title: gt`Maximum heading depth reached`,
        description: gt`Markdown headings cannot go deeper than level 6.`,
        type: "warning",
      });
      return null;
    }
    const inserted = insertSection(chapter, {
      after: section,
      asChild: true,
    });
    const newRef = findSectionRefAtLine(chapter.path, inserted.content, inserted.headingLine);
    const written = await commitWrite({
      path: chapter.path,
      content: inserted.content,
      baseHash: chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: section.ref,
      selectedRefAfter: newRef,
      label: gt`Add subsection`,
    });
    return written ? newRef : null;
  };

  const addFirstSection = async (chapterKey: string): Promise<string | null> => {
    if (!workspace) return null;
    const chapter = workspace.chapters.find((c) => c.key === chapterKey);
    if (!chapter) return null;
    const inserted = insertSection(chapter, {
      after: null,
    });
    const newRef = findSectionRefAtLine(chapter.path, inserted.content, inserted.headingLine);
    const written = await commitWrite({
      path: chapter.path,
      content: inserted.content,
      baseHash: chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: null,
      selectedRefAfter: newRef,
      label: gt`Add first section`,
    });
    return written ? newRef : null;
  };

  const deleteSectionByRef = async (
    ref: string,
  ): Promise<{ readonly deleted: boolean; readonly nextRef: string | null }> => {
    const found = findChapterAndSection(ref);
    if (!found) return { deleted: false, nextRef: null };
    const { chapter, section } = found;
    const nextContent = deleteSection(chapter, section);
    const siblings = chapter.sections.filter((s) => s.parentId === section.parentId);
    const siblingIdx = siblings.findIndex((s) => s.ref === section.ref);
    const parentRef =
      section.parentId !== null
        ? (chapter.sections.find((s) => s.id === section.parentId)?.ref ?? null)
        : null;
    const nextRef =
      (siblingIdx >= 0 ? siblings[siblingIdx + 1]?.ref : undefined) ??
      (siblingIdx > 0 ? siblings[siblingIdx - 1]?.ref : undefined) ??
      parentRef ??
      buildWorkspace([{ path: chapter.path, content: nextContent, hash: "", mtimeMs: 0 }])
        .sections[0]?.ref ??
      workspace?.chapters.find((c) => c.key !== chapter.key && c.sections.length > 0)?.sections[0]
        ?.ref ??
      null;
    const written = await commitWrite({
      path: chapter.path,
      content: nextContent,
      baseHash: chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: section.ref,
      selectedRefAfter: nextRef,
      label: gt`Delete ${{ title: section.title }}`,
    });
    return written !== null ? { deleted: true, nextRef } : { deleted: false, nextRef: null };
  };

  const moveSectionSibling = async (ref: string, dir: "up" | "down"): Promise<boolean> => {
    const found = findChapterAndSection(ref);
    if (!found) return false;
    const { chapter, section } = found;
    const nextContent = moveSection(chapter, section, dir);
    if (nextContent === null || nextContent === chapter.content) return false;
    const written = await commitWrite({
      path: chapter.path,
      content: nextContent,
      baseHash: chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: section.ref,
      selectedRefAfter: section.ref,
      label:
        dir === "up"
          ? gt`Move ${{ title: section.title }} up`
          : gt`Move ${{ title: section.title }} down`,
    });
    return written !== null;
  };

  const relocateCard = async (
    fromRef: string,
    targetRef: string,
    placement: Placement,
  ): Promise<string | null> => {
    if (!workspace) return null;
    const from = findChapterAndSection(fromRef);
    const target = findChapterAndSection(targetRef);
    if (!from || !target) return null;
    if (from.chapter.path !== target.chapter.path) {
      toastManager.add({
        title: gt`Cannot move section`,
        description: gt`Sections can only be moved within the same chapter.`,
        type: "warning",
      });
      return null;
    }
    const relocation = relocateSection(from.chapter, from.section, target.section, placement);
    if ("refused" in relocation) {
      toastManager.add({
        title: gt`Cannot move section`,
        description: REFUSAL_TEXT[relocation.refused],
        type: "warning",
      });
      return null;
    }

    const nextRef =
      findSectionRefAtLine(target.chapter.path, relocation.content, relocation.headingLine) ??
      `${target.chapter.key}#${from.section.id}`;
    const written = await commitWrite({
      path: target.chapter.path,
      content: relocation.content,
      baseHash: target.chapter.hash,
      beforeContent: target.chapter.content,
      selectedRefBefore: from.section.ref,
      selectedRefAfter: nextRef,
      label: gt`Relocate ${{ title: from.section.title }}`,
    });
    return written ? nextRef : null;
  };

  const shiftLevel = async (ref: string, delta: -1 | 1): Promise<boolean> => {
    const found = findChapterAndSection(ref);
    if (!found) return false;
    const { chapter, section } = found;
    const nextLevel = section.level + delta;
    if (nextLevel < 1 || nextLevel > 6) return false;
    const nextContent = shiftSectionLevel(chapter, section, delta);
    if (nextContent === null || nextContent === chapter.content) return false;
    const written = await commitWrite({
      path: chapter.path,
      content: nextContent,
      baseHash: chapter.hash,
      beforeContent: chapter.content,
      selectedRefBefore: section.ref,
      selectedRefAfter: section.ref,
      label: delta > 0 ? gt`Indent section` : gt`Outdent section`,
    });
    return written !== null;
  };

  const createFirstChapter = async (title: string, body: string): Promise<string | null> => {
    const trimmedTitle = title.trim() || "Overview";
    const path = `01-${slugifyChapterTitle(trimmedTitle)}.md`;
    const baseContent = newChapterContent(trimmedTitle);
    const trimmedBody = body.trim();
    const content = trimmedBody.length > 0 ? `${baseContent}${trimmedBody}\n` : baseContent;
    const written = await commitWrite({
      path,
      content,
      baseHash: null,
      beforeContent: "",
      selectedRefBefore: null,
      selectedRefAfter: null,
      label: gt`Create ${{ path }}`,
      recordUndo: false,
    });
    if (!written) return null;
    const nextWorkspace = buildWorkspace([written]);
    return nextWorkspace.sections[0]?.ref ?? null;
  };

  const saveRawChapter = async (path: string, content: string): Promise<boolean> => {
    const existing = files.find((f) => f.path === path) ?? null;
    const written = await commitWrite({
      path,
      content,
      baseHash: existing?.hash ?? null,
      beforeContent: existing?.content ?? "",
      selectedRefBefore: null,
      selectedRefAfter: null,
      label: gt`Save ${{ path }}`,
    });
    return written !== null;
  };

  const renameChapter = async (fromPath: string, toPath: string): Promise<boolean> => {
    if (environmentId === null || projectId === null) return false;
    setSaving(true);
    const result = await renameChapterCmd({
      environmentId,
      input: {
        projectId,
        fromPath: TrimmedNonEmptyString.make(fromPath),
        toPath: TrimmedNonEmptyString.make(toPath),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") return false;
    query.refresh();
    return true;
  };

  const deleteChapter = async (path: string): Promise<boolean> => {
    if (environmentId === null || projectId === null) return false;
    const existing = files.find((f) => f.path === path);
    if (!existing) return false;
    setSaving(true);
    const result = await deleteChapterCmd({
      environmentId,
      input: {
        projectId,
        path: TrimmedNonEmptyString.make(path),
        baseHash: TrimmedNonEmptyString.make(existing.hash),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") return false;
    if (result.value.status === "conflict") {
      toastManager.add({
        title: gt`Chapter changed externally`,
        description: gt`${{ path }} was modified on disk. Reloaded latest state.`,
        type: "warning",
      });
      query.refresh();
      return false;
    }
    updateOverlayFile(path, null);
    return true;
  };

  const checkpoint = async (message: string): Promise<boolean> => {
    if (environmentId === null || projectId === null) return false;
    const trimmed = message.trim();
    if (!trimmed) return false;
    setSaving(true);
    const result = await checkpointCmd({
      environmentId,
      input: {
        projectId,
        message: TrimmedNonEmptyString.make(trimmed),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      void showFailure(gt`Could not save the checkpoint`, result);
      return false;
    }
    toastManager.add({
      title: gt`Spec checkpoint saved`,
      description: `${result.value.sha.slice(0, 7)} · ${result.value.subject}`,
      type: "success",
    });
    query.refresh();
    return true;
  };

  const undo = async (): Promise<string | null> => {
    const entry = peekSpecUndo(undoStack);
    if (!entry) return null;
    const currentFile = files.find((f) => f.path === entry.path) ?? null;
    if (!canApplyUndoEntry(entry, currentFile?.hash ?? null)) {
      toastManager.add({
        title: gt`Cannot undo`,
        description: gt`${{ path: entry.path }} has changed since "${{ label: entry.label }}".`,
        type: "warning",
      });
      return null;
    }
    const written = await commitWrite({
      path: entry.path,
      content: entry.beforeContent,
      baseHash: entry.afterHash,
      beforeContent: entry.afterContent,
      selectedRefBefore: entry.selectedRefAfter,
      selectedRefAfter: entry.selectedRefBefore,
      label: gt`Undo ${{ label: entry.label }}`,
      recordUndo: false,
    });
    if (!written) return null;
    setUndoState((prev) => ({
      scopeKey,
      stack: commitSpecUndo(prev.scopeKey === scopeKey ? prev.stack : EMPTY_UNDO_STACK),
    }));
    return entry.selectedRefBefore;
  };

  const redo = async (): Promise<string | null> => {
    const entry = peekSpecRedo(undoStack);
    if (!entry) return null;
    const currentFile = files.find((f) => f.path === entry.path) ?? null;
    if (!canApplyRedoEntry(entry, currentFile?.hash ?? null)) {
      toastManager.add({
        title: gt`Cannot redo`,
        description: gt`${{ path: entry.path }} has changed since undoing "${{ label: entry.label }}".`,
        type: "warning",
      });
      return null;
    }
    const written = await commitWrite({
      path: entry.path,
      content: entry.afterContent,
      baseHash: entry.beforeHash,
      beforeContent: entry.beforeContent,
      selectedRefBefore: entry.selectedRefBefore,
      selectedRefAfter: entry.selectedRefAfter,
      label: gt`Redo ${{ label: entry.label }}`,
      recordUndo: false,
    });
    if (!written) return null;
    setUndoState((prev) => ({
      scopeKey,
      stack: commitSpecRedo(prev.scopeKey === scopeKey ? prev.stack : EMPTY_UNDO_STACK),
    }));
    return entry.selectedRefAfter;
  };

  const hasGit = query.data?.hasGit ?? false;
  const dirtySpecFiles = hasGit
    ? Array.from(
        new Set([
          ...(query.data?.git?.dirtySpecFiles ?? []),
          ...Array.from(activeOverlay.entries())
            .filter(([, file]) => file !== null)
            .map(([path]) => path),
        ]),
      ).toSorted(comparePaths)
    : [];

  return {
    workspace,
    files,
    specDir: query.data?.specDir ?? null,
    hasGit,
    dirtySpecFiles,
    isPending: query.isPending,
    saving,
    error: query.error,
    canUndo: undoStack.past.length > 0,
    canRedo: undoStack.future.length > 0,
    refresh: query.refresh,
    saveSection,
    setStatus,
    addSiblingSection,
    addChildSection,
    addFirstSection,
    deleteSectionByRef,
    moveSectionSibling,
    relocateCard,
    shiftLevel,
    createFirstChapter,
    saveRawChapter,
    renameChapter,
    deleteChapter,
    checkpoint,
    undo,
    redo,
  };
}
