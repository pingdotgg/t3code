import * as Command from "effect/ui/Command";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { EditorId } from "@t3tools/contracts/editor";
import { joinPath } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { msg, part, plural } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import * as Toast from "../../ui/Toast.ts";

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
          path: workspaceHostPath(cwd, relativePath),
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

/** apps/web's "Copy path": the workspace file's host path, in the workspace's separators. */
export const workspaceHostPath = (cwd: string, relativePath: string) =>
  isWindowsAbsolutePath(cwd)
    ? joinPath(cwd.replaceAll("/", "\\"), relativePath, "\\")
    : joinPath(cwd, relativePath, "/");

/** apps/web's tree "Download": saves a workspace file through its attachment URL. */
export class DownloadWorkspaceFile extends Command.Service<DownloadWorkspaceFile>()(
  "t3/files/DownloadWorkspaceFile",
  {
    args: { cwd: Schema.String, relativePaths: Schema.Array(Schema.String) },
    /** The names that did not download, and why the first of them failed. */
    success: Schema.Struct({ failed: Schema.Array(Schema.String), message: Schema.String }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      const http = yield* HttpClient.HttpClient;
      const downloadOne = (cwd: string, relativePath: string) =>
        files.createFileUrl({ threadId: null, cwd, relativePath, download: true }).pipe(
          Effect.flatMap((url) =>
            http.get(url).pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap((response) => response.arrayBuffer),
              Effect.mapError(
                (cause) =>
                  new FilesApi.FilesRequestError({
                    operation: "createFileUrl",
                    target: relativePath,
                    cause,
                  }),
              ),
            ),
          ),
          Effect.flatMap((bytes) =>
            HtmlFiles.download(new File([bytes], fileBaseName(relativePath))),
          ),
        );
      // apps/web: every selected file downloads, and the failures are told together.
      return Effect.fn("DownloadWorkspaceFile")(function* ({ cwd, relativePaths }) {
        const failed: Array<string> = [];
        let message = "";
        for (const [index, relativePath] of relativePaths.entries()) {
          // Browsers drop downloads that start back to back.
          if (index > 0) yield* Effect.sleep("100 millis");
          const error = yield* downloadOne(cwd, relativePath).pipe(Effect.flip, Effect.option);
          if (Option.isSome(error)) {
            if (failed.length === 0) message = FilesApi.filesErrorText(error.value);
            failed.push(fileBaseName(relativePath));
          }
        }
        return { failed, message };
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** apps/web's useFileDownload toast: one per download, whichever control started it. */
export const DOWNLOAD_TOAST = "file-tree-download";

export const downloadToast = (locale: string, count: number) => {
  const m = messagesFor(locale);
  return Toast.add({
    id: DOWNLOAD_TOAST,
    variant: "loading",
    title:
      count > 1
        ? m(
            msg`${plural({ count }, { one: part`Downloading ${{ count }} file…`, other: part`Downloading ${{ count }} files…` })}`,
          )
        : m(msg("Downloading file…")),
  });
};

/** Same id as the pending toast: the error takes its place, or shows again if it was dismissed. */
export const downloadFailedToast = (
  locale: string,
  message: string,
  failed: ReadonlyArray<string>,
) => {
  const m = messagesFor(locale);
  const names = failed.slice(0, 3).join(", ") + (failed.length > 3 ? "…" : "");
  return Toast.add({
    id: DOWNLOAD_TOAST,
    variant: "error",
    title:
      failed.length > 0
        ? m(msg`Could not download ${{ name: names }}`)
        : m(msg("Could not download file")),
    description: message.length > 0 ? message : m(msg("Please try again.")),
  });
};
