// @effect-diagnostics nodeBuiltinImport:off -- Fire-and-forget osascript call; no output to stream or parse.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { SHOW_SYSTEM_NOTIFICATION_CHANNEL } from "../channels.ts";

// macOS denies notifications to apps without an Apple-issued signature (local and fork builds),
// so those post through osascript, which macOS always lets notify.
const SCRIPT = [
  "on run argv",
  "display notification (item 2 of argv) with title (item 1 of argv)",
  "end run",
];

function systemNotificationArgs(title: string, body: string): Array<string> {
  return [...SCRIPT.flatMap((line) => ["-e", line]), title, body];
}

export const showSystemNotification = DesktopIpc.makeIpcMethod({
  channel: SHOW_SYSTEM_NOTIFICATION_CHANNEL,
  payload: Schema.Struct({
    title: Schema.String.check(Schema.isMaxLength(200)),
    body: Schema.String.check(Schema.isMaxLength(1_000)),
  }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.showSystemNotification")(function* ({ title, body }) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin") return;
    NodeChildProcess.execFile("osascript", systemNotificationArgs(title, body), () => undefined);
  }),
});
