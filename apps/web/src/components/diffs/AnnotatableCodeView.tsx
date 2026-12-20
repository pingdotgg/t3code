import { msg, useMessages } from "gt-react";
import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle, CodeViewProps } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useState, type ReactNode, type Ref } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { fnv1a32, resolveFileDiffPath, resolveFileDiffPreviousPath } from "~/lib/diffRendering";
import { readLocalApi } from "~/localApi";
import {
  buildDiffReviewComment,
  diffSelectionBottom,
  relocateDiffReviewComment,
  resolveDiffReviewPosition,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { nextFileCommentId } from "../files/fileCommentAnnotations";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";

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
  hunkIndex?: number;
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;
const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];
const EMPTY_ANNOTATIONS: DiffCommentLineAnnotation[] = [];

interface DraftTextStore {
  readonly get: (entryId: string) => string;
  readonly set: (entryId: string, text: string) => void;
  readonly clear: (entryId?: string) => void;
}

function createDraftTextStore(): DraftTextStore {
  let activeId: string | null = null;
  let activeText = "";
  return {
    get: (entryId) => (activeId === entryId ? activeText : ""),
    set: (entryId, text) => {
      activeId = entryId;
      activeText = text;
    },
    clear: (entryId) => {
      if (entryId === undefined || activeId === entryId) {
        activeId = null;
        activeText = "";
      }
    },
  };
}

interface DiffCommentDraftComposerProps {
  readonly entryId: string;
  readonly draftTextStore: DraftTextStore;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly ownerKey: string;
  readonly rangeLabel: string;
  readonly onCancel: (entryId: string) => void;
  readonly onSubmit: (entryId: string, text: string) => void;
}

function DiffCommentDraftComposer({
  entryId,
  draftTextStore,
  environmentId,
  projectId,
  ownerKey,
  rangeLabel,
  onCancel,
  onSubmit,
}: DiffCommentDraftComposerProps) {
  const gt = useGT();
  const [text, setText] = useState(() => draftTextStore.get(entryId));
  const handleTextChange = (nextText: string) => {
    draftTextStore.set(entryId, nextText);
    setText(nextText);
  };
  return (
    <DiffCommentAnnotation
      environmentId={environmentId}
      projectId={projectId}
      ownerKey={ownerKey}
      kind="draft"
      rangeLabel={rangeLabel}
      text={text}
      onTextChange={handleTextChange}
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

function selectionPoint(line: HTMLElement) {
  const lineNumber = Number(
    line.getAttribute("data-line") ?? line.getAttribute("data-column-number"),
  );
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return null;
  const type = line.getAttribute("data-line-type");
  const side: AnnotationSide =
    type === "change-deletion" ||
    (type !== "change-addition" && line.closest("[data-code]")?.hasAttribute("data-deletions"))
      ? "deletions"
      : "additions";
  return { lineNumber, side };
}

/** Native text dragging and the viewer's gutter selection share the same line actions. */
function selectedTextLines(line: HTMLElement): SelectedLineRange | null {
  const root = line.getRootNode();
  const selection =
    root instanceof ShadowRoot && "getSelection" in root
      ? (root as ShadowRoot & { getSelection(): Selection | null }).getSelection()
      : window.getSelection();
  if (!selection || selection.isCollapsed || !selection.containsNode(line, true)) return null;
  const lineOf = (node: Node | null) =>
    (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-line]");
  const anchor = lineOf(selection.anchorNode);
  const focus = lineOf(selection.focusNode);
  if (!anchor || !focus || anchor.getRootNode() !== root || focus.getRootNode() !== root)
    return null;
  const start = selectionPoint(anchor);
  const end = selectionPoint(focus);
  return start && end
    ? { start: start.lineNumber, side: start.side, end: end.lineNumber, endSide: end.side }
    : null;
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
  renderHunkAction?: ((fileDiff: FileDiffMetadata, hunkIndex: number) => ReactNode) | undefined;
  stageLinesAction?: "stage" | "unstage" | undefined;
  onStageLines?: ((fileDiff: FileDiffMetadata, range: SelectedLineRange) => void) | undefined;
  canStageLines?: ((fileDiff: FileDiffMetadata, range: SelectedLineRange) => boolean) | undefined;
  onRevertLines?: ((fileDiff: FileDiffMetadata, range: SelectedLineRange) => void) | undefined;
  canRevertLines?: ((fileDiff: FileDiffMetadata, range: SelectedLineRange) => boolean) | undefined;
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
  renderHunkAction,
  stageLinesAction,
  onStageLines,
  canStageLines,
  onRevertLines,
  canRevertLines,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onFileCollapsedChange,
  imagePreviewPath,
  renderImagePreview,
}: AnnotatableCodeViewProps) {
  const m = useMessages();
  const gt = useGT();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const setReviewComments = useComposerDraftStore((store) => store.setReviewComments);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  const [draft, setDraft] = useState<{
    fileKey: string;
    filePath: string;
    previousFilePath: string;
    fileVersion: number;
    comment: ReviewCommentContext;
  } | null>(null);
  const [draftTextStore] = useState(createDraftTextStore);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);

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
    !filesByKey.has(draft.fileKey) &&
    // Lazy placeholders have provisional change types, so match both paths instead.
    !pendingFiles.some(
      (file) =>
        resolveFileDiffPath(file) === draft.filePath &&
        resolveFileDiffPreviousPath(file) === draft.previousFilePath,
    )
  ) {
    setDraft(null);
    setSelectedLines(null);
  }
  const draftFile = draft ? filesByKey.get(draft.fileKey) : undefined;
  if (draft && draftFile && draftFile.fileVersion !== draft.fileVersion) {
    // A refresh can move the quoted lines; keep the draft on them, not on their old line numbers.
    const moved = relocateDiffReviewComment(draftFile.fileDiff, draft.comment);
    setDraft({ ...draft, fileVersion: draftFile.fileVersion, comment: moved ?? draft.comment });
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
      if (
        fileComments === undefined &&
        !hasDraftForFile &&
        imagePath === null &&
        !renderHunkAction
      ) {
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
        if (renderHunkAction) {
          fileDiff.hunks.forEach((hunk, hunkIndex) => {
            const change = hunk.hunkContent.findLast((content) => content.type === "change");
            if (!change || change.type !== "change") return;
            const additions = change.additions > 0;
            const count = additions ? change.additions : change.deletions;
            if (count === 0) return;
            const lineIndex = additions ? change.additionLineIndex : change.deletionLineIndex;
            const hunkLineIndex = additions ? hunk.additionLineIndex : hunk.deletionLineIndex;
            annotations.push({
              side: additions ? "additions" : "deletions",
              lineNumber:
                (additions ? hunk.additionStart : hunk.deletionStart) +
                lineIndex -
                hunkLineIndex +
                count -
                1,
              metadata: { entries: [], hunkIndex },
            });
          });
        }
      }
      let versionInput = `${fileVersion}:${collapsed ? "1" : "0"}:${imagePath ?? ""}:`;
      if (annotations.length > 0) {
        let firstEntry = true;
        for (const annotation of annotations) {
          if (annotation.metadata.hunkIndex !== undefined) {
            versionInput += `${firstEntry ? "" : ":"}hunk:${annotation.metadata.hunkIndex}`;
            firstEntry = false;
          }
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
      draftTextStore.clear(entryId);
      setDraft(null);
    } else {
      removeReviewComment(composerDraftTarget, entryId);
    }
  };
  const removeEntryStable = useStableCallback(removeEntry);

  const submitEntry = (entryId: string, text: string) => {
    if (draft?.comment.id !== entryId) return;
    draftTextStore.clear(entryId);
    addReviewComment(composerDraftTarget, { ...draft.comment, text: text.trim() });
    setSelectedLines(null);
    setDraft(null);
  };
  const submitEntryStable = useStableCallback(submitEntry);

  const beginComment = (range: SelectedLineRange | null, context: DiffSelectionContext) => {
    if (!range) return;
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
    draftTextStore.clear();
    setDraft({
      fileKey: item.id,
      filePath,
      previousFilePath: resolveFileDiffPreviousPath(item.fileDiff),
      fileVersion: file.fileVersion,
      comment,
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Attach the context-menu listener to the mounted diff host.
  useEffect(() => {
    if (!container || (!onStageLines && !onRevertLines)) return;
    const onContextMenu = (event: MouseEvent) => {
      const path = event
        .composedPath()
        .filter((entry): entry is HTMLElement => entry instanceof HTMLElement);
      const line = path.find(
        (entry) => entry.hasAttribute("data-line") || entry.hasAttribute("data-column-number"),
      );
      const host = path.find((entry) => entry.dataset.t3DiffFileKey !== undefined);
      const file = host ? filesByKey.get(host.dataset.t3DiffFileKey ?? "") : undefined;
      if (!line || !file) return;
      const point = selectionPoint(line);
      if (!point) return;
      const range =
        selectedTextLines(line) ??
        (selectedLines?.id === file.fileKey && line.hasAttribute("data-selected-line")
          ? selectedLines.range
          : { start: point.lineNumber, end: point.lineNumber, side: point.side });
      const stageAvailable =
        onStageLines && stageLinesAction && (!canStageLines || canStageLines(file.fileDiff, range));
      const revertAvailable =
        onRevertLines && (!canRevertLines || canRevertLines(file.fileDiff, range));
      if (!stageAvailable && !revertAvailable) return;
      const api = readLocalApi();
      if (!api) return;
      event.preventDefault();
      event.stopPropagation();
      setSelectedLines({ id: file.fileKey, range });
      const label = stageLinesAction === "stage" ? "Stage" : "Unstage";
      const singleLine = range.start === range.end && (range.endSide ?? range.side) === range.side;
      void api.contextMenu
        .show(
          [
            ...(stageAvailable
              ? [
                  {
                    id: "stage-lines",
                    label: `${label} ${singleLine ? "line" : "selected lines"}`,
                  },
                ]
              : []),
            ...(revertAvailable
              ? [
                  {
                    id: "revert-lines",
                    label: singleLine ? m(msg`Revert line`) : m(msg`Revert selected lines`),
                  },
                ]
              : []),
          ],
          { x: event.clientX, y: event.clientY },
        )
        .then((action) => {
          if (action !== "stage-lines" && action !== "revert-lines") return;
          setSelectedLines(null);
          if (action === "stage-lines") onStageLines?.(file.fileDiff, range);
          else onRevertLines?.(file.fileDiff, range);
        });
    };
    container.addEventListener("contextmenu", onContextMenu);
    return () => container.removeEventListener("contextmenu", onContextMenu);
  }, [
    container,
    filesByKey,
    selectedLines,
    onStageLines,
    stageLinesAction,
    canStageLines,
    onRevertLines,
    canRevertLines,
    m,
  ]);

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
      containerRef={setContainer}
      selectedLines={selectedLines}
      onSelectedLinesChange={setSelectedLines}
      options={{
        ...options,
        enableGutterUtility: draft === null,
        enableLineSelection: draft === null,
        onGutterUtilityClick: beginComment,
        onItemCollapsedChange: (_item, nextItem) =>
          onFileCollapsedChange(nextItem.id, nextItem.collapsed === true),
        onPostRender: (node, _instance, phase, context) => {
          node.dataset.t3DiffFileKey = context.item.id;
          if (context.type === "diff")
            options.onPostRender?.(node, context.instance, phase, context);
          else options.onPostRender?.(node, context.instance, phase, context);
        },
      }}
      renderHeaderFilenameSuffix={(item) =>
        item.type === "diff" ? renderHeaderFilenameSuffix(item.fileDiff) : null
      }
      renderHeaderPrefix={(item) =>
        item.type === "diff"
          ? renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true)
          : null
      }
      renderAnnotation={(...[annotation, , item]) => {
        if (annotation.metadata.imagePath !== undefined) {
          return renderImagePreview?.(annotation.metadata.imagePath) ?? null;
        }
        if (annotation.metadata.hunkIndex !== undefined && item.type === "diff") {
          return renderHunkAction?.(item.fileDiff, annotation.metadata.hunkIndex);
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
                    draftTextStore={draftTextStore}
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
