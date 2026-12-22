import type {
  PullRequestDiffSide,
  PullRequestReviewPosition,
  PullRequestReviewThread,
} from "@t3tools/contracts";
import { mSource, msg, plural, part } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { NativeReviewDiffRow } from "../diffs/nativeReviewDiffSurface";
import type { NativeReviewDiffData } from "../review/nativeReviewDiffAdapter";
import { withoutAttributeLists } from "@t3tools/client-runtime/pull-request-markdown";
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
  resolve: MessageResolver = mSource,
) {
  const oldSide =
    position.kind === "deleted" || (position.kind === "context" && position.side === "left");
  const line = reviewLine(position);
  return oldSide ? resolve(msg`Old line ${{ line }}`) : resolve(msg`Line ${{ line }}`);
}
function draftSide(position: PullRequestReviewPosition): PullRequestDiffSide {
  return position.kind === "deleted" || (position.kind === "context" && position.side === "left")
    ? "left"
    : "right";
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
  provider?: string,
  resolve: MessageResolver = mSource,
): NativeReviewDiffData {
  if (threads.length === 0 && drafts.length === 0) return data;
  const liveThreads = threads.filter((thread) => !thread.isOutdated);
  const currentDrafts = drafts.filter((draft) => draft.headSha === headSha);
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
      `${first?.author?.login ?? resolve(msg("Discussion"))}${
        thread.isResolved ? ` · ${resolve(msg({ context: "review thread state" })`Resolved`)}` : ""
      }\n${withoutAttributeLists(first?.body ?? "", provider)}\n${resolve(
        msg`${plural(
          { count: thread.commentCount ?? thread.comments.length },
          {
            one: part`${{ count: thread.commentCount ?? thread.comments.length }} comment · Tap to open`,
            other: part`${{ count: thread.commentCount ?? thread.comments.length }} comments · Tap to open`,
          },
        )}`,
      )}`,
      thread.line === null ? "file" : String(thread.line),
    );
  }
  for (const draft of currentDrafts) {
    const line = reviewLine(draft.position);
    attach(
      lines.get(lineKey(draft.path, draftSide(draft.position), line)),
      draft.path,
      `draft:${draft.id}`,
      `${resolve(msg("Pending review · Tap to edit"))}\n${draft.body}`,
      String(line),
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
