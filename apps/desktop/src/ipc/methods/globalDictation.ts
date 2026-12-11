// oxlint-disable-next-line effecttsgo/node-builtin-import -- the native helper is tied to the Electron renderer lifecycle and terminated synchronously on reload
import * as NodeChildProcess from "node:child_process";
import { shell } from "electron";
import { MAC_PERMISSION_SETTINGS_URLS } from "../../permissions/MacPermission.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { bindGlobalDictationHelper } from "./globalDictationHelper.ts";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { ElectronApp } from "../../electron/ElectronApp.ts";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import * as Channels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class GlobalDictationUnavailable extends Schema.TaggedError<GlobalDictationUnavailable>()(
  "GlobalDictationUnavailable",
  { message: Schema.String },
) {}

export const installGlobalDictation = Effect.fn("desktop.ipc.installGlobalDictation")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const app = yield* ElectronApp;
  const windows = yield* ElectronWindow;
  const env = yield* DesktopEnvironment;
  let session: ReturnType<typeof bindGlobalDictationHelper> | undefined;
  const stop = () => session?.stop();
  yield* app.on("before-quit", stop);
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GLOBAL_DICTATION_ENABLE,
      payload: Schema.Boolean,
      result: Schema.Void,
      handler: Effect.fn(function* (enabled, event) {
        if (!enabled) return stop();
        if (env.platform !== "darwin")
          return yield* new GlobalDictationUnavailable({
            message: "Global dictation requires macOS.",
          });
        const main = yield* windows.main;
        if (
          Option.isNone(main) ||
          !event ||
          main.value.webContents.mainFrame !== event.senderFrame
        ) {
          return yield* new DesktopIpc.DesktopIpcUntrustedSenderError({
            channel: Channels.GLOBAL_DICTATION_ENABLE,
          });
        }
        const helper = env.isPackaged
          ? env.path.join(env.resourcesPath, "t3-global-dictation")
          : env.path.join(
              env.rootDir,
              "native",
              "global-dictation",
              "build",
              env.processArch,
              "t3-global-dictation",
            );
        session ??= bindGlobalDictationHelper(
          NodeChildProcess.spawn(helper, [], { stdio: ["pipe", "pipe", "ignore"] }),
          main.value.webContents,
          () => {
            session = undefined;
          },
        );
      }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GLOBAL_DICTATION_OPEN_PERMISSION,
      payload: Schema.Literals(["accessibility", "inputMonitoring"]),
      result: Schema.Void,
      handler: Effect.fn(function* (permission, event) {
        const main = yield* windows.main;
        if (Option.isNone(main) || !event || main.value.webContents.mainFrame !== event.senderFrame)
          return yield* new DesktopIpc.DesktopIpcUntrustedSenderError({
            channel: Channels.GLOBAL_DICTATION_OPEN_PERMISSION,
          });
        if (env.platform !== "darwin")
          return yield* new GlobalDictationUnavailable({
            message: "Global dictation requires macOS.",
          });
        const url =
          permission === "accessibility"
            ? MAC_PERMISSION_SETTINGS_URLS.accessibility
            : "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent";
        yield* Effect.promise(() => shell.openExternal(url));
      }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GLOBAL_DICTATION_FINISH,
      payload: Schema.Struct({ id: Schema.String, text: Schema.NullOr(Schema.String) }),
      result: Schema.Void,
      handler: ({ id, text }) => Effect.sync(() => session?.finish(id, text)),
    }),
  );
});
