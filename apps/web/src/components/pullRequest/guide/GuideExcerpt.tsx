import type {
  DiffLineAnnotation,
  FileDiffContentsLoader,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { createUnsentLineCommentStore } from "@t3tools/client-runtime/unsent-line-comments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestReviewPosition } from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuideExcerpt } from "@t3tools/contracts/pullRequestReviewGuide";
import { ArrowUpRightIcon } from "lucide-react";
import { type M, useMessages, T, useGT, Var, plural, part } from "gt-react";
import { useState } from "react";

import { useRenderedAppearance } from "~/hooks/useTheme";
import {
  buildFileDiffContentVersion,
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
import { DIFF_VIEW_UNSAFE_CSS } from "../../diffs/StyledDiffCodeView";
import { Button } from "../../ui/button";
import {
  explainUnanchoredReviewSelection,
  getReviewPositionAnchor,
  PendingReviewCommentCard,
  toViewerSide,
} from "../PullRequestReviewAnnotation";
import type { PendingReviewComment } from "../pullRequestReviewStore";
import { fileDiffExcerpt, rowsToPatch } from "@t3tools/client-runtime/review-guide-tour";
import type { PullRequestCompletionScope } from "../PullRequestMarkdownTextarea";
import { excerptLoader } from "./GuideExcerpt.logic";
import { GuideNoteMarker } from "./GuideNotes";
import guideExcerptCss from "./guideExcerpt.css?inline";
import { GuideProse } from "./GuideProse";

const EXCERPT_UNSAFE_CSS = DIFF_VIEW_UNSAFE_CSS + "\n" + guideExcerptCss;

export interface ExcerptNoteMarker {
  readonly line: number;
  readonly markers: ReadonlyArray<{ readonly marker: string; readonly title: string }>;
}

export interface ExcerptCommenting {
  readonly canComment: boolean;
  /** The host anchors a comment to a range of lines rather than to its last one. */
  readonly rangeComments: boolean;
  readonly completionScope: PullRequestCompletionScope | null;
  /** Names the pull request, so a comment being typed is found again when the guide reopens. */
  readonly draftScope: { readonly environmentId: EnvironmentId; readonly key: string };
  readonly pending: ReadonlyArray<PendingReviewComment>;
  readonly onComment: (comment: {
    readonly path: string;
    readonly oldPath: string | null;
    readonly position: PullRequestReviewPosition;
    readonly startPosition?: PullRequestReviewPosition | undefined;
    readonly body: string;
  }) => void;
  readonly onRemove: (commentId: string) => void;
  readonly onAskAgent: ((comment: ReviewCommentContext, request: string) => void) | null;
}

interface ExcerptAnnotation {
  readonly markers: ExcerptNoteMarker["markers"];
  readonly pending: ReadonlyArray<PendingReviewComment>;
  readonly draft: boolean;
}

export interface CommentDraft {
  readonly range: SelectedLineRange;
  readonly position: PullRequestReviewPosition;
  readonly startPosition?: PullRequestReviewPosition;
}

/** The comment being typed on an excerpt or an expanded file, with its text. */
const unsentGuideComments = createUnsentLineCommentStore<{
  readonly draft: CommentDraft;
  readonly fileVersion: number;
  readonly text: string;
}>();

/**
 * The open comment of one guide view. One typed before the view closed comes back with it, unless
 * its file changed since: its lines may hold other code now.
 */
export function useGuideCommentDraft(
  commenting: ExcerptCommenting | null,
  view: string,
  file: FileDiffMetadata | null,
) {
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  // Put back from an earlier visit; its box must not take the keyboard as it appears.
  const [restored, setRestored] = useState<CommentDraft | null>(null);
  const unsentKey = commenting === null ? null : `${commenting.draftScope.key}:${view}`;
  const unsent =
    draft === null && commenting !== null && unsentKey !== null && file !== null
      ? unsentGuideComments.get(commenting.draftScope.environmentId, unsentKey)
      : undefined;
  if (unsent && file !== null && unsent.fileVersion === buildFileDiffContentVersion(file)) {
    setDraft(unsent.draft);
    setRestored(unsent.draft);
  }
  return { draft, setDraft, unsentKey, focusDraft: draft !== restored };
}

type ExcerptSlice = NonNullable<ReturnType<typeof excerptSlice>>;

function excerptSlice(file: FileDiffMetadata | null, excerpt: PullRequestReviewGuideExcerpt, m: M) {
  if (file === null) return null;
  const { rows: shown, total } = fileDiffExcerpt(file, excerpt);
  if (shown.length === 0) return null;
  const parsed = getRenderablePatch(
    rowsToPatch(excerpt.path, resolveFileDiffPreviousPath(file), shown),
    `pull-request-guide-excerpt:${excerpt.path}:${excerpt.side}:${excerpt.start}-${excerpt.end}`,
    undefined,
    m,
  );
  const fileDiff = parsed?.kind === "files" ? parsed.files[0] : undefined;
  if (fileDiff === undefined) return null;
  const drawn = {
    additions: new Set(shown.flatMap((row) => (row.newLine === null ? [] : [row.newLine]))),
    deletions: new Set(shown.flatMap((row) => (row.oldLine === null ? [] : [row.oldLine]))),
  };
  return { fileDiff, rows: shown, shown: shown.length, total, drawn };
}

export function GuideExcerpt({
  excerpt,
  file,
  loading,
  notes,
  commenting,
  loadDiffFiles,
  onOpenFile,
}: {
  excerpt: PullRequestReviewGuideExcerpt;
  file: FileDiffMetadata | null;
  loading: boolean;
  notes: ReadonlyArray<ExcerptNoteMarker>;
  commenting: ExcerptCommenting | null;
  loadDiffFiles: FileDiffContentsLoader;
  onOpenFile: (path: string) => void;
}) {
  const m = useMessages();
  // Keep selections outside ExcerptDiff to survive head reloads.
  const { draft, setDraft, unsentKey, focusDraft } = useGuideCommentDraft(
    commenting,
    `excerpt:${excerpt.path}:${excerpt.side}:${excerpt.start}-${excerpt.end}`,
    file,
  );
  const slice = excerptSlice(file, excerpt, m);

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
          unsentKey={unsentKey}
          focusDraft={focusDraft}
          loadDiffFiles={loadDiffFiles}
          notes={notes}
          commenting={commenting}
          onOpenFile={onOpenFile}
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
  unsentKey,
  focusDraft,
  loadDiffFiles,
  notes,
  commenting,
  onOpenFile,
}: {
  excerpt: PullRequestReviewGuideExcerpt;
  file: FileDiffMetadata;
  slice: ExcerptSlice;
  draft: CommentDraft | null;
  setDraft: (draft: CommentDraft | null) => void;
  unsentKey: string | null;
  focusDraft: boolean;
  loadDiffFiles: FileDiffContentsLoader;
  notes: ReadonlyArray<ExcerptNoteMarker>;
  commenting: ExcerptCommenting | null;
  onOpenFile: (path: string) => void;
}) {
  const m = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const loadExcerptFiles = excerptLoader(excerpt, file, slice.rows, loadDiffFiles);

  const annotations = (() => {
    const groups = new Map<string, DiffLineAnnotation<ExcerptAnnotation>>();
    const at = (side: "additions" | "deletions", line: number) => {
      const key = `${side}:${line}`;
      const existing = groups.get(key);
      if (existing !== undefined) return existing;
      const created: DiffLineAnnotation<ExcerptAnnotation> = {
        side,
        lineNumber: line,
        metadata: { markers: [], pending: [], draft: false },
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
    for (const comment of commenting?.pending ?? []) {
      if (comment.path !== excerpt.path) continue;
      const anchor = getReviewPositionAnchor(comment.position);
      const side = toViewerSide(anchor.side);
      if (!slice.drawn[side].has(anchor.line)) continue;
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

  const beginComment = (range: SelectedLineRange | null, explainInvalidSelection = false) => {
    const next = commentDraftFor(file, range, commenting);
    if (next !== null) setDraft(next);
    else if (explainInvalidSelection && range !== null) explainUnanchoredReviewSelection(m);
  };
  const gt = useGT();
  const interactive = commenting !== null && draft === null;

  const options = {
    diffStyle: "unified" as const,
    lineDiffType: "none" as const,
    overflow: "scroll" as const,
    theme: diffThemeName,
    themeType: resolvedTheme,
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
    unsafeCSS: EXCERPT_UNSAFE_CSS,
    enableGutterUtility: interactive,
    enableLineSelection: interactive,
    onGutterUtilityClick: (range: SelectedLineRange | null) => beginComment(range),
    onLineSelectionEnd: (range: SelectedLineRange | null) => beginComment(range, true),
    ...(loadExcerptFiles === null
      ? { hunkSeparators: "simple" as const }
      : { loadDiffFiles: loadExcerptFiles }),
  };

  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-border/60">
      <FileDiff<ExcerptAnnotation>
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
            {annotation.metadata.pending.map((comment) => (
              <PendingReviewCommentCard
                key={comment.id}
                comment={comment}
                onRemove={() => commenting?.onRemove(comment.id)}
              />
            ))}
            {annotation.metadata.draft &&
            draft !== null &&
            commenting !== null &&
            unsentKey !== null ? (
              <GuideCommentDraft
                path={excerpt.path}
                file={file}
                draft={draft}
                unsentKey={unsentKey}
                focusOnMount={focusDraft}
                commenting={commenting}
                onClose={() => setDraft(null)}
              />
            ) : null}
          </div>
        )}
        renderHeaderMetadata={() => (
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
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
  unsentKey,
  focusOnMount,
  commenting,
  onClose: closeDraft,
}: {
  path: string;
  file: FileDiffMetadata;
  draft: CommentDraft;
  unsentKey: string;
  focusOnMount: boolean;
  commenting: ExcerptCommenting;
  onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId } = commenting.draftScope;
  const [text, setText] = useState(() => {
    const unsent = unsentGuideComments.get(environmentId, unsentKey);
    return unsent?.draft === draft ? unsent.text : "";
  });
  const forget = () => {
    if (unsentGuideComments.get(environmentId, unsentKey)?.draft === draft) {
      unsentGuideComments.delete(environmentId, unsentKey);
    }
  };
  const onClose = () => {
    forget();
    closeDraft();
  };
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
      focusOnMount={focusOnMount}
      rangeLabel={`${path}:${getReviewPositionAnchor(draft.position).line}`}
      text={text}
      onTextChange={(next) => {
        setText(next);
        if (next === "") forget();
        else {
          unsentGuideComments.set(environmentId, unsentKey, {
            draft,
            fileVersion: buildFileDiffContentVersion(file),
            text: next,
          });
        }
      }}
      completionScope={commenting.canComment ? commenting.completionScope : null}
      placeholder={
        commenting.canComment ? gt`Add a comment…` : gt`Ask the agent about these lines…`
      }
      submitLabel={commenting.canComment ? gt`Add to review` : gt`Ask agent`}
      submitTarget={commenting.canComment ? "review" : "draft"}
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
