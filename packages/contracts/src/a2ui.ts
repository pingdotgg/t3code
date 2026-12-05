import * as Schema from "effect/Schema";

import { IsoDateTime, NonBlankString, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

/**
 * An A2UI surface an agent rendered in a thread. The server stores the current state, so a reload,
 * another client or a phone shows the same surface; the tool call that created it carries only its
 * key. `submitted` locks it after the first action; an agent update opens it again.
 */
export const A2uiSurfaceStatus = Schema.Literals(["open", "submitted"]);
export type A2uiSurfaceStatus = typeof A2uiSurfaceStatus.Type;

export const A2uiSurfaceOrigin = Schema.Union([
  Schema.Struct({ type: Schema.Literal("t3") }),
  /** Embedded `application/a2ui+json` resources from another MCP server's tool result. */
  Schema.Struct({
    type: Schema.Literal("mcp"),
    server: Schema.String,
    tool: Schema.String,
    /** The provider's id for the call, so a call emitted again leaves its surface as it is. */
    callId: Schema.optional(Schema.String),
  }),
]);
export type A2uiSurfaceOrigin = typeof A2uiSurfaceOrigin.Type;

/** How the action reached the agent: as the waiting tool call's result, or as a user message. */
export const A2uiActionDelivery = Schema.Literals(["tool_result", "message"]);
export type A2uiActionDelivery = typeof A2uiActionDelivery.Type;

const A2uiJsonRecord = Schema.Record(Schema.String, Schema.Unknown);

/** The renderer→agent `action` message body. */
export const A2uiActionPayload = Schema.Struct({
  name: NonBlankString,
  surfaceId: Schema.String,
  sourceComponentId: NonBlankString,
  timestamp: IsoDateTime,
  userMessage: Schema.optional(Schema.String),
  context: A2uiJsonRecord,
});
export type A2uiActionPayload = typeof A2uiActionPayload.Type;

export const A2uiSubmission = Schema.Struct({
  action: A2uiActionPayload,
  /** The values the user submitted, which every client shows on the locked surface. */
  dataModel: Schema.optional(A2uiJsonRecord),
  delivery: A2uiActionDelivery,
  submittedAt: IsoDateTime,
  /** Claimed but not yet confirmed as reaching the agent; a restart opens it again. */
  pending: Schema.optional(Schema.Boolean),
});
export type A2uiSubmission = typeof A2uiSubmission.Type;

export const A2uiSurfaceSnapshot = Schema.Struct({
  threadId: ThreadId,
  surfaceKey: NonBlankString,
  surfaceId: Schema.String,
  /** Increments when a deleted surface id is created again, so old tool calls stop showing it. */
  generation: NonNegativeInt,
  /** Increments on every change; an action must name the revision the user saw. */
  revision: NonNegativeInt,
  catalogId: Schema.String,
  sendDataModel: Schema.Boolean,
  components: Schema.Array(A2uiJsonRecord),
  dataModel: A2uiJsonRecord,
  status: A2uiSurfaceStatus,
  /** True while the agent's tool call is blocked waiting for this surface's action. */
  waiting: Schema.Boolean,
  submission: Schema.optional(A2uiSubmission),
  origin: A2uiSurfaceOrigin,
  updatedAt: IsoDateTime,
});
export type A2uiSurfaceSnapshot = typeof A2uiSurfaceSnapshot.Type;

// Surface keys and ids are the agent's and match verbatim; trimming would miss `" form "`.
const A2uiSurfaceTarget = {
  threadId: ThreadId,
  surfaceKey: NonBlankString,
};

export const A2uiSubscribeSurfaceInput = Schema.Struct(A2uiSurfaceTarget);
export type A2uiSubscribeSurfaceInput = typeof A2uiSubscribeSurfaceInput.Type;

/** `surface` is null once the surface is gone, or for a key this server never stored. */
export const A2uiSurfaceStreamEvent = Schema.Struct({
  surface: Schema.NullOr(A2uiSurfaceSnapshot),
});
export type A2uiSurfaceStreamEvent = typeof A2uiSurfaceStreamEvent.Type;

export const A2uiSubmitActionInput = Schema.Struct({
  ...A2uiSurfaceTarget,
  generation: NonNegativeInt,
  revision: NonNegativeInt,
  action: Schema.Struct({
    name: NonBlankString,
    sourceComponentId: NonBlankString,
    timestamp: IsoDateTime,
    userMessage: Schema.optional(Schema.String),
    context: A2uiJsonRecord,
  }),
  /**
   * The surface's data model when the user acted. The server keeps it so every client shows the
   * answer; the agent receives it only when it set `sendDataModel`.
   */
  dataModel: Schema.optional(A2uiJsonRecord),
  creationSource: Schema.Literals(["web", "mobile"]),
});
export type A2uiSubmitActionInput = typeof A2uiSubmitActionInput.Type;

export const A2uiSubmitActionResult = Schema.Struct({
  /**
   * `submitted`: this action won and reached the agent. `already_submitted`: another client's
   * action won first. `stale`: the agent changed the surface since this client saw it.
   */
  outcome: Schema.Literals(["submitted", "already_submitted", "stale"]),
  delivery: Schema.optional(A2uiActionDelivery),
});
export type A2uiSubmitActionResult = typeof A2uiSubmitActionResult.Type;

export const A2uiSurfaceErrorReason = Schema.Literals([
  "not-found",
  "too-large",
  "delivery-failed",
  "request-failed",
]);
export type A2uiSurfaceErrorReason = typeof A2uiSurfaceErrorReason.Type;

export class A2uiSurfaceError extends Schema.TaggedError<A2uiSurfaceError>()("A2uiSurfaceError", {
  threadId: ThreadId,
  reason: A2uiSurfaceErrorReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-found":
        return "This interactive surface no longer exists.";
      case "too-large":
        return "The form's data is too large to send.";
      case "delivery-failed":
        return "The answer could not be sent to the agent.";
      case "request-failed":
        return "The interactive surface request failed.";
    }
  }
}
