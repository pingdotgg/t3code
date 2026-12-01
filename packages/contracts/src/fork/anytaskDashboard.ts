import * as Effect from "effect/Effect";
import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";

export const AnytaskState = Schema.Literals(["todo", "in_progress", "blocked", "done"]);
export type AnytaskState = typeof AnytaskState.Type;

export const AnytaskTaskId = Schema.String.check(Schema.isPattern(/^t-[1-9][0-9]*$/));
export type AnytaskTaskId = typeof AnytaskTaskId.Type;

/** Summary streamed over RPC without the Markdown body; full body is loaded on demand. */
export const AnytaskSummary = Schema.Struct({
  id: AnytaskTaskId,
  title: Schema.String,
  /** Older servers omit `overview`; decode missing keys as `null`. */
  overview: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  state: AnytaskState,
  projects: Schema.Array(Schema.String),
  threadKey: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
  ask: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  hasBody: Schema.Boolean,
});
export type AnytaskSummary = typeof AnytaskSummary.Type;

export const AnytaskSnapshotStatus = Schema.Literals(["ready", "unavailable", "error"]);
export type AnytaskSnapshotStatus = typeof AnytaskSnapshotStatus.Type;

export const AnytaskSnapshot = Schema.Struct({
  status: AnytaskSnapshotStatus,
  tasks: Schema.Array(AnytaskSummary),
  /** Total completed task count across the store, or `null` when done tasks were omitted. */
  totalDoneCount: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  message: Schema.NullOr(Schema.String),
});
export type AnytaskSnapshot = typeof AnytaskSnapshot.Type;

export const AnytaskTaskDetail = Schema.Struct({
  id: AnytaskTaskId,
  updatedAt: Schema.String,
  body: Schema.String,
});
export type AnytaskTaskDetail = typeof AnytaskTaskDetail.Type;

export const AnytaskTaskReadStatus = Schema.Literals(["ok", "not_found", "error"]);
export type AnytaskTaskReadStatus = typeof AnytaskTaskReadStatus.Type;

export const AnytaskTaskReadResult = Schema.Struct({
  status: AnytaskTaskReadStatus,
  detail: Schema.NullOr(AnytaskTaskDetail),
  message: Schema.NullOr(Schema.String),
});
export type AnytaskTaskReadResult = typeof AnytaskTaskReadResult.Type;

export const ANYTASK_WS_METHODS = {
  getBoard: "fork.anytask.getBoard",
  readTask: "fork.anytask.readTask",
} as const;

export const AnytaskGetBoardInput = Schema.Struct({});
export type AnytaskGetBoardInput = typeof AnytaskGetBoardInput.Type;

export const AnytaskReadTaskInput = Schema.Struct({
  id: AnytaskTaskId,
});
export type AnytaskReadTaskInput = typeof AnytaskReadTaskInput.Type;

export const WsAnytaskGetBoardRpc = Rpc.make(ANYTASK_WS_METHODS.getBoard, {
  payload: AnytaskGetBoardInput,
  success: AnytaskSnapshot,
  error: EnvironmentAuthorizationError,
});

export const WsAnytaskReadTaskRpc = Rpc.make(ANYTASK_WS_METHODS.readTask, {
  payload: AnytaskReadTaskInput,
  success: AnytaskTaskReadResult,
  error: EnvironmentAuthorizationError,
});
