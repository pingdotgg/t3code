import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Copy, Download } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { writeClipboardText } from "../../lib/clipboardText.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import { Icons } from "../Icons.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { LucideIcon, Toast } from "../../ui/index.ts";

// apps/web's useFileDownload, WorkspacePdfSaveAction and LargeFileActions: the file is fetched
// from an attachment URL and saved as a Blob, so desktop's app scheme never navigates away.

/** A save or copy that failed: the server's reason, or null when the download itself failed. */
export class FileActionError extends Schema.TaggedError<FileActionError>()("FileActionError", {
  reason: Schema.NullOr(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

const FileRef = {
  /** Null for a draft's workspace, before the thread exists. */
  threadId: Schema.NullOr(ThreadId),
  cwd: Schema.String,
  relativePath: Schema.String,
};

const fileName = (path: string) => path.split(/[\\/]/).at(-1) || path;

const fetchFile = (client: HttpClient.HttpClient, url: string) =>
  client.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.mapError((cause) => new FileActionError({ reason: null, cause })),
  );

/** Mints the file's download URL, fetches it, and hands the browser the bytes to save. */
export class SaveFile extends Command.Service<SaveFile>()("t3/files/SaveFile", {
  args: FileRef,
  success: Schema.Void,
  error: FileActionError,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      const client = yield* HttpClient.HttpClient;
      return ({ threadId, cwd, relativePath }) =>
        Effect.gen(function* () {
          const url = yield* files
            .createFileUrl({ threadId, cwd, relativePath, download: true })
            .pipe(
              Effect.mapError(
                (error) => new FileActionError({ reason: FilesApi.filesErrorText(error) }),
              ),
            );
          const response = yield* fetchFile(client, url);
          const bytes = yield* response.arrayBuffer.pipe(
            Effect.mapError((cause) => new FileActionError({ reason: null, cause })),
          );
          yield* HtmlFiles.download(new File([bytes], fileName(relativePath)));
        });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** Copies a file too large for the 1 MB read: its whole text, read again from `url`. */
export class CopyFileText extends Command.Service<CopyFileText>()("t3/files/CopyFileText", {
  args: { url: Schema.String },
  success: Schema.Void,
  error: FileActionError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return ({ url }) =>
        fetchFile(client, url).pipe(
          Effect.flatMap((response) => response.text),
          Effect.mapError((cause) => new FileActionError({ reason: null, cause })),
          Effect.flatMap((text) =>
            Effect.tryPromise({
              try: () => writeClipboardText(text),
              catch: (cause) =>
                new FileActionError({
                  reason: cause instanceof Error ? cause.message : null,
                  cause,
                }),
            }),
          ),
        );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

export const FileSaveActionsProps = Schema.Struct({
  ...FileRef,
  /** A large file's download URL: Copy reads the whole file from it. Null offers Save only. */
  copyUrl: Schema.NullOr(Schema.String),
  /** The explorer's selection is saved instead, from the panel's own Save. */
  hideSave: Schema.optional(Schema.Boolean),
});

export const FileSaveActionsMessage = UiSchema.TaggedEnum({
  PressedSave: {},
  SucceededSaveFile: {},
  FailedSaveFile: { reason: Schema.NullOr(Schema.String) },
  PressedCopy: {},
  SucceededCopyFile: {},
  FailedCopyFile: { reason: Schema.NullOr(Schema.String) },
  CompletedWaitBeforeCopyReset: {},
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
const Msg = FileSaveActionsMessage;

const WaitBeforeCopyReset = Command.make(
  "t3/files/WaitBeforeCopyReset",
  { args: {}, mode: "switch" },
  () => Effect.as(Effect.sleep("2 seconds"), Msg.CompletedWaitBeforeCopyReset()),
);

/** The file header's Save file button, and Copy for a file past the 1 MB read. */
export const FileSaveActionsNoDeps = Html.component({
  name: "FileSaveActions",
  props: FileSaveActionsProps,
  model: Schema.Struct({ saving: Schema.Boolean, copied: Schema.Boolean, tooltip: OpenTooltip }),
  message: FileSaveActionsMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ saving: false, copied: false, tooltip: null }),
  update: {
    PressedSave: ($) =>
      $.model.saving
        ? $
        : $.evolve({ saving: true }).run(
            SaveFile.make({
              threadId: $.props.threadId,
              cwd: $.props.cwd,
              relativePath: $.props.relativePath,
            }).pipe(
              Command.match({
                onSuccess: () => Msg.SucceededSaveFile(),
                onFailure: (error) => Msg.FailedSaveFile({ reason: error.reason }),
              }),
            ),
          ),
    SucceededSaveFile: ($) => $.evolve({ saving: false }),
    FailedSaveFile: ($, { reason }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ saving: false }).send(
        Toast.Owner,
        Toast.add({
          id: "file-save",
          variant: "error",
          title: m(msg("Could not save file")),
          description: reason ?? m(msg("The file could not be loaded. Try again.")),
        }),
      );
    },
    PressedCopy: ($) =>
      $.props.copyUrl === null
        ? $
        : $.run(
            CopyFileText.make({ url: $.props.copyUrl }).pipe(
              Command.match({
                onSuccess: () => Msg.SucceededCopyFile(),
                onFailure: (error) => Msg.FailedCopyFile({ reason: error.reason }),
              }),
            ),
          ),
    SucceededCopyFile: ($) => $.evolve({ copied: true }).run(WaitBeforeCopyReset.make({})),
    FailedCopyFile: ($, { reason }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "file-copy",
          variant: "error",
          title: m(msg("Could not read file")),
          description: reason ?? m(msg("Try again.")),
        }),
      );
    },
    CompletedWaitBeforeCopyReset: ($) => $.evolve({ copied: false }),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const tips: Tips<FileSaveActionsMessage> = {
      openId: model.tooltip,
      onOpen: (id) => Msg.RequestedOpenTooltip({ id }),
      onClose: (id) => Msg.RequestedCloseTooltip({ id }),
    };
    const icon = (node: typeof Copy) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    return h.span.class("contents").children(
      h.props.copyUrl === null
        ? null
        : IconButton(h, tips, {
            id: "copy-large",
            label: model.copied ? m(msg("Copied")) : m(msg("Copy contents")),
            onPress: Msg.PressedCopy(),
            children: model.copied ? Icons.check(h, 13) : icon(Copy),
          }),
      h.props.hideSave === true
        ? null
        : IconButton(h, tips, {
            id: "save",
            label: model.saving ? m(msg("Preparing file…")) : m(msg("Save file")),
            onPress: Msg.PressedSave(),
            disabled: model.saving,
            children: icon(Download),
          }),
    );
  },
});
export type FileSaveActionsMessage = typeof FileSaveActionsMessage.Type;

export const FileSaveActions = FileSaveActionsNoDeps.pipe(
  Component.provide(Layer.mergeAll(SaveFile.layer, CopyFileText.layer)),
);
