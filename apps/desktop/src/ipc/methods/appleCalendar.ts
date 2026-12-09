import { DesktopCalendarEventsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as AppleCalendar from "../../calendar/AppleCalendar.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const appleCalendarEvents = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.APPLE_CALENDAR_EVENTS_CHANNEL,
  payload: Schema.Void,
  result: DesktopCalendarEventsSchema,
  handler: Effect.fn("desktop.ipc.appleCalendar.events")(function* () {
    return yield* (yield* AppleCalendar.AppleCalendar).events;
  }),
});
