import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle, CodeViewProps } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useState, type ReactNode, type Ref } from "react";

import { type DraftId, resolveComposerThreadId, useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { fnv1a32, resolveFileDiffPath, resolveFileDiffPreviousPath } from "~/lib/diffRendering";
import {
  buildDiffReviewComment,
  diffSelectionBottom,
  hasDiffReviewLine,
  isDiffReviewLineCollapsedByDefault,
  relocateDiffReviewComment,
  resolveDiffReviewPosition,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { nextFileCommentId } from "../files/fileCommentAnnotations";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";
import { type UnsentLineComment, useUnsentLineComment } from "./unsentLineComments";

interface DiffCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  range: SelectedLineRange;
  rangeLabel: string;
  text: string;
}

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
  imagePath?: string;
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;
const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];
const EMPTY_ANNOTATIONS: DiffCommentLineAnnotation[] = [];

interface DiffCommentDraftComposerProps {
  readonly entryId: string;
  readonly unsent: UnsentLineComment;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly ownerKey: string;
  readonly rangeLabel: string;
  readonly onCancel: (entryId: string) => void;
  readonly onSubmit: (entryId: string, text: string) => void;
}

function DiffCommentDraftComposer({
  entryId,
  unsent,
  environmentId,
  projectId,
  ownerKey,
  rangeLabel,
  onCancel,
  onSubmit,
}: DiffCommentDraftComposerProps) {
  const gt = useGT();
  return (
    <DiffCommentAnnotation
      unsent={unsent}
      environmentId={environmentId}
      projectId={projectId}
      ownerKey={ownerKey}
      kind="draft"
      rangeLabel={rangeLabel}
      text=""
      onCancel={() => onCancel(entryId)}
      onComment={(submittedText) => onSubmit(entryId, submittedText)}
      onDelete={() => onCancel(entryId)}
      secondaryAction={{
        label: gt({
          context: "verb, quotes selected code into the prompt",
        })`Quote`,
        icon: <QuoteIcon className="size-3" aria-hidden="true" />,
        allowEmpty: true,
        onAction: (submittedText) => onSubmit(entryId, submittedText),
      }}
    />
  );
}

function annotationSide(range: SelectedLineRange): AnnotationSide {
  return (range.endSide ?? range.side) === "deletions" ? "deletions" : "additions";
}

function draftAnnotation(comment: ReviewCommentContext): DiffCommentLineAnnotation | null {
  const range = comment.selection;
  if (!range) return null;
  return {
    side: annotationSide(range),
    lineNumber: range.end,
    metadata: {
      entries: [{ id: comment.id, kind: "draft", range, rangeLabel: comment.rangeLabel, text: "" }],
    },
  };
}

function pushAnnotationEntry(
  annotations: DiffCommentLineAnnotation[],
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): void {
  const side = annotationSide(range);
  const existing = annotations.find(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (existing) {
    existing.metadata.entries.push(entry);
    return;
  }
  annotations.push({
    side,
    lineNumber: range.end,
    metadata: { entries: [entry] },
  });
}

interface AnnotatableCodeViewProps {
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  /** The folder a Git diff is read from; a thread can hold several repositories. */
  repositoryCwd?: string | null | undefined;
  codeViewKey: string;
  files: ReadonlyArray<{
    fileDiff: FileDiffMetadata;
    filePath: string;
    fileKey: string;
    fileVersion: number;
    collapsed: boolean;
  }>;
  pendingFiles: ReadonlyArray<FileDiffMetadata>;
  sectionId: string;
  sectionTitle: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableCodeViewHandle>;
  onScroll?: CodeViewProps<DiffCommentAnnotationGroup, undefined>["onScroll"];
  className?: string;
  renderCodeViewFooter?: () => ReactNode;
  unsafeCSSExtra?: string;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderPrefix: (
    fileDiff: FileDiffMetadata,
    fileKey: string,
    collapsed: boolean,
  ) => ReactNode;
  onFileCollapsedChange: (fileKey: string, collapsed: boolean) => void;
  /** Git sends no patch for an image, so its row can show the file at this path instead. */
  imagePreviewPath?: (fileDiff: FileDiffMetadata) => string | null;
  renderImagePreview?: (path: string) => ReactNode;
}

interface DiffSelectionContext {
  item: CodeViewItem<DiffCommentAnnotationGroup>;
}

export function AnnotatableCodeView({
  environmentId,
  projectId,
  repositoryCwd,
  codeViewKey,
  files,
  pendingFiles,
  sectionId,
  sectionTitle,
  composerDraftTarget,
  options,
  viewerRef,
  onScroll,
  className,
  renderCodeViewFooter,
  unsafeCSSExtra,
  renderHeaderMetadata,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onFileCollapsedChange,
  imagePreviewPath,
  renderImagePreview,
}: AnnotatableCodeViewProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const setReviewComments = useComposerDraftStore((store) => store.setReviewComments);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  // The thread rather than the composer target, which changes when a new thread is sent.
  const threadId = useComposerDraftStore((store) =>
    resolveComposerThreadId(store, composerDraftTarget),
  );
  const { unsent, draft, setDraft, moveDraft } = useUnsentLineComment<{
    fileKey: string;
    filePath: string;
    previousFilePath: string;
    fileVersion: number;
    comment: ReviewCommentContext;
  }>(`${environmentId}:${threadId}:${projectId}:${repositoryCwd}:${sectionId}`);
  const draftLines = draft?.comment.selection
    ? { id: draft.fileKey, range: draft.comment.selection }
    : null;
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(draftLines);
  const [selectionScope, setSelectionScope] = useState(unsent.scope);
  const [draftContextVisibility, setDraftContextVisibility] = useState<{
    readonly codeViewKey: string;
    readonly fileKey: string;
    readonly fileVersion: number;
    readonly side: AnnotationSide;
    readonly lineNumber: number;
    readonly collapsed: boolean;
  } | null>(null);
  if (selectionScope !== unsent.scope) {
    setSelectionScope(unsent.scope);
    setSelectedLines(draftLines);
  }

  const filesByKey = new Map(files.map((file) => [file.fileKey, file]));
  const selectedFileDiff = selectedLines ? filesByKey.get(selectedLines.id)?.fileDiff : undefined;
  if (selectedLines && selectedFileDiff && !draft && options.diffStyle === "unified") {
    // Pierre pins the + to the lower endpoint. Stacked context rows have no left-side gutter.
    const bottom = diffSelectionBottom(selectedFileDiff, selectedLines.range);
    if (
      bottom.side === "deletions" &&
      resolveDiffReviewPosition(selectedFileDiff, bottom.lineNumber, bottom.side)?.kind !==
        "deleted"
    ) {
      setSelectedLines(null);
    }
  }
  if (
    draft !== null &&
    // A comment the user returned to stays hidden until its file is back.
    !unsent.box.isSaved &&
    !filesByKey.has(draft.fileKey) &&
    // Lazy placeholders have provisional change types, so match both paths instead.
    !pendingFiles.some(
      (file) =>
        resolveFileDiffPath(file) === draft.filePath &&
        resolveFileDiffPreviousPath(file) === draft.previousFilePath,
    )
  ) {
    moveDraft(null);
    setSelectedLines(null);
  }
  const draftFile = draft ? filesByKey.get(draft.fileKey) : undefined;
  if (draft && draftFile && draftFile.fileVersion !== draft.fileVersion) {
    // A refresh can move the quoted lines; keep the draft on them, not on their old line numbers.
    const moved = relocateDiffReviewComment(draftFile.fileDiff, draft.comment);
    moveDraft({ ...draft, fileVersion: draftFile.fileVersion, comment: moved ?? draft.comment });
    if (moved?.selection && selectedLines?.id === draft.fileKey) {
      setSelectedLines({ id: draft.fileKey, range: moved.selection });
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queued comments live in the composer draft store; a refreshed diff moves the lines they quote, so their label and excerpt follow
  useEffect(() => {
    if (reviewComments.length === 0) return;
    let hasSectionDiffComment = false;
    for (const comment of reviewComments) {
      if (comment.sectionId === sectionId && (comment.fenceLanguage ?? "diff") === "diff") {
        hasSectionDiffComment = true;
        break;
      }
    }
    if (!hasSectionDiffComment) return;
    const filesByPath = new Map<string, (typeof files)[number]>();
    for (const candidate of files) {
      if (!filesByPath.has(candidate.filePath)) filesByPath.set(candidate.filePath, candidate);
    }
    let moved = false;
    const next = reviewComments.map((comment) => {
      if (comment.sectionId !== sectionId || (comment.fenceLanguage ?? "diff") !== "diff") {
        return comment;
      }
      const file = filesByPath.get(comment.filePath);
      if (!file) return comment;
      const relocated = relocateDiffReviewComment(file.fileDiff, comment);
      if (!relocated || relocated.diff === comment.diff) return comment;
      moved = true;
      return { ...comment, ...relocated };
    });
    if (moved) setReviewComments(composerDraftTarget, next);
  }, [composerDraftTarget, files, reviewComments, sectionId, setReviewComments]);

  const draftEntry = draft ? draftAnnotation(draft.comment) : null;
  const isDraftVisible = () => {
    if (draft === null || draftEntry === null || draftFile === undefined || draftFile.collapsed) {
      return false;
    }
    if (!hasDiffReviewLine(draftFile.fileDiff, draftEntry.lineNumber, draftEntry.side)) {
      return false;
    }
    if (
      options.expandUnchanged === true ||
      hasDiffReviewLine(draftFile.fileDiff, draftEntry.lineNumber, draftEntry.side, false)
    ) {
      return true;
    }
    if (
      draftContextVisibility !== null &&
      draftContextVisibility.codeViewKey === codeViewKey &&
      draftContextVisibility.fileKey === draft.fileKey &&
      draftContextVisibility.fileVersion === draftFile.fileVersion &&
      draftContextVisibility.side === draftEntry.side &&
      draftContextVisibility.lineNumber === draftEntry.lineNumber
    ) {
      return !draftContextVisibility.collapsed;
    }
    return !isDiffReviewLineCollapsedByDefault(
      draftFile.fileDiff,
      draftEntry.lineNumber,
      draftEntry.side,
      options.collapsedContextThreshold,
    );
  };
  // A comment the user returned to can be out of sight, and must not keep other lines from one.
  const canBeginComment = () => draftEntry === null || (unsent.box.isSaved && !isDraftVisible());
  const commentingEnabled = canBeginComment();
  const commentsByFilePath =
    reviewComments.length === 0 ? null : new Map<string, Array<(typeof reviewComments)[number]>>();
  if (commentsByFilePath !== null) {
    for (const comment of reviewComments) {
      if (
        comment.sectionId !== sectionId ||
        (comment.fenceLanguage ?? "diff") !== "diff" ||
        comment.text.trim().length === 0
      ) {
        continue;
      }
      const existing = commentsByFilePath.get(comment.filePath);
      if (existing) existing.push(comment);
      else commentsByFilePath.set(comment.filePath, [comment]);
    }
  }
  const items: CodeViewDiffItem<DiffCommentAnnotationGroup>[] = files.map(
    ({ fileDiff, filePath, fileKey, fileVersion, collapsed }) => {
      const fileComments = commentsByFilePath?.get(filePath);
      const hasDraftForFile = draftEntry !== null && draft?.fileKey === fileKey;
      const imagePath = imagePreviewPath?.(fileDiff) ?? null;
      let annotations: DiffCommentLineAnnotation[];
      if (fileComments === undefined && !hasDraftForFile && imagePath === null) {
        annotations = EMPTY_ANNOTATIONS;
      } else {
        annotations = [];
        if (fileComments !== undefined) {
          for (const comment of fileComments) {
            const range = restoreDiffReviewCommentRange(fileDiff, comment);
            if (!range) continue;
            pushAnnotationEntry(annotations, range, {
              id: comment.id,
              kind: "comment",
              range,
              rangeLabel: comment.rangeLabel,
              text: comment.text,
            });
          }
        }
        if (hasDraftForFile && draftEntry !== null) {
          annotations.push(draftEntry);
        }
        if (imagePath !== null) {
          annotations.push({
            side: "additions" as const,
            lineNumber: 0,
            metadata: { entries: [], imagePath },
          });
        }
      }
      let versionInput = `${fileVersion}:${collapsed ? "1" : "0"}:${imagePath ?? ""}:`;
      if (annotations.length > 0) {
        let firstEntry = true;
        for (const annotation of annotations) {
          for (const entry of annotation.metadata.entries) {
            versionInput += `${firstEntry ? "" : ":"}${entry.id}:${entry.rangeLabel}:${entry.text}`;
            firstEntry = false;
          }
        }
      }
      return {
        id: fileKey,
        type: "diff",
        fileDiff,
        annotations,
        collapsed,
        version: fnv1a32(versionInput),
      };
    },
  );

  const removeEntry = (entryId: string) => {
    setSelectedLines(null);
    if (draft?.comment.id === entryId) {
      setDraft(null);
    } else {
      removeReviewComment(composerDraftTarget, entryId);
    }
  };
  const removeEntryStable = useStableCallback(removeEntry);

  const submitEntry = (entryId: string, text: string) => {
    if (draft?.comment.id !== entryId) return;
    addReviewComment(composerDraftTarget, { ...draft.comment, text: text.trim() });
    setSelectedLines(null);
    setDraft(null);
  };
  const submitEntryStable = useStableCallback(submitEntry);

  const beginComment = (range: SelectedLineRange | null, context: DiffSelectionContext) => {
    if (!range || !canBeginComment()) return;
    const item = context.item;
    const file = filesByKey.get(item.id);
    if (item.type !== "diff" || !file) return;
    const id = nextFileCommentId();
    const filePath = resolveFileDiffPath(item.fileDiff);
    const comment = buildDiffReviewComment({
      id,
      sectionId,
      sectionTitle,
      filePath,
      fileDiff: item.fileDiff,
      range,
      text: "",
    });
    if (!comment) return;
    setDraft({
      fileKey: item.id,
      filePath,
      previousFilePath: resolveFileDiffPreviousPath(item.fileDiff),
      fileVersion: file.fileVersion,
      comment,
    });
  };

  const callerOnPostRender = options.onPostRender as ((...args: unknown[]) => unknown) | undefined;
  const handlePostRender = useStableCallback(
    (
      container: HTMLElement,
      instance: object,
      phase: string,
      context?: { item?: { id?: string; fileDiff?: FileDiffMetadata } },
    ) => {
      if (
        phase !== "unmount" &&
        !options.expandUnchanged &&
        unsent.box.isSaved &&
        draft !== null &&
        draftEntry !== null &&
        draftFile !== undefined &&
        context?.item?.id === draft.fileKey &&
        "isLineInCollapsedContext" in instance &&
        typeof instance.isLineInCollapsedContext === "function"
      ) {
        const renderedDiff =
          ("fileDiff" in instance
            ? (instance.fileDiff as FileDiffMetadata | undefined)
            : undefined) ??
          context.item.fileDiff ??
          draftFile.fileDiff;
        if (!renderedDiff.isPartial) {
          const collapsed = Boolean(
            (
              instance.isLineInCollapsedContext as (
                lineNumber: number,
                side?: AnnotationSide,
              ) => boolean
            )(draftEntry.lineNumber, draftEntry.side),
          );
          const defaultCollapsed = isDiffReviewLineCollapsedByDefault(
            renderedDiff,
            draftEntry.lineNumber,
            draftEntry.side,
            options.collapsedContextThreshold,
          );
          setDraftContextVisibility((current) => {
            const matchesCurrent =
              current !== null &&
              current.codeViewKey === codeViewKey &&
              current.fileKey === draft.fileKey &&
              current.fileVersion === draftFile.fileVersion &&
              current.side === draftEntry.side &&
              current.lineNumber === draftEntry.lineNumber;
            if (matchesCurrent) {
              return current.collapsed === collapsed ? current : { ...current, collapsed };
            }
            if (collapsed === defaultCollapsed) return current;
            return {
              codeViewKey,
              fileKey: draft.fileKey,
              fileVersion: draftFile.fileVersion,
              side: draftEntry.side,
              lineNumber: draftEntry.lineNumber,
              collapsed,
            };
          });
        }
      }
      return callerOnPostRender?.(container, instance, phase, context);
    },
  ) as NonNullable<StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>["onPostRender"]>;

  return (
    <StyledDiffCodeView<DiffCommentAnnotationGroup>
      key={codeViewKey}
      {...(viewerRef ? { viewerRef } : {})}
      {...(onScroll ? { onScroll } : {})}
      {...(className ? { className } : {})}
      {...(unsafeCSSExtra ? { unsafeCSSExtra } : {})}
      {...(renderHeaderMetadata
        ? {
            renderHeaderMetadata: (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
              item.type === "diff" ? renderHeaderMetadata(item.fileDiff) : null,
          }
        : {})}
      {...(renderCodeViewFooter ? { renderCodeViewFooter } : {})}
      items={items}
      selectedLines={selectedLines}
      onSelectedLinesChange={setSelectedLines}
      options={{
        ...options,
        enableGutterUtility: commentingEnabled,
        enableLineSelection: commentingEnabled,
        onGutterUtilityClick: beginComment,
        onPostRender: handlePostRender,
        onItemCollapsedChange: (_item, nextItem) =>
          onFileCollapsedChange(nextItem.id, nextItem.collapsed === true),
      }}
      renderHeaderFilenameSuffix={(item) =>
        item.type === "diff" ? renderHeaderFilenameSuffix(item.fileDiff) : null
      }
      renderHeaderPrefix={(item) =>
        item.type === "diff"
          ? renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true)
          : null
      }
      renderAnnotation={(...[annotation]) => {
        if (annotation.metadata.imagePath !== undefined) {
          return renderImagePreview?.(annotation.metadata.imagePath) ?? null;
        }
        const hasDraft = annotation.metadata.entries.some((entry) => entry.kind === "draft");
        return (
          <div
            className={hasDraft ? "py-1" : "divide-y divide-border/30 border-y border-border/30"}
          >
            {annotation.metadata.entries.map((entry) => {
              const ownerKey = JSON.stringify([
                environmentId,
                composerDraftTarget,
                codeViewKey,
                entry.id,
              ]);
              if (entry.kind === "draft") {
                return (
                  <DiffCommentDraftComposer
                    key={entry.id}
                    entryId={entry.id}
                    unsent={unsent}
                    environmentId={environmentId}
                    projectId={projectId}
                    ownerKey={ownerKey}
                    rangeLabel={entry.rangeLabel}
                    onCancel={removeEntryStable}
                    onSubmit={submitEntryStable}
                  />
                );
              }
              return (
                <DiffCommentAnnotation
                  key={entry.id}
                  environmentId={environmentId}
                  projectId={projectId}
                  ownerKey={ownerKey}
                  kind="comment"
                  rangeLabel={entry.rangeLabel}
                  text={entry.text}
                  onCancel={() => removeEntryStable(entry.id)}
                  onComment={(text) => submitEntryStable(entry.id, text)}
                  onDelete={() => removeEntryStable(entry.id)}
                />
              );
            })}
          </div>
        );
      }}
    />
  );
}
