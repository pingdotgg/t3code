import { Command, Component } from "effect/ui";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "@t3tools/client-runtime/state/environmentHttpAuth";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  EnvironmentRequestInvalidError,
  type OrchestrationV2ThreadTranscript,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { desktopBridge } from "../../lib/desktop.ts";
import * as Environments from "../../services/Environments.ts";
import * as LinkedEnvironments from "../../services/LinkedEnvironments.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { folderDropTarget } from "../desktop/drag/composerFolderDrop.ts";
import { ComposerMessage } from "./composerState.ts";
import { ThreadMention } from "../../domain/composer/composerSchemas.ts";

/** An object URL for a staged file, to preview or play it before it is sent. */
export const MakeLocalPreview = Command.make(
  "t3/ComposerMakeLocalPreview",
  { args: { id: Schema.String, file: Schema.instanceOf(File), open: Schema.Boolean } },
  ({ id, file, open }) =>
    Effect.sync(() =>
      typeof URL.createObjectURL === "function"
        ? ComposerMessage.ReceivedLocalPreview({ id, url: URL.createObjectURL(file), open })
        : Component.noop,
    ),
);

/** An uploaded video without a local copy, played in the lightbox through its asset URL. */
export class PlayUploadedVideo extends Command.Service<PlayUploadedVideo>()(
  "t3/ComposerPlayUploadedVideo",
  {
    args: { attachmentId: Schema.String, name: Schema.String, mimeType: Schema.String },
    success: Schema.Union([ComposerMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* Effect.serviceOption(ThreadApi.ThreadApi);
      return ({ attachmentId, name, mimeType }) =>
        Option.isNone(api)
          ? Effect.succeed(Component.noop)
          : api.value.assetUrl({ _tag: "attachment", attachmentId, fileName: name, mimeType }).pipe(
              Effect.match({
                onSuccess: (url) =>
                  ComposerMessage.ReceivedLocalPreview({ id: attachmentId, url, open: true }),
                onFailure: () => Component.noop,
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
          const bridge = desktopBridge;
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
          const bridge = desktopBridge;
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
  const sanitized = transcript.title.replace(/[^\p{L}\p{N}._ -]/gu, "_");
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
