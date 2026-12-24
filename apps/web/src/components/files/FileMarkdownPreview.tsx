import { useState } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import ChatMarkdown from "~/components/ChatMarkdown";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import type { MarkdownPiece } from "./markdownPieces";

/** The folder a Markdown file's relative links and images resolve from. */
export function fileMarkdownBaseDir(cwd: string, relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const lastSeparator = isWindowsAbsolutePath(cwd)
    ? Math.max(slash, relativePath.lastIndexOf("\\"))
    : slash;
  return lastSeparator >= 0
    ? resolvePathLinkTarget(relativePath.slice(0, lastSeparator + 1), cwd)
    : cwd;
}

/** One piece of a Markdown file; task offsets are file offsets. */
export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly piece: MarkdownPiece;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { piece, onTaskListChange } = props;
  // Every edit parses the whole file again. Keeping a tree that came out the same leaves the
  // piece's DOM alone, and with it the reader's selection.
  const [tree, setTree] = useState(piece.tree);
  if (tree !== piece.tree && JSON.stringify(tree) !== JSON.stringify(piece.tree)) {
    setTree(piece.tree);
  }

  return (
    <ChatMarkdown
      text={piece.source}
      tree={tree}
      cwd={props.cwd}
      imageBaseDir={fileMarkdownBaseDir(props.cwd, props.relativePath)}
      threadRef={props.threadRef}
      workspaceMutationId={props.workspaceMutationId}
      className="mx-auto max-w-4xl px-6"
      onTaskListChange={
        onTaskListChange &&
        (({ markerOffset, checked }) =>
          onTaskListChange({ markerOffset: piece.start + markerOffset, checked }))
      }
    />
  );
}
