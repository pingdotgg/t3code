// Tandem's pill and cards where the desktop app draws them instead of the desktop helper: on Windows,
// whose helper has no windows of its own. Newline-delimited JSON over its own pair of file descriptors.
import * as Schema from "effect/Schema";

import { TandemCard, TandemListeningState, TandemSessionHelperEvent } from "./tandemSession.ts";

/** The helper's ops of the same names (docs/internals/19_desktop-control.md#helper-contract). */
export const TandemSurfaceOp = Schema.Union([
  /** The live session begins or ends, and the pill with it. */
  Schema.Struct({ op: Schema.Literal("voice"), session: Schema.Boolean }),
  Schema.Struct({
    op: Schema.Literal("session-pill"),
    sleeping: Schema.optionalKey(Schema.Boolean),
    asking: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ op: Schema.Literal("status"), working: Schema.Boolean, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("card"), card: TandemCard }),
  Schema.Struct({ op: Schema.Literal("card-clear"), cardId: Schema.String }),
  /** Empty `text` closes it. */
  Schema.Struct({ op: Schema.Literal("reader"), title: Schema.String, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("listening"), on: Schema.Boolean }),
  /** Opens the pill's composer. */
  Schema.Struct({ op: Schema.Literal("launcher") }),
  /** The agent has the pointer, so its clicks must go to what is under the pill. */
  Schema.Struct({ op: Schema.Literal("pointer-passthrough"), on: Schema.Boolean }),
  /** The agent types, so the keyboard goes to the user's app while the user types to Tandem. */
  Schema.Struct({ op: Schema.Literal("keyboard-passthrough"), on: Schema.Boolean }),
]);
export type TandemSurfaceOp = typeof TandemSurfaceOp.Type;

export const TandemSurfaceRequest = Schema.Struct({ id: Schema.Int, request: TandemSurfaceOp });
export type TandemSurfaceRequest = typeof TandemSurfaceRequest.Type;

export const TandemSurfaceReply = Schema.Struct({
  id: Schema.Int,
  ok: Schema.Boolean,
  /** Why not, in words for the agent and the user. */
  error: Schema.optionalKey(Schema.String),
  /** For `listening`: what the microphone does now. */
  listening: Schema.optionalKey(Schema.Boolean),
});
export type TandemSurfaceReply = typeof TandemSurfaceReply.Type;

export const TandemSurfaceEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal("listening"), state: TandemListeningState }),
  Schema.Struct({ event: Schema.Literal("opened") }),
  Schema.Struct({ event: Schema.Literal("closed") }),
  Schema.Struct({
    event: Schema.Literal("prompt"),
    text: Schema.String,
    /** Counts the user's requests. */
    generation: Schema.Int,
  }),
  /** The pill's Stop. */
  Schema.Struct({ event: Schema.Literal("stop") }),
  TandemSessionHelperEvent,
]);
export type TandemSurfaceEvent = typeof TandemSurfaceEvent.Type;

export const TandemSurfaceLine = Schema.Union([TandemSurfaceReply, TandemSurfaceEvent]);
export type TandemSurfaceLine = typeof TandemSurfaceLine.Type;
