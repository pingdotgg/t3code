import { type OrchestrationV2StoredEvent, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import {
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { forkParked } from "../../serverActivation.ts";
import { cutTitle } from "./artifactKind.ts";
import * as ArtifactKeeper from "./ArtifactKeeper.ts";
import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import { type ArtifactSource, attachmentKey, screenshotKey } from "./ArtifactSource.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import {
  filesOfTurnItem,
  type KnownFolders,
  picturesInText,
  pictureText,
  siteText,
  sitesInText,
  sourceInItem,
} from "./turnItemArtifacts.ts";

/** How many events may pass before the place is written down although nothing was made. */
const SAVE_PLACE_EVERY = 500;
/** An hour of failures. After that the next start of the server catches up on all of it. */
const RESTART = { schedule: Schedule.spaced("30 seconds"), times: 120 };
/** T3 Code's drawn pages carry this style; a document of an MCP app, named alike, does not. */
const DRAWN_PAGE_MARK = '<style id="t3-theme">';
const PAGE_HEAD_BYTES = 64 * 1024;

type CollectError =
  | SqlError.SqlError
  | PlatformError.PlatformError
  | EventSink.EventSinkV2Error
  | ArtifactOrigin.OriginError;

/**
 * Finds what people and agents made by reading T3 Code's events, and at startup everything that
 * was made while nobody was looking. It reads from where it last stopped, so a crash skips nothing.
 */
export class ArtifactCollector extends Context.Service<
  ArtifactCollector,
  {
    /** Catches up, then follows. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Keeps everything up to now, and answers with the event it read up to. */
    readonly catchUp: Effect.Effect<number, CollectError>;
  }
>()("t3/moorage/artifacts/ArtifactCollector") {}

const make = Effect.gen(function* () {
  const store = yield* ArtifactStore.ArtifactStore;
  const keeper = yield* ArtifactKeeper.ArtifactKeeper;
  const origin = yield* ArtifactOrigin.ArtifactOrigin;
  const events = yield* EventSink.EventSinkV2;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folders: KnownFolders = config;
  // Read here, before the server takes commands: what comes after the first start is all kept.
  let savedSequence =
    (yield* store.eventSequence) ??
    (yield* events.latestSequence().pipe(Effect.tap((latest) => store.remember([], latest))));

  // Runs for every changed item, streamed text included; most return before reading anything.
  const handleItem = Effect.fnUntraced(function* ({ event, sequence }: OrchestrationV2StoredEvent) {
    if (event.type !== "turn-item.updated") return;
    const item = event.payload;
    const text = pictureText(item);
    const sites = siteText(item);
    const workspaceRoot =
      text === null && sites === null
        ? null
        : ((yield* origin.thread(item.threadId))?.workspaceRoot ?? null);
    const made = [
      ...filesOfTurnItem(item),
      ...(text === null ? [] : picturesInText(text, item, workspaceRoot, folders)),
      ...(sites === null || workspaceRoot === null ? [] : sitesInText(sites, item, workspaceRoot)),
    ]
      .map(sourceInItem(item))
      // An imported conversation brings messages from before this storage existed.
      .filter((source) => source.madeAt >= store.bornAt);
    if (made.length === 0 && sequence - savedSequence < SAVE_PLACE_EVERY) return;
    yield* keeper.remember(made, sequence);
    savedSequence = sequence;
  });

  const filesNewerThanBirth = Effect.fnUntraced(function* (folder: string) {
    const names = yield* fileSystem.readDirectory(folder).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    const files = yield* Effect.forEach(
      names,
      (name) =>
        fileSystem.stat(path.join(folder, name)).pipe(
          Effect.map((info) => ({
            name,
            madeAt: Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
            isFile: info.type === "File",
          })),
          Effect.option,
        ),
      { concurrency: 8 },
    );
    return files.flatMap((file) =>
      Option.isSome(file) && file.value.isFile && file.value.madeAt >= store.bornAt
        ? [file.value]
        : [],
    );
  });

  /** The thread of a file T3 Code named after it. The name has room for a shortened id only. */
  const threadOfAttachment = Effect.fnUntraced(function* (attachmentId: string) {
    const segment = parseThreadSegmentFromAttachmentId(attachmentId);
    if (segment === null) return null;
    const id = ThreadId.make(segment);
    return (yield* origin.thread(id)) === null ? null : id;
  });

  const leftFile = Effect.fnUntraced(function* (
    attachmentId: string,
    file: { readonly name: string; readonly madeAt: number },
  ) {
    const extension = parseAttachmentFileExtension(attachmentId);
    const common = {
      key: attachmentKey(attachmentId),
      file: { type: "attachment" as const, attachmentId },
      // Named here, alike for every page or recording found: the name joins no versions.
      joinsVersions: false,
      madeBy: "agent" as const,
      madeAt: file.madeAt,
      threadId: yield* threadOfAttachment(attachmentId),
      makerThreadId: null,
      runId: null,
      messageId: null,
    };
    if (extension === "html") {
      const chunks = yield* Stream.runCollect(
        fileSystem.stream(path.join(config.attachmentsDir, file.name), {
          bytesToRead: PAGE_HEAD_BYTES,
        }),
      );
      const head = Buffer.concat(chunks).toString("utf8");
      if (!head.includes(DRAWN_PAGE_MARK)) return null;
      const title = cutTitle(/<title[^>]*>([^<]*)<\/title>/i.exec(head)?.[1] ?? "", "Page");
      return {
        ...common,
        kind: "page",
        title,
        fileName: "Page.html",
        mimeType: "text/html",
      } satisfies ArtifactSource;
    }
    if (extension !== "webm" && extension !== "mp4") return null;
    return {
      ...common,
      kind: "video",
      title: "Recording",
      fileName: `recording.${extension}`,
      mimeType: `video/${extension}`,
    } satisfies ArtifactSource;
  });

  /**
   * A crash right after a page, a recording or a browser picture was stored leaves a file that no
   * event names. `files` was listed before the events were read, so whatever is unknown now is one.
   */
  const keepLeftFiles = Effect.fn("ArtifactCollector.keepLeftFiles")(function* (files: {
    readonly screenshots: ReadonlyArray<{ readonly name: string; readonly madeAt: number }>;
    readonly attachments: ReadonlyArray<{ readonly name: string; readonly madeAt: number }>;
  }) {
    const isKnown = Effect.fnUntraced(function* (key: string) {
      return (yield* store.numberOfSource(key)) !== null || (yield* store.pending(key)) !== null;
    });
    const found: Array<ArtifactSource> = [];
    for (const { name, madeAt } of files.screenshots) {
      const key = screenshotKey(name);
      if (!/^browser-screenshot-.+\.png$/.test(name) || (yield* isKnown(key))) continue;
      found.push({
        key,
        file: { type: "screenshot", fileName: name },
        kind: "picture",
        title: "Browser picture",
        fileName: name,
        mimeType: "image/png",
        madeBy: "agent",
        madeAt,
        threadId: null,
        makerThreadId: null,
        runId: null,
        messageId: null,
      });
    }
    for (const file of files.attachments) {
      const attachmentId = file.name.replace(/\.[^.]+$/, "");
      const segment = parseThreadSegmentFromAttachmentId(attachmentId);
      if (segment === null || segment === PENDING_ATTACHMENT_THREAD_SEGMENT) continue;
      if (yield* isKnown(attachmentKey(attachmentId))) continue;
      const source = yield* leftFile(attachmentId, file);
      if (source !== null) found.push(source);
    }
    yield* keeper.remember(found);
  });

  const checkThreads = Effect.fn("ArtifactCollector.checkThreads")(function* () {
    const known = yield* store.threadsThatExist;
    const titles = yield* origin.titles(known);
    yield* Effect.forEach(
      known,
      (id) => {
        const title = titles.get(id);
        return title === undefined ? store.markThreadDeleted(id) : store.renameThread(id, title);
      },
      { discard: true },
    );
  });

  const catchUp = Effect.gen(function* () {
    yield* store.dropUnusedBytes;
    yield* keeper.resume;
    const files = {
      screenshots: yield* filesNewerThanBirth(config.browserArtifactsDir),
      attachments: yield* filesNewerThanBirth(config.attachmentsDir),
    };
    const latest = yield* events.latestSequence();
    // T3 Code's database can be older than the last look at it, after a backup was put back.
    const after = Math.min((yield* store.eventSequence) ?? latest, latest);
    yield* events
      .stream({ afterSequence: after, throughSequence: latest, eventType: "turn-item.updated" })
      .pipe(Stream.runForEach(handleItem));
    yield* keeper.remember([], latest);
    savedSequence = latest;
    yield* keepLeftFiles(files);
    yield* checkThreads();
    yield* keeper.releaseHeld;
    return latest;
  }).pipe(Effect.withSpan("ArtifactCollector.catchUp"));

  const follow = (after: number) =>
    Effect.all(
      [
        events
          .stream({ afterSequence: after, eventType: "turn-item.updated" })
          .pipe(Stream.runForEach(handleItem)),
        events
          .stream({ afterSequence: after, eventType: "thread.metadata-updated" })
          .pipe(
            Stream.runForEach(({ event }) =>
              event.type === "thread.metadata-updated"
                ? store.renameThread(event.threadId, event.payload.title)
                : Effect.void,
            ),
          ),
        events
          .stream({ afterSequence: after, eventType: "thread.deleted" })
          .pipe(Stream.runForEach(({ event }) => store.markThreadDeleted(event.threadId))),
      ],
      { concurrency: "unbounded", discard: true },
    );

  return ArtifactCollector.of({
    catchUp,
    start: Effect.fn("ArtifactCollector.start")(function* () {
      yield* forkParked(
        catchUp.pipe(
          Effect.flatMap(follow),
          Effect.tapCause((cause) =>
            Effect.logWarning("Collecting artifacts stopped; it starts again", { cause }),
          ),
          Effect.retry(RESTART),
          Effect.catch(() =>
            Effect.logError("Artifacts are not collected until the server starts again"),
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(ArtifactCollector, make);
