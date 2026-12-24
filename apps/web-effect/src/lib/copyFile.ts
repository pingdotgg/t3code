import { fileBasename, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import { msg, type M } from "gt-i18n";

import * as ThreadApi from "../services/ThreadApi.ts";
import * as Toast from "../ui/Toast.ts";
import { DesktopBridgeRef } from "./desktop.ts";

/** A workspace file, or media whose URL the page already holds (a desktop fetch reads it). */
export const CopyFileSource = Schema.Union([
  Schema.TaggedStruct("Workspace", { cwd: Schema.String, path: Schema.String }),
  Schema.TaggedStruct("Url", {
    url: Schema.String,
    path: Schema.NullOr(Schema.String),
    name: Schema.String,
  }),
]);
export type CopyFileSource = typeof CopyFileSource.Type;

export const CopyFileOutcome = Schema.Union([
  Schema.TaggedStruct("Copied", { name: Schema.String }),
  /** A desktop result such as "write-failed", a request's own text, or null for none. */
  Schema.TaggedStruct("Failed", { failure: Schema.NullOr(Schema.String) }),
  /** A newer copy took the clipboard; its toast is the one shown. */
  Schema.TaggedStruct("Superseded", {}),
]);
export type CopyFileOutcome = typeof CopyFileOutcome.Type;

/** apps/web's copyFileToClipboard: desktop puts the file itself on the OS clipboard. */
export class CopyFile extends Command.Service<CopyFile>()("t3/CopyFile", {
  args: { environmentId: Schema.NullOr(Schema.String), source: CopyFileSource },
  success: CopyFileOutcome,
  // A newer copy takes the clipboard; desktop answers the older one "superseded".
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ environmentId, source }) =>
        Effect.gen(function* () {
          const bridge = yield* DesktopBridgeRef;
          const file =
            source._tag === "Url"
              ? { url: source.url, path: source.path, name: source.name }
              : yield* api
                  .absoluteAssetUrl({
                    _tag: "draft-workspace-file",
                    cwd: source.cwd,
                    path: source.path,
                    disposition: "attachment",
                  })
                  .pipe(
                    Effect.mapError((error) => ThreadApi.threadApiErrorText(error)),
                    Effect.map((url) => {
                      const path = resolveWorkspaceFilePath(source.path, source.cwd);
                      return { url, path, name: fileBasename(path) };
                    }),
                  );
          const result = yield* Effect.tryPromise({
            try: async () =>
              (await bridge?.copyFile?.({ environmentId, ...file })) ?? "clipboard-failed",
            catch: () => null,
          });
          return result === "copied"
            ? { _tag: "Copied" as const, name: file.name }
            : result === "superseded"
              ? { _tag: "Superseded" as const }
              : { _tag: "Failed" as const, failure: result };
        }).pipe(Effect.catch((failure) => Effect.succeed({ _tag: "Failed" as const, failure })));
    }),
  );
}

const COPY_FILE_TOAST = "file-copy";

/** The toast a copy shows while the desktop fetches the file. */
export const copyFileStartedToast = (m: M) =>
  Toast.add({ id: COPY_FILE_TOAST, variant: "loading", title: m(msg("Copying file…")) });

/** apps/web's copy failure texts, by desktop's result; any other text is the request's own. */
const copyFileFailure = (m: M, failure: string | null) => {
  switch (failure) {
    case "web-page":
      return m(msg("This link returned a web page instead of media. Open the original URL."));
    case "write-failed":
      return m(msg("The file could not be saved on this computer. Check its free disk space."));
    case "fetch-failed":
      return m(msg("The file could not be fetched. Check the connection and try again."));
    case null:
    case "clipboard-failed":
      return m(msg("Please try again."));
    default:
      return failure;
  }
};

/** What the copy's toast becomes once it settles; null leaves it to the newer copy. */
export const copyFileOutcomeToast = (m: M, outcome: CopyFileOutcome) => {
  switch (outcome._tag) {
    case "Copied":
      return Toast.add({
        id: COPY_FILE_TOAST,
        variant: "success",
        title: m(msg("File copied")),
        description: outcome.name,
      });
    case "Failed":
      return Toast.add({
        id: COPY_FILE_TOAST,
        variant: "error",
        title: m(msg("Could not copy file")),
        description: copyFileFailure(m, outcome.failure),
      });
    case "Superseded":
      return null;
  }
};
