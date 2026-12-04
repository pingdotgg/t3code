import { FileDiff } from "@pierre/diffs/react";
import type { FileDiffMetadata } from "@pierre/diffs/types";

import { resolveFileDiffPath, type DiffThemeName } from "../../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";

export function ReviewCommentFileDiffs(props: {
  readonly files: ReadonlyArray<FileDiffMetadata>;
  readonly theme: DiffThemeName;
}) {
  return (
    <DiffWorkerPoolProvider>
      {props.files.map((fileDiff) => (
        <FileDiff
          key={resolveFileDiffPath(fileDiff)}
          fileDiff={fileDiff}
          options={{
            collapsed: false,
            diffStyle: "unified",
            theme: props.theme,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
          }}
        />
      ))}
    </DiffWorkerPoolProvider>
  );
}
