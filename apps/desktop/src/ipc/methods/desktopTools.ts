import {
  DesktopNotchIslandChat,
  DesktopNotchIslandSnapshot,
  DesktopNotchIslandState,
  DesktopQuickChatState,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isQuickChatShortcut, MINI_CHAT_PREFIX } from "@t3tools/shared/quickChat";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import { createKeepAwakeController } from "../../keepAwake.ts";
import { createQuickChatController } from "../../quickChatShortcut.ts";
import { expandMiniChat } from "../../miniChatWindow.ts";
import { DesktopNotchIsland } from "../../notchIsland/DesktopNotchIsland.ts";
import { DesktopAppSettings } from "../../settings/DesktopAppSettings.ts";
import { DesktopWindow } from "../../window/DesktopWindow.ts";
import * as Channels from "../channels.ts";
import { DesktopIpc, makeIpcMethod } from "../DesktopIpc.ts";

export const installDesktopTools = Effect.fn("desktop.ipc.installDesktopTools")(function* () {
  const ipc = yield* DesktopIpc;
  const settings = yield* DesktopAppSettings;
  const windows = yield* DesktopWindow;
  const island = yield* DesktopNotchIsland;
  const initial = yield* settings.get;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const pollPower = (listener: () => void) => {
    const fiber = runFork(
      Effect.sleep("15 seconds").pipe(Effect.andThen(Effect.sync(listener)), Effect.forever),
    );
    return () => fiber.interruptUnsafe();
  };
  const awake = createKeepAwakeController(
    Electron.powerMonitor,
    Electron.powerSaveBlocker,
    (yield* HostProcess.Platform) === "darwin" ? undefined : pollPower,
  );
  awake.setEnabled(initial.keepAwakeOnAC);
  const toggle = Effect.gen(function* () {
    const main = yield* windows.ensureMain;
    const send = () => {
      if (!main.isDestroyed()) main.webContents.send(Channels.QUICK_CHAT_TOGGLE);
    };
    if (main.webContents.isLoadingMainFrame()) main.webContents.once("did-finish-load", send);
    else send();
  }).pipe(Effect.ignore);
  const electron = yield* ElectronWindow;
  let tracked: Electron.WebContents | undefined;
  const clearActivity = () => {
    awake.setActivity(false);
    runFork(island.publishSnapshot(null));
  };
  const detach = () => {
    if (tracked && !tracked.isDestroyed()) {
      tracked.off("render-process-gone", clearActivity);
      tracked.off("did-navigate", clearActivity);
      tracked.off("destroyed", clearActivity);
    }
    tracked = undefined;
  };
  // Renderer cleanup does not run after a crash or a reload.
  const trackRenderer = Effect.gen(function* () {
    const main = yield* electron.main;
    if (Option.isNone(main) || main.value.isDestroyed() || tracked === main.value.webContents)
      return;
    detach();
    tracked = main.value.webContents;
    tracked.on("render-process-gone", clearActivity);
    tracked.on("did-navigate", clearActivity);
    tracked.once("destroyed", clearActivity);
  });
  const quick = createQuickChatController(Electron.globalShortcut, () => runFork(toggle));
  let state = quick.setShortcut(initial.quickChatShortcut);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      detach();
      quick.dispose();
      awake.dispose();
    }),
  );
  yield* island.start;
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.NOTCH_STATE,
      payload: Schema.Void,
      result: DesktopNotchIslandState,
      handler: () => island.getState,
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.NOTCH_ENABLE,
      payload: Schema.Boolean,
      result: DesktopNotchIslandState,
      handler: island.setEnabled,
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.NOTCH_SNAPSHOT,
      payload: Schema.NullOr(DesktopNotchIslandSnapshot),
      result: Schema.Void,
      handler: island.publishSnapshot,
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.NOTCH_CHAT,
      payload: Schema.NullOr(DesktopNotchIslandChat),
      result: Schema.Void,
      handler: island.publishChat,
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.QUICK_CHAT_STATE,
      payload: Schema.Void,
      result: DesktopQuickChatState,
      handler: () => Effect.succeed(state),
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.QUICK_CHAT_SET,
      payload: Schema.NullOr(Schema.String.check(Schema.makeFilter(isQuickChatShortcut))),
      result: DesktopQuickChatState,
      handler: Effect.fn("desktop.quickChat.setShortcut")(function* (shortcut) {
        yield* settings.setDesktopTools({ quickChatShortcut: shortcut });
        state = quick.setShortcut(shortcut);
        return state;
      }),
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.QUICK_CHAT_EXPAND,
      payload: Schema.String,
      result: Schema.Void,
      handler: Effect.fn("desktop.quickChat.expand")(function* (name) {
        if (!name.startsWith(MINI_CHAT_PREFIX)) return;
        const child = yield* windows.threadPopout(name);
        if (Option.isSome(child))
          expandMiniChat(
            child.value,
            Electron.screen.getDisplayMatching(child.value.getBounds()).workArea,
          );
      }),
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.AWAKE_STATE,
      payload: Schema.Void,
      result: Schema.Boolean,
      handler: () =>
        trackRenderer.pipe(
          Effect.andThen(settings.get),
          Effect.map((s) => s.keepAwakeOnAC),
        ),
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.AWAKE_SET,
      payload: Schema.Boolean,
      result: Schema.Boolean,
      handler: Effect.fn("desktop.keepAwake.setEnabled")(function* (enabled) {
        yield* settings.setDesktopTools({ keepAwakeOnAC: enabled });
        awake.setEnabled(enabled);
        return enabled;
      }),
    }),
  );
  yield* ipc.handle(
    makeIpcMethod({
      channel: Channels.AWAKE_ACTIVITY,
      payload: Schema.Boolean,
      result: Schema.Void,
      handler: (active) => Effect.sync(() => awake.setActivity(active)),
    }),
  );
});
