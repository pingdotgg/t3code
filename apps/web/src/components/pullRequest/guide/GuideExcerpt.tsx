import { reviewPositionLabel } from "@t3tools/client-runtime/review-selection";
import type {
  DiffLineAnnotation,
  FileDiffContentsLoader,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import type {
  EnvironmentId,
  PullRequestRef,
  PullRequestReviewThread,
  PullRequestReviewGuideExcerpt,
  PullRequestReviewPosition,
} from "@t3tools/contracts";
import { ArrowUpRightIcon } from "lucide-react";
import { type M, useMessages, T, useGT, Var, plural, part } from "gt-react";
import { useState } from "react";

import { useRenderedAppearance } from "~/hooks/useTheme";
import { PierreEntryIcon } from "../../chat/PierreEntryIcon";
import { useClientSettings } from "~/hooks/useSettings";
import {
  getRenderablePatch,
  useDiffThemeName,
  resolveFileDiffPreviousPath,
} from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import {
  buildDiffReviewComment,
  diffReviewSelectionId,
  resolveDiffReviewAnchor,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { DiffCommentAnnotation } from "../../diffs/DiffCommentAnnotation";
import { INLINE_RENAME_HEADER_CSS } from "../../diffs/StyledDiffCodeView";
import { GUIDE_DIFF_UNSAFE_CSS } from "./guideDiffStyles";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { DiffFileRename } from "../../diffs/DiffFileRename";
import {
  explainUnanchoredReviewSelection,
  getReviewPositionAnchor,
  PendingReviewCommentCard,
  HostedReviewThreadCard,
  toViewerSide,
} from "../PullRequestReviewAnnotation";
import type { PendingReviewComment } from "../pullRequestReviewStore";
import { excerptRows, fileDiffRows, rowsToPatch } from "@t3tools/client-runtime/review-guide-tour";
import type { PullRequestCompletionScope } from "../PullRequestMarkdownTextarea";
import { excerptLoader } from "./GuideExcerpt.logic";
import { GuideNoteMarker } from "./GuideNotes";
import { GuideProse } from "./GuideProse";

// When wrapping is off, keep the excerpt's scrollbar visible so long lines do not look cut off.
const EXCERPT_UNSAFE_CSS = `${GUIDE_DIFF_UNSAFE_CSS}
${INLINE_RENAME_HEADER_CSS}
[data-diffs-header] [data-change-icon] {
  display: none;
}
[data-code]::-webkit-scrollbar-thumb {
  background-color: var(--diffs-bg-context);
}
`;

export interface ExcerptNoteMarker {
  readonly line: number;
  readonly markers: ReadonlyArray<{ readonly marker: string; readonly title: string }>;
}

/**
 * What a reader can do with lines of an excerpt, the same two things the Code tab offers: queue a
 * comment for the review, or ask an agent about them. Null where neither is possible.
 */
export interface ExcerptCommenting {
  /** Whether a comment can be queued for the review; asking an agent needs no host support. */
  readonly canComment: boolean;
  /** The host anchors a comment to a range of lines rather than to its last one. */
  readonly rangeComments: boolean;
  readonly completionScope: PullRequestCompletionScope | null;
  readonly renderAttachments?: (
    onTextChange: (text: string) => void,
    onBusyChange: (busy: boolean) => void,
    textarea: HTMLTextAreaElement | null,
  ) => ReactNode;
  /** Comments already queued for the review, placed on the lines they belong to. */
  readonly pending: ReadonlyArray<PendingReviewComment>;
  readonly threads?: ReadonlyArray<PullRequestReviewThread>;
  readonly pendingCommentTarget: {
    environmentId: EnvironmentId;
    reference: PullRequestRef;
    canCopyLink: boolean;
  };
  readonly onComment: (comment: {
    readonly path: string;
    readonly oldPath: string | null;
    readonly position: PullRequestReviewPosition;
    readonly startPosition?: PullRequestReviewPosition | undefined;
    readonly body: string;
  }) => void;
  readonly onRemove: (commentId: string) => void;
  /** Opens an agent thread about the lines; null where no thread can be opened. */
  readonly onAskAgent: ((comment: ReviewCommentContext, request: string) => void) | null;
}

interface ExcerptAnnotation {
  readonly threads: ReadonlyArray<PullRequestReviewThread>;
  readonly markers: ExcerptNoteMarker["markers"];
  readonly pending: ReadonlyArray<PendingReviewComment>;
  readonly draft: boolean;
}

export interface CommentDraft {
  readonly range: SelectedLineRange;
  readonly position: PullRequestReviewPosition;
  readonly startPosition?: PullRequestReviewPosition;
}

type ExcerptSlice = NonNullable<ReturnType<typeof excerptSlice>>;

function excerptSlice(
  file: FileDiffMetadata | null,
  excerpt: PullRequestReviewGuideExcerpt,
  ignoreWhitespace: boolean,
  m: M,
) {
  if (file === null) return null;
  const rows = fileDiffRows(file);
  const shown = excerptRows(rows, excerpt);
  if (shown.length === 0) return null;
  const parsed = getRenderablePatch(
    rowsToPatch(excerpt.path, resolveFileDiffPreviousPath(file), shown),
    `pull-request-guide-excerpt:${excerpt.path}:${excerpt.side}:${excerpt.start}-${excerpt.end}:${ignoreWhitespace}`,
    { ignoreWhitespace },
    m,
  );
  const fileDiff = parsed?.kind === "files" ? parsed.files[0] : undefined;
  if (fileDiff === undefined) return null;
  const drawn = {
    additions: new Set(shown.flatMap((row) => (row.newLine === null ? [] : [row.newLine]))),
    deletions: new Set(shown.flatMap((row) => (row.oldLine === null ? [] : [row.oldLine]))),
  };
  return { fileDiff, rows: shown, shown: shown.length, total: rows.length, drawn };
}

export function GuideExcerpt({
  excerpt,
  file,
  loading,
  notes,
  commenting,
  loadDiffFiles,
  onOpenFile,
  viewed,
  onSetViewed,
}: {
  excerpt: PullRequestReviewGuideExcerpt;
  /** The file's parsed diff, null while it loads or when the host withheld it. */
  file: FileDiffMetadata | null;
  loading: boolean;
  notes: ReadonlyArray<ExcerptNoteMarker>;
  commenting: ExcerptCommenting | null;
  /** Loads the file's unchanged lines for the bars around the excerpt. */
  loadDiffFiles: FileDiffContentsLoader;
  onOpenFile: (path: string) => void;
  viewed: boolean;
  onSetViewed: ((viewed: boolean) => void) | null;
}) {
  const m = useMessages();
  // Keep selections outside ExcerptDiff to survive head reloads.
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  const settings = useClientSettings();
  const slice = excerptSlice(file, excerpt, settings.diffIgnoreWhitespace, m);

  return (
    <figure className="flex min-w-0 flex-col gap-1.5">
      {excerpt.caption.trim() !== "" ? (
        <figcaption className="text-xs text-muted-foreground">
          <GuideProse text={excerpt.caption} plain />
        </figcaption>
      ) : null}
      {slice !== null && file !== null ? (
        <ExcerptDiff
          excerpt={excerpt}
          file={file}
          slice={slice}
          draft={draft}
          setDraft={setDraft}
          loadDiffFiles={loadDiffFiles}
          notes={notes}
          commenting={commenting}
          onOpenFile={onOpenFile}
          viewed={viewed}
          onSetViewed={onSetViewed}
        />
      ) : loading ? (
        <p className="rounded-lg border border-border/60 px-3 py-2 text-xs text-muted-foreground">
          <T>
            Loading <Var>{excerpt.path}</Var>...
          </T>
        </p>
      ) : (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            <T>
              <span className="font-mono text-foreground">
                <Var>{excerpt.path}</Var>
              </span>{" "}
              lines <Var>{excerpt.start}</Var>-<Var>{excerpt.end}</Var> are not in the loaded diff.
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={() => onOpenFile(excerpt.path)}>
            <T>Open in Code</T>
          </Button>
        </div>
      )}
    </figure>
  );
}

function ExcerptDiff({
  excerpt,
  file,
  slice,
  draft,
  setDraft,
  loadDiffFiles,
  notes,
  commenting,
  onOpenFile,
  viewed,
  onSetViewed,
}: {
  excerpt: PullRequestReviewGuideExcerpt;
  file: FileDiffMetadata;
  slice: ExcerptSlice;
  draft: CommentDraft | null;
  setDraft: (draft: CommentDraft | null) => void;
  loadDiffFiles: FileDiffContentsLoader;
  notes: ReadonlyArray<ExcerptNoteMarker>;
  commenting: ExcerptCommenting | null;
  onOpenFile: (path: string) => void;
  viewed: boolean;
  onSetViewed: ((viewed: boolean) => void) | null;
}) {
  const m = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const settings = useClientSettings();
  const loadExcerptFiles = excerptLoader(excerpt, file, slice.rows, loadDiffFiles);

  // Notes, queued comments and the draft share one annotation per line, as in the Code tab.
  const annotations = (() => {
    const groups = new Map<string, DiffLineAnnotation<ExcerptAnnotation>>();
    const at = (side: "additions" | "deletions", line: number) => {
      const key = `${side}:${line}`;
      const existing = groups.get(key);
      if (existing !== undefined) return existing;
      const created: DiffLineAnnotation<ExcerptAnnotation> = {
        side,
        lineNumber: line,
        metadata: { markers: [], pending: [], threads: [], draft: false },
      };
      groups.set(key, created);
      return created;
    };
    const update = (
      side: "additions" | "deletions",
      line: number,
      change: (metadata: ExcerptAnnotation) => ExcerptAnnotation,
    ) => {
      const group = at(side, line);
      groups.set(`${side}:${line}`, { ...group, metadata: change(group.metadata) });
    };
    const noteSide = excerpt.side === "new" ? "additions" : "deletions";
    for (const note of notes) {
      update(noteSide, note.line, (metadata) => ({
        ...metadata,
        markers: [...metadata.markers, ...note.markers],
      }));
    }
    for (const thread of commenting?.threads ?? []) {
      if (thread.path !== excerpt.path || thread.isOutdated || thread.line === null) continue;
      const side = toViewerSide(thread.side);
      if (!slice?.drawn[side].has(thread.line)) continue;
      update(side, thread.line, (metadata) => ({
        ...metadata,
        threads: [...metadata.threads, thread],
      }));
    }
    for (const comment of commenting?.pending ?? []) {
      if (comment.path !== excerpt.path) continue;
      const anchor = getReviewPositionAnchor(comment.position);
      const side = toViewerSide(anchor.side);
      if (!slice?.drawn[side].has(anchor.line)) continue;
      update(side, anchor.line, (metadata) => ({
        ...metadata,
        pending: [...metadata.pending, comment],
      }));
    }
    if (draft !== null) {
      const anchor = getReviewPositionAnchor(draft.position);
      update(toViewerSide(anchor.side), anchor.line, (metadata) => ({ ...metadata, draft: true }));
    }
    return [...groups.values()];
  })();

  // Positions and the agent's copy of the lines come from the whole file's diff, so a comment
  // lands where the Code tab would put it rather than on the excerpt's cut-down patch.
  const beginComment = (range: SelectedLineRange | null, explainInvalidSelection = false) => {
    const next = commentDraftFor(file, range, commenting);
    if (next !== null) setDraft(next);
    else if (explainInvalidSelection && range !== null) explainUnanchoredReviewSelection(m);
  };
  const gt = useGT();
  const interactive =
    commenting !== null &&
    draft === null &&
    (commenting.canComment || commenting.onAskAgent !== null);

  const options = {
    diffStyle: settings.diffLayout === "split" ? ("split" as const) : ("unified" as const),
    lineDiffType: "none" as const,
    overflow: "scroll" as const,
    theme: diffThemeName,
    overflow: settings.wordWrap ? ("wrap" as const) : ("scroll" as const),
    theme: resolveDiffThemeName(resolvedTheme),
    themeType: resolvedTheme,
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
    unsafeCSS: EXCERPT_UNSAFE_CSS,
    // Hover a line for the gutter button, or drag across line numbers, as in the Code tab.
    enableGutterUtility: interactive,
    enableLineSelection: interactive,
    onGutterUtilityClick: (range: SelectedLineRange | null) => beginComment(range),
    onLineSelectionEnd: (range: SelectedLineRange | null) => beginComment(range, true),
    // Without a loader there is nothing to expand into, so the bars stay plain.
    ...(loadExcerptFiles === null
      ? { hunkSeparators: "simple" as const }
      : { loadDiffFiles: loadExcerptFiles }),
  };

  return (
    <div className="min-w-0 border-y border-border/60">
      <FileDiff<ExcerptAnnotation>
        renderHeaderPrefix={() => (
          <PierreEntryIcon pathValue={excerpt.path} kind="file" theme={resolvedTheme} />
        )}
        renderHeaderFilenameSuffix={() => (file ? <DiffFileRename file={file} /> : null)}
        fileDiff={slice.fileDiff}
        options={options}
        lineAnnotations={annotations}
        selectedLines={draft?.range ?? null}
        renderAnnotation={(annotation) => (
          <div className="font-sans">
            {annotation.metadata.markers.length > 0 ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1 text-xs">
                {annotation.metadata.markers.map((entry) => (
                  <span key={entry.marker} className="inline-flex items-center gap-1.5">
                    <GuideNoteMarker marker={entry.marker} />
                    <span className="text-foreground">{entry.title}</span>
                  </span>
                ))}
              </div>
            ) : null}
            {commenting !== null
              ? annotation.metadata.threads.map((thread) => (
                  <HostedReviewThreadCard
                    key={thread.id}
                    threadId={thread.id}
                    environmentId={commenting.pendingCommentTarget.environmentId}
                    reference={commenting.pendingCommentTarget.reference}
                  />
                ))
              : null}
            {commenting !== null
              ? annotation.metadata.pending.map((comment) => (
                  <PendingReviewCommentCard
                    key={comment.id}
                    comment={comment}
                    {...commenting.pendingCommentTarget}
                  />
                ))
              : null}
            {annotation.metadata.draft && draft !== null && commenting !== null ? (
              <GuideCommentDraft
                path={excerpt.path}
                file={file}
                draft={draft}
                commenting={commenting}
                onClose={() => setDraft(null)}
              />
            ) : null}
          </div>
        )}
        renderHeaderMetadata={() => (
          <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            {onSetViewed ? (
              <label className="flex items-center gap-1.5">
                <Checkbox
                  aria-label={gt`Reviewed ${{ path: excerpt.path }}`}
                  checked={viewed}
                  onCheckedChange={(checked) => onSetViewed(checked === true)}
                />
                <T>Reviewed</T>
              </label>
            ) : null}
            <span className="tabular-nums">
              {excerpt.side === "old"
                ? gt`${plural(
                    { total: slice.total },
                    {
                      one: part`removed code, showing ${{ shown: slice.shown }} of ${{ total: slice.total }} diff line`,
                      other: part`removed code, showing ${{ shown: slice.shown }} of ${{ total: slice.total }} diff lines`,
                    },
                  )}`
                : gt`${plural(
                    { total: slice.total },
                    {
                      one: part`showing ${{ shown: slice.shown }} of ${{ total: slice.total }} diff line`,
                      other: part`showing ${{ shown: slice.shown }} of ${{ total: slice.total }} diff lines`,
                    },
                  )}`}
            </span>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Open ${{ path: excerpt.path }} in Code`}
              onClick={() => onOpenFile(excerpt.path)}
            >
              <ArrowUpRightIcon aria-hidden />
            </Button>
          </span>
        )}
      />
    </div>
  );
}

/** A renamed file's comment carries its old path too, which hosts need to place it. */
function previousPathOf(file: FileDiffMetadata, path: string): string | null {
  const previous = resolveFileDiffPreviousPath(file);
  return previous === path ? null : previous;
}

export function commentDraftFor(
  file: FileDiffMetadata,
  range: SelectedLineRange | null,
  commenting: ExcerptCommenting | null,
): CommentDraft | null {
  if (range === null || commenting === null) return null;
  const anchor = resolveDiffReviewAnchor(file, range, commenting.rangeComments);
  return anchor === null ? null : { range, ...anchor };
}

export function GuideCommentDraft({
  path,
  file,
  draft,
  commenting,
  onClose,
}: {
  path: string;
  file: FileDiffMetadata;
  draft: CommentDraft;
  commenting: ExcerptCommenting;
  onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const onAskAgent = commenting.onAskAgent;
  const askAgent = (request: string) => {
    if (onAskAgent === null) return;
    const comment = buildDiffReviewComment({
      id: `pull-request-guide:${diffReviewSelectionId(path, draft.range)}`,
      sectionId: `pull-request-guide:${path}`,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- context title sent to the agent
      sectionTitle: "Review guide",
      filePath: path,
      fileDiff: file,
      range: draft.range,
      text: request,
    });
    onClose();
    if (comment !== null) onAskAgent(comment, request);
  };
  return (
    <DiffCommentAnnotation
      kind="draft"
      renderAttachments={commenting.renderAttachments}
      pending={!commenting.canComment && onAskAgent === null}
      rangeLabel={`${path} · ${reviewPositionLabel(draft.position, draft.startPosition, messages)}`}
      text=""
      completionScope={commenting.canComment ? commenting.completionScope : null}
      placeholder={
        commenting.canComment ? gt`Add a comment…` : gt`Ask the agent about these lines…`
      }
      submitLabel={commenting.canComment ? gt`Add to review` : gt`Ask agent`}
      {...(commenting.canComment && onAskAgent !== null
        ? {
            secondaryAction: {
              label: gt`Ask agent`,
              onAction: (text: string) => askAgent(text),
            },
          }
        : {})}
      onCancel={onClose}
      onComment={(body) => {
        if (!commenting.canComment) {
          askAgent(body);
          return;
        }
        commenting.onComment({
          path,
          oldPath: previousPathOf(file, path),
          position: draft.position,
          startPosition: draft.startPosition,
          body,
        });
        onClose();
      }}
    />
  );
}
