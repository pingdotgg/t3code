import {
  resolvedReviewCommentsLabel,
  groupPendingReviewComments,
} from "@t3tools/client-runtime/review-editing";
import { reviewPositionAnchor } from "@t3tools/client-runtime/review-selection";
import type {
  PullRequestDiffSide,
  PullRequestReviewPosition,
  PullRequestReviewThread,
} from "@t3tools/contracts";
import { mSource, msg, plural, part } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { NativeReviewDiffRow } from "../diffs/nativeReviewDiffSurface";
import type { NativeReviewDiffData } from "../review/nativeReviewDiffAdapter";
import type { PendingReviewComment } from "@t3tools/client-runtime/pull-request-review-drafts";

export function reviewPosition(row: NativeReviewDiffRow): PullRequestReviewPosition | null {
  if (row.kind !== "line") return null;
  if (row.change === "add" && row.newLineNumber)
    return { kind: "added", newLine: row.newLineNumber };
  if (row.change === "delete" && row.oldLineNumber)
    return { kind: "deleted", oldLine: row.oldLineNumber };
  if (row.oldLineNumber && row.newLineNumber)
    return {
      kind: "context",
      oldLine: row.oldLineNumber,
      newLine: row.newLineNumber,
      side: "right",
    };
  return null;
}
export function discussionCommentCountLabel(count: number, resolve: MessageResolver = mSource) {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} comment`,
        other: part`${{ count }} comments`,
      },
    )}`,
  );
}
export function reviewPositionLabel(
  position: PullRequestReviewPosition,
  startPosition?: PullRequestReviewPosition,
  resolve: MessageResolver = mSource,
) {
  const end = reviewPositionAnchor(position);
  const start = startPosition ? reviewPositionAnchor(startPosition) : undefined;
  return reviewLineRangeLabel(
    {
      ...end,
      ...(start && (start.line !== end.line || start.side !== end.side)
        ? { startLine: start.line, startSide: start.side }
        : {}),
    },
    resolve,
  );
}
function draftSide(position: PullRequestReviewPosition): PullRequestDiffSide {
  return position.kind === "deleted" || (position.kind === "context" && position.side === "left")
    ? "left"
    : "right";
}

function reviewLineRangeLabel(
  input: {
    line: number | null;
    side: "left" | "right";
    startLine?: number;
    startSide?: "left" | "right";
  },
  resolve: MessageResolver,
) {
  if (input.line === null) return resolve(msg({ context: "review comment on a whole file" })`File`);
  const line = input.line;
  if (input.startLine === undefined)
    return input.side === "left"
      ? resolve(msg`Old line ${{ line }}`)
      : resolve(msg`Line ${{ line }}`);
  const start = input.startLine;
  const startSide = input.startSide ?? input.side;
  if (startSide === input.side)
    return input.side === "left"
      ? resolve(msg`Old lines ${{ start }}–${{ line }}`)
      : resolve(msg`Lines ${{ start }}–${{ line }}`);
  return startSide === "left"
    ? resolve(msg`Old line ${{ start }} → line ${{ line }}`)
    : resolve(msg`Line ${{ start }} → old line ${{ line }}`);
}

function reviewLine(position: PullRequestReviewPosition) {
  if (position.kind === "deleted" || (position.kind === "context" && position.side === "left"))
    return position.oldLine;
  return position.newLine;
}
export function annotatePullRequestDiff(
  data: NativeReviewDiffData,
  threads: readonly PullRequestReviewThread[],
  drafts: readonly PendingReviewComment[],
  headSha: string | undefined,
  resolve: MessageResolver = mSource,
): NativeReviewDiffData {
  if (threads.length === 0 && drafts.length === 0) return data;
  const liveThreads = threads.filter((thread) => !thread.isOutdated);
  const currentDrafts = groupPendingReviewComments(threads, drafts).pendingComments.filter(
    (draft) => draft.headSha === headSha,
  );
  const wanted = new Map<string, Record<PullRequestDiffSide, Set<number>>>();
  const want = (path: string, side: PullRequestDiffSide, line: number | null) => {
    let sides = wanted.get(path);
    if (!sides) {
      sides = { left: new Set(), right: new Set() };
      wanted.set(path, sides);
    }
    if (line !== null) sides[side].add(line);
  };
  for (const thread of liveThreads) want(thread.path, thread.side, thread.line);
  for (const draft of currentDrafts) {
    want(draft.path, draftSide(draft.position), reviewLine(draft.position));
  }
  if (wanted.size === 0) return data;
  const anchors = new Map<string, NativeReviewDiffRow[]>();
  const firstByPath = new Map<string, NativeReviewDiffRow>();
  const lines = new Map<string, NativeReviewDiffRow>();
  const lineKey = (path: string, side: PullRequestDiffSide, line: number) =>
    `${side}:${line}:${path}`;
  const paths = new Map(data.files.map((file) => [file.id, file.path]));
  for (const row of data.rows) {
    const filePath = row.filePath ?? (row.fileId ? paths.get(row.fileId) : undefined);
    const sides = filePath ? wanted.get(filePath) : undefined;
    if (!filePath || !sides) continue;
    if (row.kind === "file") firstByPath.set(filePath, row);
    if (row.kind !== "line") continue;
    if (row.oldLineNumber && sides.left.has(row.oldLineNumber))
      lines.set(lineKey(filePath, "left", row.oldLineNumber), row);
    if (row.newLineNumber && sides.right.has(row.newLineNumber))
      lines.set(lineKey(filePath, "right", row.newLineNumber), row);
  }
  const attach = (
    anchor: NativeReviewDiffRow | undefined,
    filePath: string,
    id: string,
    body: string,
    label: string,
    state?: { commentPending?: boolean; commentResolvedSummary?: string },
  ) => {
    if (!anchor) return;
    const rows = anchors.get(anchor.id) ?? [];
    rows.push({
      kind: "comment",
      id,
      fileId: anchor.fileId,
      filePath,
      commentText: body,
      commentRangeLabel: label,
      ...state,
    });
    anchors.set(anchor.id, rows);
  };
  for (const thread of liveThreads) {
    const anchor =
      thread.line === null
        ? firstByPath.get(thread.path)
        : lines.get(lineKey(thread.path, thread.side, thread.line));
    const first = thread.comments[0];
    attach(
      anchor,
      thread.path,
      `discussion:${thread.id}`,
      `${first?.author?.login ?? resolve(msg`Discussion`)}${
        thread.isResolved ? ` · ${resolve(msg({ context: "review thread state" })`Resolved`)}` : ""
      }\n${first?.body ?? ""}\n${resolve(
        msg`${plural(
          { count: thread.commentCount ?? thread.comments.length },
          {
            one: part`${{ count: thread.commentCount ?? thread.comments.length }} comment · Tap to open`,
            other: part`${{ count: thread.commentCount ?? thread.comments.length }} comments · Tap to open`,
          },
        )}`,
      )}`,
      reviewLineRangeLabel(thread, resolve),
      thread.isResolved
        ? {
            commentResolvedSummary: resolvedReviewCommentsLabel(
              thread.commentCount ?? thread.comments.length,
              thread.comments.map(
                (comment) =>
                  comment.author?.name ?? comment.author?.login ?? resolve(msg`Unknown author`),
              ),
            ),
          }
        : undefined,
    );
  }
  for (const draft of currentDrafts) {
    const line = reviewLine(draft.position);
    attach(
      lines.get(lineKey(draft.path, draftSide(draft.position), line)),
      draft.path,
      `draft:${draft.id}`,
      draft.body,
      reviewPositionLabel(draft.position, draft.startPosition, resolve),
      { commentPending: true },
    );
  }
  if (anchors.size === 0) return data;
  const rows: NativeReviewDiffRow[] = [];
  for (const row of data.rows) {
    rows.push(row);
    const comments = anchors.get(row.id);
    if (comments) rows.push(...comments);
  }
  return { ...data, rows };
}
