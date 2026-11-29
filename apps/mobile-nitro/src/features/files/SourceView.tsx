import { useMemo } from "react";

import { resolveHighlightLanguage } from "../../lib/highlightLanguage.ts";
import type { NativeReviewDiffData } from "../review/nativeReviewDiffAdapter.ts";
import type { NativeReviewDiffRow } from "../review/nativeReviewDiffTypes.ts";
import { ReviewDiffView } from "../review/ReviewDiffView.tsx";

const SOURCE_FILE_ID = "source-file";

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
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
}) {
  const { path, contents, notice } = props;
  const data = useMemo((): NativeReviewDiffData => {
    const lines = contents.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const rows: NativeReviewDiffRow[] = lines.map((line, index) => ({
      kind: "line",
      id: `source-line:${index}`,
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
  }, [path, contents, notice]);
  return (
    <ReviewDiffView
      data={data}
      source
      contentResetKey={`source:${path}:${contents.length}`}
      collapsedFileIds={[]}
      viewedFileIds={[]}
      wordWrap={props.wordWrap}
      {...(props.refreshing === undefined ? {} : { refreshing: props.refreshing })}
      {...(props.onRefresh === undefined ? {} : { onPullToRefresh: props.onRefresh })}
    />
  );
}
