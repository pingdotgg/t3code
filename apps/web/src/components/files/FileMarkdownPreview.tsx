import { use, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import ChatMarkdown from "~/components/ChatMarkdown";
import { MarkdownFindContext } from "~/components/chat/markdownFindContext";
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
  /** Without a thread, files load through `environmentId` and links go to `onOpenFile`. */
  readonly threadRef: ScopedThreadRef | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly onOpenFile?: ((path: string, line?: number) => void) | undefined;
  readonly workspaceMutationId: string | null;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { piece, onTaskListChange } = props;
  // Every edit makes the pieces again. Keeping a tree that came out the same leaves the
  // piece's DOM alone, and with it the reader's selection.
  const next = use(MarkdownFindContext) ? piece.findTree : piece.tree;
  const [tree, setTree] = useState(next);
  if (tree !== next && JSON.stringify(tree) !== JSON.stringify(next)) setTree(next);

  return (
    <ChatMarkdown
      text={piece.source}
      tree={tree}
      cwd={props.cwd}
      imageBaseDir={fileMarkdownBaseDir(props.cwd, props.relativePath)}
      threadRef={props.threadRef}
      environmentId={props.threadRef ? undefined : props.environmentId}
      onOpenFile={props.threadRef ? undefined : props.onOpenFile}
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
