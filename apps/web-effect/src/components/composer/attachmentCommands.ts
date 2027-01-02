import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "@t3tools/client-runtime/state/environmentHttpAuth";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentRequestInvalidError } from "@t3tools/contracts/environmentHttp";
import { FileContextRecord, ImageContextRecord } from "@t3tools/contracts/composerContext";
import { type OrchestrationV2ThreadTranscript } from "@t3tools/contracts/orchestrationV2";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { decodeUndeclaredUtf8Html } from "@t3tools/client-runtime/file-preview";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { isSvgAttachment } from "@t3tools/shared/image";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DesktopBridgeRef } from "../../lib/desktop.ts";
import * as Environments from "../../services/Environments.ts";
import * as LinkedEnvironments from "../../services/LinkedEnvironments.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { ImageLightbox, LightboxGallery } from "../../ui/ImageLightbox.ts";
import { environmentRouter } from "../../queries/environment.ts";
import { folderDropTarget } from "../desktop/drag/composerFolderDrop.ts";
import { ComposerMessage } from "./composerState.ts";
import { ThreadMention } from "../../domain/composer/composerSchemas.ts";

/**
 * apps/web's localFileUrl: a staged SVG previews from a data: URL, whose origin is opaque, and any
 * other file from an object URL. None when the file can't be read. Browsers read a page that
 * declares no encoding as Windows-1252, so undeclared UTF-8 HTML is labeled.
 */
export const localPreviewUrl = (file: File) =>
  isSvgAttachment({ name: file.name, mimeType: file.type })
    ? HtmlFiles.readAsDataUrl(new Blob([file], { type: "image/svg+xml" })).pipe(Effect.option)
    : Effect.gen(function* () {
        if (typeof URL.createObjectURL !== "function") return Option.none<string>();
        const utf8 =
          filePreviewKind({ name: file.name, mimeType: file.type }) === "html" &&
          (yield* HtmlFiles.readAsBytes(file).pipe(
            Effect.map((bytes) => decodeUndeclaredUtf8Html(new Uint8Array(bytes)) !== null),
            Effect.orElseSucceed(() => false),
          ));
        return Option.some(
          URL.createObjectURL(utf8 ? file.slice(0, file.size, "text/html;charset=utf-8") : file),
        );
      });

/** A URL for a staged file, to preview or play it before it is sent. */
export const MakeLocalPreview = Command.make(
  "t3/ComposerMakeLocalPreview",
  { args: { id: Schema.String, file: Schema.instanceOf(File), open: Schema.Boolean } },
  ({ id, file, open }) =>
    localPreviewUrl(file).pipe(
      Effect.map(
        Option.match({
          onNone: () => Component.noop,
          onSome: (url) => ComposerMessage.ReceivedLocalPreview({ id, url, open }),
        }),
      ),
    ),
);

/** apps/web's full-size draft images: the ones known only by thumbnail open from the server. */
export class ShowUploadedDraftImages extends Command.Service<ShowUploadedDraftImages>()(
  "t3/ComposerShowUploadedDraftImages",
  {
    args: {
      ...LightboxGallery.fields,
      uploaded: Schema.Array(Schema.Struct({ index: Schema.Number, attachmentId: Schema.String })),
    },
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* Effect.serviceOption(ThreadApi.ThreadApi);
      const lightbox = yield* Effect.serviceOption(ImageLightbox);
      return ({ items, index, uploaded }) =>
        Effect.gen(function* () {
          if (Option.isNone(lightbox)) return;
          const full = new Map<number, string>();
          if (Option.isSome(api)) {
            yield* Effect.forEach(
              uploaded,
              (image) => {
                const item = items[image.index];
                return item === undefined
                  ? Effect.void
                  : api.value
                      .assetUrl({
                        _tag: "attachment",
                        attachmentId: image.attachmentId,
                        fileName: item.name,
                        mimeType: item.edit?.mimeType ?? "image/png",
                      })
                      .pipe(
                        Effect.map((url) => void full.set(image.index, url)),
                        // The thumbnail stays when the server can't hand the image out.
                        Effect.ignore,
                      );
              },
              { concurrency: "unbounded", discard: true },
            );
          }
          yield* lightbox.value.show({
            items: items.map((item, position) => {
              const src = full.get(position);
              return src === undefined ? item : { ...item, src };
            }),
            index,
          });
        });
    }),
  );
}

/** An uploaded video without a local copy, played in the lightbox through its asset URL. */
export class PlayUploadedVideo extends Command.Service<PlayUploadedVideo>()(
  "t3/ComposerPlayUploadedVideo",
  {
    args: {
      attachmentId: Schema.String,
      name: Schema.String,
      mimeType: Schema.String,
      /** False only fetches the URL, as a voice note chip plays it in place. */
      open: Schema.optional(Schema.Boolean),
    },
    success: Schema.Union([ComposerMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* Effect.serviceOption(ThreadApi.ThreadApi);
      return ({ attachmentId, name, mimeType, open = true }) =>
        Option.isNone(api)
          ? Effect.succeed(Component.noop)
          : api.value.assetUrl({ _tag: "attachment", attachmentId, fileName: name, mimeType }).pipe(
              Effect.match({
                onSuccess: (url) =>
                  ComposerMessage.ReceivedLocalPreview({ id: attachmentId, url, open }),
                // apps/web's voice chip reads Unavailable as soon as its URL can't be minted.
                onFailure: () =>
                  open ? Component.noop : ComposerMessage.FailedVoicePreview({ id: attachmentId }),
              }),
            );
    }),
  );
}

/**
 * apps/web's canPickLocalFolder: the desktop's folder picker returns a path on this computer, so it
 * is offered under the dropped folders' rule, and never while the local environment is off.
 */
export class CheckFolderPicking extends Command.Service<CheckFolderPicking>()(
  "t3/ComposerCheckFolderPicking",
  { args: { environmentId: EnvironmentId }, success: ComposerMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Effect.serviceOption(Environments.Environments);
      return ({ environmentId }) =>
        Effect.gen(function* () {
          const bridge = yield* DesktopBridgeRef;
          if (
            bridge?.pickFolder === undefined ||
            bridge.getLocalEnvironmentEnabled() === false ||
            Option.isNone(environments)
          ) {
            return ComposerMessage.ReceivedFolderPickable({ pickable: false });
          }
          const target = yield* folderDropTarget(environments.value, environmentId);
          return ComposerMessage.ReceivedFolderPickable({ pickable: target !== "remote" });
        });
    }),
  );
}

/** apps/web's pickComposerFolder: the picked folder goes into the prompt as `@path`. */
export class PickComposerFolder extends Command.Service<PickComposerFolder>()(
  "t3/ComposerPickFolder",
  {
    args: { environmentId: EnvironmentId, cwd: Schema.String },
    success: Schema.Union([ComposerMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Effect.serviceOption(Environments.Environments);
      return ({ environmentId, cwd }) =>
        Effect.gen(function* () {
          const bridge = yield* DesktopBridgeRef;
          if (bridge === undefined || Option.isNone(environments)) return Component.noop;
          const target = yield* folderDropTarget(environments.value, environmentId);
          if (target === "remote") return Component.noop;
          // The thread's folder is a backend path; it names a folder here only without WSL.
          const initialPath = target === "local" && cwd.length > 0 ? cwd : null;
          const picked = yield* Effect.tryPromise({
            try: () => bridge.pickFolder(initialPath === null ? undefined : { initialPath }),
            catch: () => "picker-failed" as const,
          }).pipe(Effect.option);
          if (Option.isNone(picked)) return ComposerMessage.FailedFolderPicker();
          const path = picked.value;
          if (path === null) return Component.noop;
          const backendPath =
            target === "local"
              ? path
              : yield* Effect.tryPromise({
                  try: () => bridge.toLocalBackendPath(target.wslBackendId, path),
                  catch: () => null,
                }).pipe(Effect.orElseSucceed(() => null));
          return backendPath === null
            ? ComposerMessage.ResolvedDrop({ files: [], mentions: [], errors: [] })
            : ComposerMessage.ResolvedDrop({
                files: [],
                mentions: [serializeComposerFileLink(backendPath)],
                errors: [],
              });
        });
    }),
  );
}

/**
 * apps/web's local path fallback: in full access, a file too large (or of a kind the server cannot
 * take) goes into the prompt as its path on this computer, when the server reads this disk. A file
 * past the usual cap that a direct route could upload (`uploads`) takes its path only where the
 * server is known to share this disk, and uploads otherwise.
 */
export class ResolveLocalFilePaths extends Command.Service<ResolveLocalFilePaths>()(
  "t3/ComposerResolveLocalFilePaths",
  {
    args: {
      environmentId: EnvironmentId,
      files: Schema.Array(Schema.instanceOf(File)),
      errors: Schema.Array(Schema.String),
      uploads: Schema.Array(Schema.Boolean),
      /** Each file's path on this computer when known already, such as a saved recording's. */
      paths: Schema.Array(Schema.NullOr(Schema.String)),
      /** For each file, how many attachments were ahead of it in the draft when it was picked. */
      earlier: Schema.Array(Schema.Number),
    },
    success: ComposerMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Effect.serviceOption(Environments.Environments);
      return ({ environmentId, files, errors, uploads, paths, earlier }) =>
        Effect.gen(function* () {
          const bridge = yield* DesktopBridgeRef;
          const upload = (keep: (index: number) => boolean) =>
            files.flatMap((file, index) =>
              keep(index) ? [{ file, earlier: earlier[index] ?? 0 }] : [],
            );
          const uploadable = upload((index) => uploads[index] === true);
          const failed = ComposerMessage.ResolvedLocalFilePaths({
            paths: [],
            errors: errors.filter((_, index) => uploads[index] !== true).slice(-1),
            uploads: uploadable,
          });
          if (bridge === undefined || Option.isNone(environments)) return failed;
          const target = yield* folderDropTarget(environments.value, environmentId);
          if (target === "remote") return failed;
          const sharesDisk =
            (yield* folderDropTarget(environments.value, environmentId, false)) !== "remote";
          const resolved = yield* Effect.forEach(files, (file, index) => {
            if (uploads[index] === true && !sharesDisk) return Effect.succeed(null);
            const path = paths[index] ?? bridge.getPathForFile(file);
            if (typeof path !== "string" || path.length === 0) return Effect.succeed(null);
            return target === "local"
              ? Effect.succeed(path)
              : Effect.tryPromise({
                  try: () => bridge.toLocalBackendPath(target.wslBackendId, path),
                  catch: () => null,
                }).pipe(
                  Effect.map((converted) =>
                    typeof converted === "string" && converted.length > 0 ? converted : null,
                  ),
                  Effect.orElseSucceed(() => null),
                );
          });
          // A path that could not be used leaves a file that can upload to upload.
          const lastFailed = errors
            .filter((_, index) => resolved[index] === null && uploads[index] !== true)
            .at(-1);
          return ComposerMessage.ResolvedLocalFilePaths({
            paths: resolved.flatMap((path) => (path === null ? [] : [path])),
            errors: lastFailed === undefined ? [] : [lastFailed],
            uploads: upload((index) => resolved[index] === null && uploads[index] === true),
          });
        });
    }),
  );
}

/** apps/web's threadContextAttachment: another machine's thread as a JSONL transcript file. */
export function threadContextAttachment(
  environmentId: EnvironmentId,
  transcript: OrchestrationV2ThreadTranscript,
): File {
  const updatedAt = DateTime.formatIso(transcript.updatedAt);
  const name = toKindScopedComposerContextId(
    "thread",
    `${environmentId}:${transcript.threadId}:${updatedAt}`,
  );
  const sanitized = transcript.title.replace(/[^\p{L}\p{M}\p{N}._ -]/gu, "_");
  const title = sanitized.slice(0, splitsSurrogatePair(sanitized, 64) ? 63 : 64) || "Thread";
  return new File(
    [
      threadTranscriptHeader(environmentId, transcript),
      ...transcript.items.map((row) => `${JSON.stringify(row)}\n`),
    ],
    `${title}-${name.slice(-16)}.jsonl`,
    { type: "application/x-ndjson" },
  );
}

const isRequestInvalid = Schema.is(EnvironmentRequestInvalidError);

/**
 * apps/web's thread drop on the composer: a thread on this machine or a linked one is added as a
 * mention, since the agent reads it itself; any other machine's is left to `ImportDroppedThread`.
 */
export class ResolveDroppedThreads extends Command.Service<ResolveDroppedThreads>()(
  "t3/ComposerResolveDroppedThreads",
  {
    args: { environmentId: EnvironmentId, threads: Schema.Array(ScopedThreadRef) },
    success: ComposerMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      const linkedEnvironments = yield* Effect.serviceOption(LinkedEnvironments.LinkedEnvironments);
      const titleOf = (ref: ScopedThreadRef) =>
        Option.isNone(shells)
          ? Effect.succeed(null)
          : Stream.runHead(shells.value.changes(ref.environmentId)).pipe(
              Effect.map((state) =>
                Option.match(
                  Option.flatMap(state, (value) => value.snapshot),
                  {
                    onNone: () => null,
                    onSome: (snapshot) =>
                      snapshot.threads.find((thread) => thread.id === ref.threadId)?.title ?? null,
                  },
                ),
              ),
            );
      return ({ environmentId, threads }) =>
        Effect.gen(function* () {
          const linked =
            threads.some((ref) => ref.environmentId !== environmentId) &&
            Option.isSome(linkedEnvironments)
              ? yield* linkedEnvironments.value.names(environmentId)
              : new Map<EnvironmentId, string>();
          const mentions: Array<ThreadMention> = [];
          const imports: Array<ScopedThreadRef> = [];
          for (const ref of threads) {
            if (ref.environmentId !== environmentId && !linked.has(ref.environmentId)) {
              imports.push(ref);
              continue;
            }
            const title = yield* titleOf(ref);
            if (title === null) continue;
            mentions.push({
              threadId: ref.threadId,
              title,
              ...(ref.environmentId === environmentId ? {} : { environmentId: ref.environmentId }),
            });
          }
          return ComposerMessage.ResolvedDroppedThreads({ mentions, imports });
        });
    }),
  );
}

/** apps/web's importDroppedThread: another machine's thread, as its transcript file. */
export class ImportDroppedThread extends Command.Service<ImportDroppedThread>()(
  "t3/ComposerImportDroppedThread",
  {
    args: { thread: ScopedThreadRef, toastId: Schema.String },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
      return ({ thread: ref, toastId }) =>
        (Option.isNone(registry)
          ? Effect.fail("unreadable" as const)
          : registry.value
              .run(
                ref.environmentId,
                executeConnectedEnvironmentHttpRequest({
                  group: "orchestration",
                  method: "GET",
                  url: (urls) => urls.threadTranscript({ params: { threadId: ref.threadId } }),
                  timeoutMs: 60_000,
                  request: ({ client, headers }) =>
                    client.threadTranscript({
                      params: { threadId: ref.threadId },
                      headers: withOrchestrationProtocolHeader(headers),
                    }),
                }),
              )
              .pipe(
                Effect.provide(FetchHttpClient.layer),
                Effect.mapError((error) =>
                  isRequestInvalid(error) && error.reason === "thread_transcript_too_large"
                    ? ("too-large" as const)
                    : ("unreadable" as const),
                ),
              )
        ).pipe(
          Effect.match({
            onSuccess: (transcript) =>
              ComposerMessage.ImportedDroppedThread({
                toastId,
                file: threadContextAttachment(ref.environmentId, transcript),
                failure: null,
              }),
            onFailure: (failure) =>
              ComposerMessage.ImportedDroppedThread({ toastId, file: null, failure }),
          }),
        );
    }),
  );
}

/** Whether every machine `environments` names is one this environment links to. */
export class CheckStashThreadMentions extends Command.Service<CheckStashThreadMentions>()(
  "t3/ComposerCheckStashThreadMentions",
  {
    args: {
      id: Schema.String,
      environmentId: EnvironmentId,
      environments: Schema.Array(EnvironmentId),
    },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const linkedEnvironments = yield* Effect.serviceOption(LinkedEnvironments.LinkedEnvironments);
      return ({ id, environmentId, environments }) =>
        Effect.gen(function* () {
          const linked = Option.isSome(linkedEnvironments)
            ? yield* linkedEnvironments.value.names(environmentId)
            : new Map<EnvironmentId, string>();
          return ComposerMessage.RestoredStash({
            id,
            mentionsReadable: environments.every((environment) => linked.has(environment)),
          });
        });
    }),
  );
}

/**
 * A context paste's fresh record ids, as apps/web mints them, and, when it names threads on other
 * machines, the machines this one links to, whose threads its agent can read.
 */
export class PreparePastedContext extends Command.Service<PreparePastedContext>()(
  "t3/ComposerPreparePastedContext",
  {
    args: {
      environmentId: EnvironmentId,
      text: Schema.String,
      context: ComposerContextClipboardFragment,
      selection: Schema.Struct({ start: Schema.Number, end: Schema.Number }),
      draft: Schema.String,
      readLinks: Schema.Boolean,
    },
    success: ComposerMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const linkedEnvironments = yield* Effect.serviceOption(LinkedEnvironments.LinkedEnvironments);
      return ({ environmentId, readLinks, ...paste }) =>
        Effect.gen(function* () {
          const linked =
            readLinks && Option.isSome(linkedEnvironments)
              ? [...(yield* linkedEnvironments.value.names(environmentId)).keys()]
              : [];
          const ids = paste.context.records.map(() => SecureRandom.uuidV4Unsafe());
          return ComposerMessage.PreparedPastedContext({ ...paste, ids, linked });
        });
    }),
  );
}

const PastedAttachmentRecord = Schema.Union([ImageContextRecord, FileContextRecord]);

/**
 * apps/web's importAttachmentRecord: a pasted image or file is read from the machine it was
 * copied on, to attach again here under its chip.
 */
export class ImportPastedAttachment extends Command.Service<ImportPastedAttachment>()(
  "t3/ComposerImportPastedAttachment",
  {
    args: {
      sourceEnvironmentId: EnvironmentId,
      record: PastedAttachmentRecord,
      contextId: Schema.String,
      annotation: Schema.NullOr(Schema.String),
    },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi.ThreadApi>();
      const client = yield* HttpClient.HttpClient;
      return ({ sourceEnvironmentId, record, contextId, annotation }) => {
        const failed = (reason: "disconnected" | "unreachable" | "unavailable" | "download") =>
          ComposerMessage.FailedPastedAttachment({ contextId, name: record.name, reason });
        return route
          .effect(
            sourceEnvironmentId,
            Effect.flatMap(ThreadApi.ThreadApi, (api) =>
              api.absoluteAssetUrl({
                _tag: "attachment",
                attachmentId: record.attachmentId,
                fileName: record.name,
                mimeType: record.mimeType,
              }),
            ),
          )
          .pipe(
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.succeed(
                  failed(
                    error._tag === "EnvironmentNotConnectedError" ||
                      error._tag === "EnvironmentNotRegisteredError"
                      ? "disconnected"
                      : error._tag === "RpcUnavailableError" ||
                          Environments.isClientError(error.cause)
                        ? "unreachable"
                        : "unavailable",
                  ),
                ),
              onSuccess: (url) =>
                client.get(url).pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap((response) => response.arrayBuffer),
                  Effect.timeoutOrElse({
                    duration: "60 seconds",
                    orElse: () => Effect.fail("timed-out" as const),
                  }),
                  Effect.match({
                    onSuccess: (bytes) =>
                      ComposerMessage.ReceivedPastedAttachment({
                        contextId,
                        annotation,
                        file: new File([bytes], record.name, { type: record.mimeType }),
                      }),
                    onFailure: () => failed("download"),
                  }),
                ),
            }),
          );
      };
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
