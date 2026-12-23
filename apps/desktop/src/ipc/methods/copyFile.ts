import { DesktopCopyFileInputSchema, DesktopCopyFileResultSchema } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { isWaylandSession } from "../../snapShot/snapShot.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { copiedFileName, hostFileOutsideState } from "./copyFilePaths.ts";
import { getHostEnvironmentId } from "./localEnvironment.ts";

// No URL field: asset URLs carry signed tokens.
class CopyFileError extends Schema.TaggedError<CopyFileError>()("CopyFileError", {
  reason: Schema.Literals(["fetch-failed", "web-page", "clipboard-failed"]),
  cause: Schema.optional(Schema.Defect()),
}) {}

const failWith = (reason: CopyFileError["reason"]) => (cause: unknown) =>
  new CopyFileError({ reason, cause });

const copiesDirectory = Effect.map(DesktopEnvironment.DesktopEnvironment, (environment) =>
  environment.path.join(environment.stateDir, "copied-files"),
);

const listCopies = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { path } = yield* DesktopEnvironment.DesktopEnvironment;
  const root = yield* copiesDirectory;
  const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
  return entries.map((entry) => path.join(root, entry));
});

/** Windows can hold a file that is still being pasted; a later copy or launch removes it. */
const removeCopies = Effect.fn("desktop.copyFile.removeCopies")(function* (
  copies: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.forEach(copies, (copy) =>
    fs.remove(copy, { recursive: true, force: true }).pipe(Effect.ignore),
  );
});

const windowFocused = Effect.callback<void>((resume) => {
  if (Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onFocus = () => resume(Effect.void);
  Electron.app.once("browser-window-focus", onFocus);
  return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
});

const writeFileToClipboard = Effect.fn("desktop.copyFile.writeClipboard")(function* (file: string) {
  const { path, platform } = yield* DesktopEnvironment.DesktopEnvironment;
  const uri = (yield* path.toFileUrl(file)).href;
  // Wayland compositors silently drop a clipboard write from an app without the keyboard focus.
  if (isWaylandSession(platform, yield* HostProcess.Environment)) yield* windowFocused;
  const item = new Electron.ClipboardItem({
    // Electron maps this type to each platform's native "copied files" format.
    "text/uri-list": uri,
    // Thunar pastes files only from this one.
    ...(platform === "linux"
      ? {
          'electron application/osclipboard;format="x-special/gnome-copied-files"': `copy\n${uri}`,
        }
      : {}),
  });
  yield* Effect.tryPromise({
    try: () => Electron.clipboard.write([item]),
    catch: failWith("clipboard-failed"),
  });
});

const download = Effect.fn("desktop.copyFile.download")(function* (url: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const window = yield* (yield* ElectronWindow.ElectronWindow).main;
  if (Option.isNone(window) || !/^https?:$/.test(URL.parse(url)?.protocol ?? "")) {
    return yield* new CopyFileError({ reason: "fetch-failed" });
  }
  // Cancelling the body alone leaves the connection of session.fetch open.
  const request = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort()),
  );
  const response = yield* Effect.tryPromise({
    try: () =>
      window.value.webContents.session.fetch(url, {
        // Like an <img>, send the session's cookies.
        credentials: "include",
        signal: request.signal,
      }),
    catch: failWith("fetch-failed"),
  });
  if (!response.ok) return yield* new CopyFileError({ reason: "fetch-failed" });
  // An expired link answers with a sign-in page. T3 never serves a file for download as HTML.
  if (/^text\/html\b/i.test(response.headers.get("content-type") ?? "")) {
    return yield* new CopyFileError({ reason: "web-page" });
  }
  const body = response.body;
  const bytes = body
    ? Stream.fromReadableStream({ evaluate: () => body, onError: failWith("fetch-failed") })
    : Stream.empty;
  yield* bytes.pipe(Stream.run(fs.sink(target, { flag: "wx" })));
}, Effect.scoped);

/** Marks the file as downloaded, like a browser does, so the OS and Office can warn on opening it. */
const markDownloaded = Effect.fn("desktop.copyFile.markDownloaded")(function* (file: string) {
  const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
  if (platform === "win32") {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(`${file}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
  } else if (platform === "darwin") {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const seconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const flags = `0081;${seconds.toString(16)};T3 Code;`;
    yield* spawner.exitCode(
      ChildProcess.make("/usr/bin/xattr", ["-w", "com.apple.quarantine", flags, file], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
  }
});

// The clipboard is shared, so only the most recent copy may write to it.
let latestCopy: Deferred.Deferred<"superseded"> | null = null;

export const copyFile = makeIpcMethod({
  channel: IpcChannels.COPY_FILE_CHANNEL,
  payload: DesktopCopyFileInputSchema,
  result: DesktopCopyFileResultSchema,
  handler: Effect.fn("desktop.ipc.copyFile")(function* (input) {
    const superseded = yield* Deferred.make<"superseded">();
    if (latestCopy) yield* Deferred.succeed(latestCopy, "superseded");
    latestCopy = superseded;
    const fs = yield* FileSystem.FileSystem;
    const { path, platform, stateDir } = yield* DesktopEnvironment.DesktopEnvironment;

    const copy = Effect.gen(function* () {
      const hostEnvironmentId = yield* getHostEnvironmentId.handler(undefined);
      const isHost = hostEnvironmentId !== null && input.environmentId === hostEnvironmentId;
      const hostPath = isHost ? input.path : null;
      const original =
        hostPath === null
          ? null
          : yield* Effect.promise(() => hostFileOutsideState(hostPath, stateDir));
      let directory: string | null = null;
      if (original !== null) {
        yield* writeFileToClipboard(original);
      } else {
        const root = yield* copiesDirectory;
        yield* fs.makeDirectory(root, { recursive: true });
        const created = yield* fs.makeTempDirectory({ directory: root, prefix: "copy-" });
        directory = created;
        const target = path.join(created, copiedFileName(input.name, platform));
        yield* download(input.url, target).pipe(
          // Not every file system can hold the mark, and the copy is still what was asked for.
          Effect.andThen(
            markDownloaded(target).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not mark a copied file as downloaded.", error),
              ),
            ),
          ),
          Effect.andThen(writeFileToClipboard(target)),
          Effect.onError(() =>
            fs.remove(created, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
      }
      // The clipboard now refers to this copy only, unless a newer one is already downloading.
      if (latestCopy === superseded) {
        yield* removeCopies((yield* listCopies).filter((copy) => copy !== directory));
      }
      return "copied" as const;
    });
    return yield* copy.pipe(
      Effect.tapError((error) => Effect.logWarning("Could not copy a file.", error)),
      Effect.catch((error) =>
        Effect.succeed(error._tag === "CopyFileError" ? error.reason : ("write-failed" as const)),
      ),
      Effect.raceFirst(Deferred.await(superseded)),
    );
  }),
});

/**
 * Removes what an earlier run left behind, unless files are still on the clipboard. Waits for
 * focus because Wayland shows the clipboard only to the focused app.
 */
export const removeStaleCopies = Effect.gen(function* () {
  yield* windowFocused;
  const holdsFiles = yield* Effect.promise(() =>
    Electron.clipboard.has("text/uri-list").catch(() => true),
  );
  // Listed before the check, so a copy that starts meanwhile is not in the list.
  const copies = yield* listCopies;
  if (!holdsFiles && latestCopy === null) yield* removeCopies(copies);
}).pipe(Effect.withSpan("desktop.copyFile.removeStaleCopies"));
