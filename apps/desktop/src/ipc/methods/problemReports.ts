import { DetectedProblem } from "@t3tools/contracts/problemReports";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopProblemSpool from "../../app/DesktopProblemSpool.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

/** Problems detected and not yet sent or dismissed, newest first. */
export const listPendingProblems = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_PENDING_PROBLEMS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DetectedProblem),
  handler: Effect.fn("desktop.ipc.problemReports.listPending")(function* () {
    const spool = yield* DesktopProblemSpool.DesktopProblemSpool;
    return yield* spool.pending;
  }),
});

/** Forgets a detected problem once it was sent or the person chose not to send it. */
export const dismissProblem = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISMISS_PROBLEM_CHANNEL,
  payload: Schema.String.check(Schema.isUUID()),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.problemReports.dismiss")(function* (id) {
    const spool = yield* DesktopProblemSpool.DesktopProblemSpool;
    yield* spool.dismiss(id);
  }),
});
