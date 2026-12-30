import { useMemo, useState } from "react";

import { resolveHighlightLanguage } from "../../lib/highlightLanguage.ts";
import type { NativeReviewDiffData } from "../review/nativeReviewDiffAdapter.ts";
import type { NativeReviewDiffRow } from "../review/nativeReviewDiffTypes.ts";
import type { ReviewRenderableLineRow } from "../review/reviewModel.ts";
import { ReviewDiffView } from "../review/ReviewDiffView.tsx";
import {
  advanceSourceContentsRevision,
  type SourceContentsRevision,
  sourceContentResetKey,
} from "./sourceView.logic.ts";

const SOURCE_FILE_ID = "source-file";

export function sourceLineRowId(index: number): string {
  return `source-line:${index}`;
}

export function splitSourceFileLines(contents: string): ReadonlyArray<string> {
  return contents.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
}

export function buildSourceCommentLines(
  lines: ReadonlyArray<string>,
): ReadonlyArray<ReviewRenderableLineRow> {
  return lines.map((content, index) => ({
    kind: "line",
    id: sourceLineRowId(index),
    change: "context",
    oldLineNumber: index + 1,
    newLineNumber: index + 1,
    oldPosition: index + 1,
    newPosition: index + 1,
    content,
    additionTokenIndex: null,
    deletionTokenIndex: null,
    comparison: null,
  }));
}

/**
 * apps/mobile's SourceFileSurface: a text file as numbered, highlighted lines in the native diff
 * view (every line unchanged), so long files scroll and highlight only what is on screen.
 */
export function SourceView(props: {
  readonly path: string;
  readonly contents: string;
  readonly wordWrap: boolean;
  /** Shown above the first line, e.g. that only part of the file loaded. */
  readonly notice?: string;
  /** A 1-based line to open at and draw selected, like apps/mobile's linked line. */
  readonly initialLine?: number;
  readonly selectedRowIds?: ReadonlyArray<string>;
  readonly onPressLine?: (rowId: string, gesture: "tap" | "longPress") => void;
  readonly extraBottomInset?: number;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
}) {
  const { path, contents, notice, initialLine, selectedRowIds, onPressLine } = props;
  const [contentsState, setContentsState] = useState<SourceContentsRevision>(() => ({
    contents,
    revision: 0,
  }));
  const nextContentsState = advanceSourceContentsRevision(contentsState, contents);
  if (nextContentsState !== contentsState) {
    setContentsState(nextContentsState);
  }
  const lines = useMemo(() => splitSourceFileLines(contents), [contents]);
  const data = useMemo((): NativeReviewDiffData => {
    const rows: NativeReviewDiffRow[] = lines.map((line, index) => ({
      kind: "line",
      id: sourceLineRowId(index),
      fileId: SOURCE_FILE_ID,
      content: line.replace(/\t/g, "    "),
      change: "context",
      newLineNumber: index + 1,
    }));
    if (notice !== undefined) {
      rows.unshift({ kind: "notice", id: "source-notice", text: notice, tone: "warning" });
    }
    const source = { oldContents: contents, newContents: contents };
    return {
      rows,
      files: [
        {
          id: SOURCE_FILE_ID,
          path,
          language: resolveHighlightLanguage({ path }),
          additions: 0,
          deletions: 0,
          loadContents: () => Promise.resolve(source),
        },
      ],
      commentTargetsByRowId: new Map(),
      rowIdByCommentLineId: new Map(),
      additions: 0,
      deletions: 0,
    };
  }, [path, contents, lines, notice]);
  const targetIndex =
    initialLine !== undefined && initialLine > 0
      ? Math.min(Math.floor(initialLine) - 1, Math.max(0, lines.length - 1))
      : null;
  const effectiveSelectedRowIds =
    selectedRowIds && selectedRowIds.length > 0
      ? selectedRowIds
      : targetIndex === null
        ? undefined
        : [sourceLineRowId(targetIndex)];
  return (
    <ReviewDiffView
      data={data}
      source
      contentResetKey={sourceContentResetKey(path, contents)}
      tokensKey={String(nextContentsState.revision)}
      collapsedFileIds={[]}
      viewedFileIds={[]}
      {...(targetIndex === null
        ? {}
        : {
            initialRowIndex: targetIndex + (notice === undefined ? 0 : 1),
          })}
      {...(effectiveSelectedRowIds === undefined
        ? {}
        : { selectedRowIds: effectiveSelectedRowIds })}
      {...(onPressLine === undefined ? {} : { onPressLine })}
      wordWrap={props.wordWrap}
      {...(props.extraBottomInset === undefined
        ? {}
        : { extraBottomInset: props.extraBottomInset })}
      {...(props.refreshing === undefined ? {} : { refreshing: props.refreshing })}
      {...(props.onRefresh === undefined ? {} : { onPullToRefresh: props.onRefresh })}
    />
  );
}
