import { Command } from "@effect/ui";
import { EditorId } from "@t3tools/contracts";
import { joinPath } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as FilesApi from "../../services/FilesApi.ts";

/** Opens a workspace file in an editor (or reveals it in the file manager). */
export class OpenFileInEditor extends Command.Service<OpenFileInEditor>()(
  "t3/files/OpenFileInEditor",
  {
    args: {
      cwd: Schema.String,
      relativePath: Schema.String,
      editor: EditorId,
      line: Schema.Number,
      reveal: Schema.Boolean,
    },
    success: Schema.Void,
    error: FilesApi.FilesRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return ({ cwd, relativePath, editor, line, reveal }) =>
        files.openInEditor({
          // A workspace path starting with `~` is a literal folder there, not the home directory.
          path: joinPath(cwd, relativePath, isWindowsAbsolutePath(cwd) ? "\\" : "/"),
          editor,
          projectRoot: cwd,
          ...(line > 0 ? { line } : {}),
          ...(reveal ? { reveal: true } : {}),
        });
    }),
  );
}

export const absoluteWorkspacePath = (cwd: string, relativePath: string) =>
  cwd.length > 0 ? resolveWorkspaceFilePath(relativePath, cwd) : relativePath;

export const fileBaseName = (path: string) => path.split("/").at(-1) ?? path;

export const isMarkdownPath = (path: string) => /\.(md|mdx|markdown)$/i.test(path);
