import {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadTextDelta,
  OrchestrationV2GetArchivedShellSnapshotInput,
} from "./orchestrationV2Domain.ts";
import { withRecordIdTable } from "./orchestrationV2IdTable.ts";

import * as Schema from "effect/Schema";

import * as SchemaGetter from "effect/SchemaGetter";

import {
  ForwardCompatibleUnion,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

import {
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetFullThreadDiffResult,
  OrchestrationGetTurnDiffInput,
  OrchestrationGetTurnDiffResult,
} from "./checkpointDiff.ts";

import {
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  isUnknownTurnItem,
  projectedTurnItemArray,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2Command,
  knownDomainEventTypes,
} from "./orchestrationV2Domain.ts";

import {
  OrchestrationV2SubscribeCommandOutputInput,
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2SubscribePromptSuggestionInput,
  OrchestrationV2PromptSuggestion,
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2ThreadLaunchResult,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2GetThreadProjectionInput,
  OrchestrationV2SubscribeShellInput,
  OrchestrationV2GetThreadFamilyInput,
  OrchestrationV2ThreadFamily,
  OrchestrationV2GetThreadTitlesInput,
  OrchestrationV2ThreadTitles,
  OrchestrationV2ThreadLinkMetadata,
  OrchestrationV2GetWorktreeThreadIdsInput,
  OrchestrationV2GetOlderSettledThreadsInput,
  OrchestrationV2OlderSettledThreadsPage,
  OrchestrationV2WorktreeThreadIds,
  OrchestrationV2SubscribeThreadInput,
  OrchestrationV2StopWorkflowInput,
  OrchestrationV2ForceStopThreadInput,
  OrchestrationV2ForceStopThreadResult,
  OrchestrationV2GetWorkflowScriptInput,
  OrchestrationV2GetWorkflowScriptResult,
  OrchestrationV2GetNativeChildWorkInput,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2GetTurnItemInput,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
} from "./orchestrationV2Operations.ts";

/**
 * Server-side only: set it on a response for a client that opted in, and the
 * `withRecordIdTable` codec sends that response with an ID table.
 */
const IdTableMarker = Schema.optionalKey(Schema.Literal(true));

/** Keep historyCursor opaque; resume events with afterSequence = snapshotSequence. */
export const OrchestrationV2ThreadBoundedSnapshot = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    projection: OrchestrationV2ThreadProjection,
    historyCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    latestLocalTurnOrdinal: Schema.NullOr(NonNegativeInt),
    /**
     * Set only for clients that opted in: `projection.turnItems` omits the items
     * of local visible rows, which lead the full list. Clients must restore them
     * with `boundedSnapshotProjection` before using the projection.
     */
    turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
    idTable: IdTableMarker,
  }),
  () => "projection",
);

export type OrchestrationV2ThreadBoundedSnapshot = typeof OrchestrationV2ThreadBoundedSnapshot.Type;

export const OrchestrationV2ThreadHistoryPage = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    items: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItem,
      OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
      })),
    ),
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    /** Records of the page's subagent items, which a bounded snapshot can omit. */
    subagents: Schema.optionalKey(Schema.Array(OrchestrationV2Subagent)),
    /** Records of the page's message items, which a bounded snapshot can omit. */
    messages: Schema.optionalKey(Schema.Array(OrchestrationV2ConversationMessage)),
    /** Present when a `view=work` page honored a deferred-turn (`dt`) cursor. */
    deferredTurn: Schema.optionalKey(Schema.Literal(true)),
    /** The page ends before the request's cursor: rows between them are not in it. */
    detached: Schema.optionalKey(Schema.Literal(true)),
    /** True when the page lacks a human user turn and an earlier human user message (or human user turn, if the page already includes a human steer) exists before `nextCursor`. */
    hasEarlierUserMessage: Schema.optionalKey(Schema.Literal(true)),
    idTable: IdTableMarker,
  }),
  () => null,
);

export type OrchestrationV2ThreadHistoryPage = typeof OrchestrationV2ThreadHistoryPage.Type;

// Skip unknown event or turn-item types while advancing the resume cursor.
const OrchestrationV2UnknownThreadStreamEvent = Schema.Struct({
  kind: Schema.Literal("event"),
  sequence: NonNegativeInt,
  event: Schema.Struct({
    type: Schema.String,
    payload: Schema.optional(Schema.Unknown),
  }).check(
    Schema.makeFilter(
      (event) =>
        !knownDomainEventTypes.has(event.type) ||
        (event.type === "turn-item.updated" && isUnknownTurnItem(event.payload)) ||
        "A known event type must decode in full.",
    ),
  ),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      kind: Schema.Literal("unknown-event"),
      sequence: NonNegativeInt,
      eventType: Schema.String,
    }),
    {
      decode: SchemaGetter.transform((item) => ({
        kind: "unknown-event" as const,
        sequence: item.sequence,
        eventType: item.event.type,
      })),
      encode: SchemaGetter.forbidden(() => "Servers never send unknown thread events."),
    },
  ),
);

export const OrchestrationV2ThreadStreamItem = withRecordIdTable(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("synchronized"),
    }),
    Schema.Struct({
      kind: Schema.Literal("snapshot"),
      snapshotSequence: NonNegativeInt,
      projection: OrchestrationV2ThreadProjection,
      historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
      hasMoreHistory: Schema.optionalKey(Schema.Boolean),
      latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
      turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
      idTable: IdTableMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("event"),
      sequence: NonNegativeInt,
      event: OrchestrationV2DomainEvent,
    }),
    ...OrchestrationV2ThreadTextDelta.members,
    OrchestrationV2UnknownThreadStreamEvent,
  ]),
  (item) => (item.kind === "snapshot" ? "projection" : undefined),
);

export type OrchestrationV2ThreadStreamItem = typeof OrchestrationV2ThreadStreamItem.Type;

export const OrchestrationV2RpcSchemas = {
  searchThread: {
    input: OrchestrationV2SearchThreadInput,
    output: OrchestrationV2SearchThreadResult,
  },
  dispatchCommand: {
    input: OrchestrationV2Command,
    output: OrchestrationV2DispatchCommandResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  getArchivedShellSnapshot: {
    input: OrchestrationV2GetArchivedShellSnapshotInput,
    output: OrchestrationV2ArchivedShellSnapshot,
  },
  getThreadFamily: {
    input: OrchestrationV2GetThreadFamilyInput,
    output: OrchestrationV2ThreadFamily,
  },
  getThreadTitles: {
    input: OrchestrationV2GetThreadTitlesInput,
    output: OrchestrationV2ThreadTitles,
  },
  getThreadLinkMetadata: {
    input: OrchestrationV2GetThreadTitlesInput,
    output: Schema.Record(ThreadId, OrchestrationV2ThreadLinkMetadata),
  },
  getWorktreeThreadIds: {
    input: OrchestrationV2GetWorktreeThreadIdsInput,
    output: OrchestrationV2WorktreeThreadIds,
  },
  getOlderSettledThreads: {
    input: OrchestrationV2GetOlderSettledThreadsInput,
    output: OrchestrationV2OlderSettledThreadsPage,
  },
  getThreadProjection: {
    input: OrchestrationV2GetThreadProjectionInput,
    output: OrchestrationV2ThreadProjection,
  },
  stopWorkflow: {
    input: OrchestrationV2StopWorkflowInput,
    output: Schema.Void,
  },
  forceStopThread: {
    input: OrchestrationV2ForceStopThreadInput,
    output: OrchestrationV2ForceStopThreadResult,
  },
  getWorkflowScript: {
    input: OrchestrationV2GetWorkflowScriptInput,
    output: OrchestrationV2GetWorkflowScriptResult,
  },
  getNativeChildWork: {
    input: OrchestrationV2GetNativeChildWorkInput,
    output: OrchestrationV2GetNativeChildWorkResult,
  },
  getTurnItem: {
    input: OrchestrationV2GetTurnItemInput,
    output: OrchestrationV2GetTurnItemResult,
  },
  launchThread: {
    input: OrchestrationV2ThreadLaunchInput,
    output: OrchestrationV2ThreadLaunchResult,
  },
  subscribeShell: {
    input: OrchestrationV2SubscribeShellInput,
    output: OrchestrationV2ShellStreamItem,
  },
  subscribeThread: {
    input: OrchestrationV2SubscribeThreadInput,
    output: OrchestrationV2ThreadStreamItem,
  },
  subscribeCommandOutput: {
    input: OrchestrationV2SubscribeCommandOutputInput,
    output: OrchestrationV2CommandOutputFrame,
  },
  subscribePromptSuggestion: {
    input: OrchestrationV2SubscribePromptSuggestionInput,
    output: OrchestrationV2PromptSuggestion,
  },
} as const;
