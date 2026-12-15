import type { MoorageArtifactMaker } from "@t3tools/contracts";
import { type DrainableWorker, makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as SqlError from "effect/sql/SqlError";

import { parseAttachmentFileExtension, resolveAttachmentPathById } from "../../attachmentStore.ts";
import { makeIsServerInternalPath } from "../../auth/serverInternalPaths.ts";
import * as ServerConfig from "../../config.ts";
import { withoutParentSpan } from "../../serverActivation.ts";
import { ArtifactFileMissingError } from "./ArtifactBytes.ts";
import type * as ArtifactCapture from "./ArtifactCapture.ts";
import { cutTitle } from "./artifactKind.ts";
import { makeReadSiteFolder } from "./artifactSite.ts";
import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import { type ArtifactSource, attachmentKey, screenshotKey } from "./ArtifactSource.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const FIRST_RETRY = Duration.seconds(30);
const LONGEST_RETRY = Duration.hours(1);
/** Long after the event that names a deleted attachment has been read. */
const HELD_FILE_AGE = Duration.minutes(10);

/**
 * Copies what T3 Code made into artifacts, in the background. Everything is written down first, so
 * a failed copy is tried again and a crash resumes where it stopped.
 */
export class ArtifactKeeper extends Context.Service<
  ArtifactKeeper,
  {
    readonly capture: ArtifactCapture.ArtifactHooks["capture"];
    readonly beforeDelete: ArtifactCapture.ArtifactHooks["beforeDelete"];
    /** Writes sources down, together with how far the events were read, and starts keeping them. */
    readonly remember: (
      sources: ReadonlyArray<ArtifactSource>,
      eventSequence?: number,
    ) => Effect.Effect<void, SqlError.SqlError>;
    /** Starts again on everything a previous run left unkept. */
    readonly resume: Effect.Effect<void, SqlError.SqlError>;
    /** Deletes held files that nothing waits for. */
    readonly releaseHeld: Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/moorage/artifacts/ArtifactKeeper") {}

const siteOf = (pageUrl: string) => (URL.canParse(pageUrl) ? new URL(pageUrl).host : "");

const make = Effect.gen(function* () {
  const store = yield* ArtifactStore.ArtifactStore;
  const origin = yield* ArtifactOrigin.ArtifactOrigin;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const readSiteFolder = yield* makeReadSiteFolder;
  const scope = yield* Effect.scope;

  const heldPath = (attachmentId: string) => path.join(store.heldDir, path.basename(attachmentId));
  const attachmentPath = (attachmentId: string) =>
    resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId });

  const sourcePath = Effect.fn("ArtifactKeeper.sourcePath")(function* ({
    file,
  }: ArtifactSource & { readonly file: { readonly type: "attachment" | "screenshot" | "shown" } }) {
    switch (file.type) {
      case "attachment":
        return attachmentPath(file.attachmentId) ?? heldPath(file.attachmentId);
      case "screenshot":
        return path.join(config.browserArtifactsDir, path.basename(file.fileName));
      case "shown": {
        // An agent wrote this path. Only what T3 Code itself would show in the reply is kept.
        const real = yield* fileSystem.realPath(file.path).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.fail(new ArtifactFileMissingError({ path: file.path })),
          ),
        );
        const mimeType = hostPreviewMimeTypeFromExtension(path.extname(real));
        return mimeType === null ||
          !/^(?:image|video|audio)\//.test(mimeType) ||
          (yield* isServerInternalPath(real))
          ? yield* new ArtifactFileMissingError({ path: file.path })
          : real;
      }
    }
  });

  const makerOf = Effect.fn("ArtifactKeeper.makerOf")(function* (source: ArtifactSource) {
    if (source.madeBy === "person") return { type: "person" } satisfies MoorageArtifactMaker;
    const { makerThreadId, runId, threadId } = source;
    if (source.madeBy === "other-agent") {
      const maker = makerThreadId === null ? null : yield* origin.thread(makerThreadId);
      return { type: "agent" as const, providerInstanceId: maker?.providerInstanceId ?? null };
    }
    if (threadId === null) return { type: "agent" as const, providerInstanceId: null };
    const ofRun = runId === null ? null : yield* origin.runProvider(threadId, runId);
    return {
      type: "agent" as const,
      providerInstanceId: ofRun ?? (yield* origin.thread(threadId))?.providerInstanceId ?? null,
    };
  });

  const draftOf = Effect.fn("ArtifactKeeper.draftOf")(function* (
    source: ArtifactSource,
    title: string,
  ) {
    const { threadId } = source;
    const thread = threadId === null ? null : yield* origin.thread(threadId);
    return {
      kind: source.kind,
      title,
      madeBy: yield* makerOf(source),
      madeAt: source.madeAt,
      thread:
        threadId === null
          ? null
          : { id: threadId, title: thread?.title ?? null, exists: thread?.exists ?? false },
      runId: source.runId,
      messageId: source.messageId,
      attachmentId: source.file.type === "attachment" ? source.file.attachmentId : null,
      projectId: thread?.projectId ?? null,
      repositoryKey: thread === null ? null : yield* origin.repositoryKey(thread.projectId),
      series:
        source.joinsVersions === false
          ? null
          : source.file.type === "shown"
            ? source.file.path
            : source.fileName,
      ...(source.facts && { facts: source.facts }),
    } satisfies ArtifactStore.ArtifactDraft;
  });

  const keepSource = Effect.fn("ArtifactKeeper.keepSource")(function* (source: ArtifactSource) {
    const { file } = source;
    if (file.type === "site") {
      const site = yield* readSiteFolder(file.folder, file.workspaceRoot);
      if (site === null) {
        yield* Effect.logInfo("A linked folder is not a website that is kept", {
          folder: file.folder,
        });
        return yield* store.forget(source.key);
      }
      const files = yield* Effect.forEach(site.files, ({ path, mimeType, filePath }) =>
        Effect.map(store.stage(filePath), (staged) => ({ path, mimeType, staged })),
      );
      yield* store.keepSite({
        sourceKey: source.key,
        draft: yield* draftOf(source, site.title),
        entry: site.entry,
        files,
      });
      return;
    }
    // First, because an agent may write over a picture it shows as soon as its turn goes on.
    const staged = yield* store.stage(yield* sourcePath({ ...source, file }));
    yield* store.keep({
      sourceKey: source.key,
      file: { name: source.fileName, mimeType: source.mimeType, staged },
      draft: yield* draftOf(source, source.title),
    });
    if (file.type === "attachment") {
      yield* fileSystem.remove(heldPath(file.attachmentId), { force: true }).pipe(Effect.ignore);
    }
  }, Effect.scoped);

  const keepPending = Effect.fn("ArtifactKeeper.keepPending")(function* (key: string) {
    const pending = yield* store.pending(key);
    if (pending === null) return;
    yield* keepSource(pending.source).pipe(
      Effect.catchTags({
        ArtifactFileMissingError: () =>
          Effect.logWarning("A file was gone before it was kept as an artifact", { key }).pipe(
            Effect.andThen(store.forget(key)),
          ),
      }),
      Effect.catchCause(
        Effect.fnUntraced(function* (cause) {
          const delay = Duration.min(
            Duration.times(FIRST_RETRY, 2 ** Math.min(pending.attempts, 10)),
            LONGEST_RETRY,
          );
          yield* Effect.logWarning("Could not keep an artifact; it is tried again", {
            key,
            attempts: pending.attempts + 1,
            delay: Duration.format(delay),
            cause,
          });
          // Only lengthens the next wait, so a storage that refuses it must not end the retries.
          yield* store.markFailed(key).pipe(Effect.ignore);
          yield* Effect.sleep(delay).pipe(
            Effect.andThen(Effect.suspend(() => keeping.enqueue(key))),
            Effect.forkIn(scope),
          );
        }),
      ),
    );
  });
  const keeping: DrainableWorker<string> = yield* makeDrainableWorker(keepPending);

  const remember = Effect.fn("ArtifactKeeper.remember")(function* (
    sources: ReadonlyArray<ArtifactSource>,
    eventSequence?: number,
  ) {
    yield* store.remember(sources, eventSequence);
    yield* Effect.forEach(sources, ({ key }) => keeping.enqueue(key), { discard: true });
  });

  const sourceOfCapture = (
    made: ArtifactCapture.CapturedArtifact,
  ): Pick<ArtifactSource, "key" | "file" | "kind" | "title" | "fileName" | "mimeType"> => {
    switch (made.type) {
      case "page":
        return {
          key: attachmentKey(made.attachmentId),
          file: { type: "attachment", attachmentId: made.attachmentId },
          kind: "page",
          title: cutTitle(made.title, "Page"),
          fileName: htmlRenderFileName(made.title),
          mimeType: "text/html",
        };
      case "recording": {
        const extension = parseAttachmentFileExtension(made.attachmentId) ?? "webm";
        return {
          key: attachmentKey(made.attachmentId),
          file: { type: "attachment", attachmentId: made.attachmentId },
          kind: "video",
          title: "Browser recording",
          fileName: `browser-recording.${extension}`,
          mimeType: made.mimeType,
        };
      }
      case "screenshot": {
        const fileName = path.basename(made.path);
        return {
          key: screenshotKey(fileName),
          file: { type: "screenshot", fileName },
          kind: "picture",
          title: cutTitle(siteOf(made.pageUrl), "Browser picture"),
          fileName,
          mimeType: "image/png",
        };
      }
    }
  };

  // Its own worker, so that the tool call goes on at once and a long copy delays no note of it.
  const captures = yield* makeDrainableWorker(
    Effect.fn("ArtifactKeeper.noteCapture")(function* (input: {
      readonly made: ArtifactCapture.CapturedArtifact;
      readonly madeAt: number;
    }) {
      const threadId = input.made.threadId ?? null;
      const runId =
        threadId === null
          ? null
          : yield* origin.activeRun(threadId).pipe(Effect.orElseSucceed(() => null));
      yield* remember([
        {
          ...sourceOfCapture(input.made),
          madeBy: "agent",
          madeAt: input.madeAt,
          threadId,
          makerThreadId: null,
          runId,
          messageId: null,
        },
      ]);
    }),
  );

  const releaseHeld = Effect.gen(function* () {
    for (const attachmentId of yield* fileSystem.readDirectory(store.heldDir)) {
      if ((yield* store.pending(attachmentKey(attachmentId))) !== null) continue;
      yield* fileSystem.remove(heldPath(attachmentId), { force: true });
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not release held attachments", { cause })),
    Effect.withSpan("ArtifactKeeper.releaseHeld"),
  );

  const beforeDelete: ArtifactKeeper["Service"]["beforeDelete"] = Effect.fn(
    "ArtifactKeeper.beforeDelete",
  )(
    function* (attachmentIds) {
      let held = 0;
      for (const attachmentId of attachmentIds) {
        if ((yield* store.numberOfSource(attachmentKey(attachmentId))) !== null) continue;
        const current = attachmentPath(attachmentId);
        if (current === null) continue;
        // Moved, not copied: T3 Code is about to delete it, and its size must not delay that.
        yield* fileSystem.rename(current, heldPath(attachmentId));
        held += 1;
      }
      if (held > 0) {
        yield* Effect.sleep(HELD_FILE_AGE).pipe(Effect.andThen(releaseHeld), Effect.forkIn(scope));
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not hold attachments that are being deleted", { cause }),
    ),
  );

  return ArtifactKeeper.of({
    capture: Effect.fn("ArtifactKeeper.capture")(function* (made) {
      yield* captures.enqueue({ made, madeAt: yield* Clock.currentTimeMillis });
    }),
    beforeDelete,
    remember,
    resume: store.pendingKeys.pipe(
      Effect.flatMap((keys) =>
        Effect.forEach(keys, (key) => keeping.enqueue(key), { discard: true }),
      ),
      Effect.withSpan("ArtifactKeeper.resume"),
    ),
    releaseHeld,
    drain: captures.drain.pipe(Effect.andThen(keeping.drain)),
  });
}).pipe(withoutParentSpan);

export const layer = Layer.effect(ArtifactKeeper, make);
