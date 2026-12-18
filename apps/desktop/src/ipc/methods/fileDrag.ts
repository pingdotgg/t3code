import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { getHostEnvironmentId } from "./localEnvironment.ts";

// No URL field: asset URLs carry signed tokens.
class FileDragError extends Schema.TaggedError<FileDragError>()("FileDragError", {
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

const draggable = (file: string) =>
  Effect.tryPromise({
    try: async () => ({ file, icon: await Electron.app.getFileIcon(file, { size: "normal" }) }),
    catch: (cause) => new FileDragError({ cause }),
  });

// Only the newest drag may still be fetching: the pointer can hold one file.
let cancelled: Deferred.Deferred<null> | undefined;

const hostFile = Effect.fn("desktop.ipc.fileDrag.hostFile")(function* (input: {
  readonly environmentId: string;
  readonly path: string;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.path.isAbsolute(input.path)) return null;
  const hostEnvironmentId = yield* getHostEnvironmentId.handler(undefined);
  if (hostEnvironmentId === null || input.environmentId !== hostEnvironmentId) return null;
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(input.path))) return null;
  return yield* draggable(input.path).pipe(Effect.orElseSucceed(() => null));
});

const fetchedFile = Effect.fn("desktop.ipc.fileDrag.fetchedFile")(function* (
  session: Electron.Session,
  input: { readonly url: string; readonly name: string },
) {
  if (cancelled) yield* Deferred.succeed(cancelled, null);
  const cancel = (cancelled = yield* Deferred.make<null>());
  // The name comes from another machine's path, which may hold characters this one forbids.
  const name = input.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
  if (!/^https?:$/.test(URL.parse(input.url)?.protocol ?? "") || /^\.{0,2}$/.test(name)) {
    return null;
  }
  const { path } = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const root = path.join(Electron.app.getPath("temp"), "t3code-file-drag");
  const fetched = Effect.gen(function* () {
    // A drop target has opened its file by the next drag, so only the newest is kept on disk.
    yield* fs.remove(root, { recursive: true, force: true }).pipe(Effect.ignore);
    yield* fs.makeDirectory(root, { recursive: true });
    const directory = yield* fs.makeTempDirectory({ directory: root });
    const file = path.join(directory, name);
    // Aborting closes the connection; cancelling the body alone leaves it open in session.fetch.
    const signal = yield* Effect.abortSignal;
    return yield* Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: () => session.fetch(input.url, { signal }),
        catch: (cause) => new FileDragError({ cause }),
      });
      const body = response.body;
      if (!response.ok || body === null) {
        return yield* new FileDragError({ status: response.status });
      }
      yield* Stream.fromReadableStream({
        evaluate: () => body,
        onError: (cause) => new FileDragError({ cause }),
      }).pipe(Stream.run(fs.sink(file, { flag: "wx", mode: 0o600 })));
      const drag = yield* draggable(file);
      // Checked last: a drag started after the pointer is released drops where it stands.
      return (yield* Deferred.isDone(cancel)) ? null : drag;
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value !== null
          ? Effect.void
          : fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.tapError((error) => Effect.logWarning("Could not fetch the dragged file.", error)),
    Effect.orElseSucceed(() => null),
  );
  return yield* Effect.raceFirst(fetched, Deferred.await(cancel));
});

export const startFileDrag = makeIpcMethod({
  channel: IpcChannels.START_FILE_DRAG_CHANNEL,
  payload: Schema.Union([
    Schema.Struct({ environmentId: Schema.String, path: Schema.String }),
    Schema.Struct({ url: Schema.String, name: Schema.String }),
  ]),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.fileDrag.start")(function* (input, event) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin" && environment.platform !== "win32") return false;
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isNone(window) || event?.sender.id !== window.value.webContents.id) return false;
    const contents = window.value.webContents;
    // Fetched drags are proven on macOS only so far.
    if ("url" in input && environment.platform !== "darwin") return false;
    const drag =
      "url" in input ? yield* fetchedFile(contents.session, input) : yield* hostFile(input);
    if (drag === null) return false;
    return yield* Effect.try({
      try: () => {
        contents.startDrag(drag);
        return true;
      },
      catch: (cause) => new FileDragError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
  }),
});

export const cancelFileDrag = makeIpcMethod({
  channel: IpcChannels.CANCEL_FILE_DRAG_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: () => (cancelled ? Deferred.succeed(cancelled, null) : Effect.void),
});
