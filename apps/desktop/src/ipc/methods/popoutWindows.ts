import {
  DesktopPopoutBrowserSendInputSchema,
  DesktopPopoutBrowserStreamInputSchema,
  DesktopPopoutFocusTargetSchema,
  DesktopPopoutSetOpenInputSchema,
  DesktopPopoutWindowsStartupStateSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import {
  makePopoutBrowserMirror,
  type PopoutBrowserMirror,
} from "../../preview/PopoutBrowserMirror.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const installPopoutWindowsIpc = Effect.fn("desktop.ipc.popoutWindows.install")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const previewManager = yield* PreviewManager.PreviewManager;
  const mirror: PopoutBrowserMirror = yield* makePopoutBrowserMirror({
    electronWindow,
    previewManager,
    frameChannel: IpcChannels.POPOUT_BROWSER_FRAME_CHANNEL,
  });

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.POPOUT_CONSUME_STARTUP_STATE_CHANNEL,
      payload: Schema.Void,
      result: DesktopPopoutWindowsStartupStateSchema,
      handler: Effect.fn("desktop.ipc.popoutWindows.consumeStartupState")(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        return yield* desktopWindow.consumePopoutStartupState;
      }),
    }),
  );

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.POPOUT_SET_OPEN_CHANNEL,
      payload: DesktopPopoutSetOpenInputSchema,
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.popoutWindows.setOpen")(function* ({ kind, open }) {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.setPopoutWindowOpen(kind, open);
      }),
    }),
  );

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.POPOUT_FOCUS_WINDOW_CHANNEL,
      payload: DesktopPopoutFocusTargetSchema,
      result: Schema.Boolean,
      handler: Effect.fn("desktop.ipc.popoutWindows.focus")(function* (target) {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        return yield* desktopWindow.focusPopoutOrMainWindow(target);
      }),
    }),
  );

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.POPOUT_BROWSER_SET_STREAM_CHANNEL,
      payload: DesktopPopoutBrowserStreamInputSchema,
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.popoutWindows.setBrowserStream")(function* ({
        tabId,
        active,
      }) {
        yield* mirror.setStreamActive(tabId, active);
      }),
    }),
  );

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.POPOUT_BROWSER_SEND_INPUT_CHANNEL,
      payload: DesktopPopoutBrowserSendInputSchema,
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.popoutWindows.sendBrowserInput")(function* ({
        tabId,
        input,
      }) {
        yield* mirror.sendInput(tabId, input);
      }),
    }),
  );
});
