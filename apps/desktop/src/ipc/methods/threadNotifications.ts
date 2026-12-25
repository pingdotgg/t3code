import { DesktopThreadNotification } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopThreadNotifications from "../../app/DesktopThreadNotifications.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as Channels from "../channels.ts";

export const show = DesktopIpc.makeIpcMethod({
  channel: Channels.SHOW_THREAD_NOTIFICATION_CHANNEL,
  payload: DesktopThreadNotification,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.threadNotifications.show")(function* (input) {
    return yield* (yield* DesktopThreadNotifications.DesktopThreadNotifications).show(input);
  }),
});

export const close = DesktopIpc.makeIpcMethod({
  channel: Channels.CLOSE_THREAD_NOTIFICATION_CHANNEL,
  payload: Schema.NullOr(Schema.String.check(Schema.isUUID(4))),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.threadNotifications.close")(function* (id) {
    yield* (yield* DesktopThreadNotifications.DesktopThreadNotifications).close(id);
  }),
});

export const setReady = DesktopIpc.makeIpcMethod({
  channel: Channels.THREAD_NOTIFICATION_READY_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.threadNotifications.setReady")(function* (ready) {
    yield* (yield* DesktopThreadNotifications.DesktopThreadNotifications).setRendererReady(ready);
  }),
});
