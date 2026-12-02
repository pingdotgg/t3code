import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type { CanvasPublishInput } from "@t3tools/provider-core/server/McpProviderSessions";
import {
  CANVAS_FOLDER,
  CANVAS_INDEX_FILE,
  DEFAULT_CANVAS_FRAME_HEIGHT,
  DEFAULT_CANVAS_FRAME_WIDTH,
  isCanvasFrameFile,
  layoutCanvasFrames,
  parseCanvasIndex,
  type CanvasFrame,
} from "@t3tools/shared/canvas";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { openMediaFile, streamMediaFile } from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { PROJECT_READ_FILE_MAX_BYTES } from "../workspace/WorkspaceFileSystem.ts";

const GUIDE = [
  `Put ${CANVAS_FOLDER}/ at the root of the thread's working folder, with one self-contained .html file per frame. Inline styles, scripts, and local assets.`,
  `Optional ${CANVAS_INDEX_FILE}: {"frames":{"home.html":{"name":"Home","x":0,"y":0,"width":${DEFAULT_CANVAS_FRAME_WIDTH},"height":${DEFAULT_CANVAS_FRAME_HEIGHT}}}}. Positions and sizes are CSS pixels.`,
  `Frames default to ${DEFAULT_CANVAS_FRAME_WIDTH} × ${DEFAULT_CANVAS_FRAME_HEIGHT} and lay out in a row when unplaced.`,
].join(" ");
// What clients can read through projects.readFile, so tools and boards agree on which index counts.
const MAX_INDEX_BYTES = PROJECT_READ_FILE_MAX_BYTES;

class CanvasWorkingFolderError extends Schema.TaggedError<CanvasWorkingFolderError>()(
  "CanvasWorkingFolderError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return "The calling thread has no accessible working folder.";
  }
}

class CanvasFileError extends Schema.TaggedError<CanvasFileError>()("CanvasFileError", {
  file: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Cannot read ${this.file}. The canvas must be a folder of regular files inside the thread's working folder.`;
  }
}

class CanvasFileTooLargeError extends Schema.TaggedError<CanvasFileTooLargeError>()(
  "CanvasFileTooLargeError",
  { file: Schema.String, maxBytes: Schema.Int },
) {
  override get message() {
    return `${this.file} exceeds the ${this.maxBytes}-byte limit.`;
  }
}

class CanvasFrameNotFoundError extends Schema.TaggedError<CanvasFrameNotFoundError>()(
  "CanvasFrameNotFoundError",
  { availableFrameIds: Schema.Array(Schema.String) },
) {
  override get message() {
    return this.availableFrameIds.length === 0
      ? "Frame not found. The design canvas has no frames."
      : `Frame not found. Available frame ids: ${this.availableFrameIds.map((id) => JSON.stringify(id)).join(", ")}.`;
  }
}

class CanvasFrameAmbiguousError extends Schema.TaggedError<CanvasFrameAmbiguousError>()(
  "CanvasFrameAmbiguousError",
  { files: Schema.Array(Schema.String) },
) {
  override get message() {
    return `That names more than one frame. Pass one of these files: ${this.files.map((file) => JSON.stringify(file)).join(", ")}.`;
  }
}

type CanvasThread = Pick<OrchestrationV2ThreadShell, "id" | "projectId" | "worktreePath">;
type CanvasReadError = CanvasWorkingFolderError | CanvasFileError;
type CanvasFrameError =
  | CanvasReadError
  | CanvasFileTooLargeError
  | CanvasFrameNotFoundError
  | CanvasFrameAmbiguousError;

export class Canvas extends Context.Service<
  Canvas,
  {
    readonly read: (thread: CanvasThread) => Effect.Effect<
      {
        readonly folder: string;
        readonly frames: ReadonlyArray<CanvasFrame>;
        readonly indexError?: string;
        readonly guide: string;
      },
      CanvasReadError
    >;
    readonly screenshot: (
      thread: CanvasThread,
      frame: string,
    ) => Effect.Effect<
      HtmlRender.HtmlPreview,
      CanvasFrameError | Effect.Error<ReturnType<HtmlRender.HtmlRender["Service"]["preview"]>>
    >;
    readonly show: (
      thread: CanvasThread,
      input: CanvasPublishInput,
    ) => Effect.Effect<
      HtmlRenderReference,
      CanvasFrameError | Effect.Error<ReturnType<HtmlRender.HtmlRender["Service"]["publish"]>>
    >;
  }
>()("t3/canvas/Canvas") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const htmlRender = yield* HtmlRender.HtmlRender;
  const isServerInternalPath = yield* makeIsServerInternalPath;

  const getFolder = Effect.fn("Canvas.getFolder")(function* (thread: CanvasThread) {
    const cwd =
      thread.worktreePath ??
      (yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.map((project) => project.workspaceRoot)),
        Effect.map(Option.getOrUndefined),
        Effect.mapError((cause) => new CanvasWorkingFolderError({ cause })),
      ));
    if (!cwd || !path.isAbsolute(cwd) || isNetworkPath(cwd)) {
      return yield* new CanvasWorkingFolderError({});
    }
    const root = yield* fs
      .realPath(cwd)
      .pipe(Effect.mapError((cause) => new CanvasWorkingFolderError({ cause })));
    const rootInfo = yield* fs
      .stat(root)
      .pipe(Effect.mapError((cause) => new CanvasWorkingFolderError({ cause })));
    if (rootInfo.type !== "Directory" || isNetworkPath(root)) {
      return yield* new CanvasWorkingFolderError({});
    }
    const folder = path.join(root, CANVAS_FOLDER);
    const realFolder = yield* fs.realPath(folder).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError((cause) => new CanvasFileError({ file: CANVAS_FOLDER, cause })),
    );
    if (realFolder === null) return null;
    if (realFolder !== folder || (yield* isServerInternalPath(realFolder))) {
      return yield* new CanvasFileError({ file: CANVAS_FOLDER });
    }
    return realFolder;
  });

  const resolveFile = Effect.fn("Canvas.resolveFile")(function* (folder: string, file: string) {
    const realFile = yield* fs.realPath(path.join(folder, file));
    const name = path.basename(realFile);
    if (path.dirname(realFile) !== folder) return null;
    if (file === CANVAS_INDEX_FILE ? name !== CANVAS_INDEX_FILE : !isCanvasFrameFile(name)) {
      return null;
    }
    return realFile;
  });

  const readFile = Effect.fn("Canvas.readFile")(function* (
    realFile: string,
    file: string,
    maxBytes: number,
  ) {
    const opened = yield* openMediaFile(realFile).pipe(
      Effect.mapError((cause) => new CanvasFileError({ file, cause })),
    );
    if (opened === null || opened.info.nlink !== 1n || (yield* isServerInternalPath(realFile))) {
      return yield* new CanvasFileError({ file });
    }
    const tooLarge = new CanvasFileTooLargeError({ file, maxBytes });
    if (opened.info.size > BigInt(maxBytes)) return yield* tooLarge;
    const stream = streamMediaFile(opened, 0n, BigInt(maxBytes + 1));
    if (stream === null) return yield* tooLarge;
    const bytes = yield* stream.pipe(
      Stream.mkUint8Array,
      Effect.mapError((cause) => new CanvasFileError({ file, cause })),
    );
    if (bytes.byteLength > maxBytes) return yield* tooLarge;
    return new TextDecoder().decode(bytes);
  }, Effect.scoped);

  const getBoard = Effect.fn("Canvas.getBoard")(function* (thread: CanvasThread) {
    const folder = yield* getFolder(thread);
    if (folder === null) return { folder, frames: [] };
    const entries = yield* fs
      .readDirectory(folder)
      .pipe(Effect.mapError((cause) => new CanvasFileError({ file: CANVAS_FOLDER, cause })));
    const fileNames = yield* Effect.filter(
      entries.filter(isCanvasFrameFile),
      (file) =>
        resolveFile(folder, file).pipe(
          Effect.flatMap((realFile) =>
            realFile === null
              ? Effect.succeed(false)
              : fs
                  .stat(realFile)
                  .pipe(
                    Effect.map(
                      ({ type, nlink }) =>
                        type === "File" && Option.getOrElse(nlink, () => 1n) === 1n,
                    ),
                  ),
          ),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 8 },
    );
    const index = yield* Effect.gen(function* () {
      if (!entries.includes(CANVAS_INDEX_FILE)) return parseCanvasIndex(undefined);
      const file = `${CANVAS_FOLDER}/${CANVAS_INDEX_FILE}`;
      const realFile = yield* resolveFile(folder, CANVAS_INDEX_FILE).pipe(
        Effect.mapError((cause) => new CanvasFileError({ file, cause })),
      );
      if (realFile === null) return yield* new CanvasFileError({ file });
      return parseCanvasIndex(yield* readFile(realFile, file, MAX_INDEX_BYTES));
    }).pipe(Effect.catch((error) => Effect.succeed({ frames: {}, error: error.message })));
    return { folder, frames: layoutCanvasFrames(fileNames, index), indexError: index.error };
  });

  const loadFrame = Effect.fn("Canvas.loadFrame")(function* (
    thread: CanvasThread,
    selector: string,
  ) {
    const { folder, frames } = yield* getBoard(thread);
    const byFile = frames.find(
      ({ file }) => file === selector || `${CANVAS_FOLDER}/${file}` === selector,
    );
    const matches = new Set(frames.filter(({ id }) => id === selector));
    if (byFile !== undefined) matches.add(byFile);
    if (matches.size > 1) {
      return yield* new CanvasFrameAmbiguousError({
        files: Array.from(matches, ({ file }) => `${CANVAS_FOLDER}/${file}`),
      });
    }
    const [frame] = matches;
    if (folder === null || frame === undefined) {
      return yield* new CanvasFrameNotFoundError({ availableFrameIds: frames.map(({ id }) => id) });
    }
    const file = `${CANVAS_FOLDER}/${frame.file}`;
    const realFile = yield* resolveFile(folder, frame.file).pipe(
      Effect.mapError((cause) => new CanvasFileError({ file, cause })),
    );
    if (realFile === null) return yield* new CanvasFileError({ file });
    const html = yield* readFile(realFile, file, HtmlRender.MAX_PAGE_BYTES);
    return { frame, html };
  });

  return Canvas.of({
    read: Effect.fn("Canvas.read")(function* (thread) {
      const { frames, indexError } = yield* getBoard(thread);
      return {
        folder: CANVAS_FOLDER,
        frames: frames.map((frame) => ({ ...frame, file: `${CANVAS_FOLDER}/${frame.file}` })),
        ...(indexError === undefined ? {} : { indexError }),
        guide: GUIDE,
      };
    }),
    screenshot: Effect.fn("Canvas.screenshot")(function* (thread, selector) {
      const { frame, html } = yield* loadFrame(thread, selector);
      return yield* htmlRender.preview({
        html,
        selfContained: true,
        frameSize: frame,
        threadId: thread.id,
      });
    }),
    show: Effect.fn("Canvas.show")(function* (thread, input) {
      const { frame, html } = yield* loadFrame(thread, input.frame);
      return yield* htmlRender.publish({
        html,
        selfContained: true,
        threadId: thread.id,
        title: input.title ?? frame.name,
        height: frame.height,
        frameSize: frame,
        canvas: input,
      });
    }),
  });
});

export const layer = Layer.effect(Canvas, make);
