import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { SpaceBlockId, SpacePageId, StableId } from "./spacesCore.ts";
import { SpaceCommentDispatchMode } from "./spacesComments.ts";

export const SPACE_ACTOR_LABEL_MAX = 64;
export const SPACE_REVISION_BLOCK_IDS_MAX = 50;
export const SPACE_PAGE_SESSIONS_MAX = 50;
export const SPACE_AGENT_ASK_LIMITS = {
  maxPromptChars: 2000,
  maxQuoteChars: 1024,
  maxLanguageChars: 64,
} as const;

/** Who saved a revision. The transport assigns it (RPC is a user, MCP is an agent); payloads never carry it. */
export const SpaceActor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    threadId: Schema.optionalKey(ThreadId),
    label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(SPACE_ACTOR_LABEL_MAX))),
    /** Written by a server sync, not an agent: named by `label`, with nothing to review. */
    sync: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
export type SpaceActor = typeof SpaceActor.Type;

export const SpacePageRevisionsInput = Schema.Struct({
  environmentId: EnvironmentId,
  pageId: SpacePageId,
});
export type SpacePageRevisionsInput = typeof SpacePageRevisionsInput.Type;
export const SpacePageRevisionEntry = Schema.Struct({
  revision: NonNegativeInt,
  createdAt: IsoDateTime,
  /** Null when the actor is unknown: saved before actors were recorded, or by background work. */
  actor: Schema.NullOr(SpaceActor),
  blockIds: Schema.Array(SpaceBlockId).check(Schema.isMaxLength(SPACE_REVISION_BLOCK_IDS_MAX)),
  /** Blocks the revision touched; greater than blockIds.length when ids were not kept. */
  blockCount: NonNegativeInt,
});
export type SpacePageRevisionEntry = typeof SpacePageRevisionEntry.Type;
export const SpacePageRevisionsResult = Schema.Struct({
  pageId: SpacePageId,
  revision: NonNegativeInt,
  /** Newest first; every retained revision. */
  entries: Schema.Array(SpacePageRevisionEntry),
});
export type SpacePageRevisionsResult = typeof SpacePageRevisionsResult.Type;

export const SpacePageSessionReason = Schema.Literals(["referenced", "asked", "comment", "edited"]);
export type SpacePageSessionReason = typeof SpacePageSessionReason.Type;
export const SpacePageSessionsInput = Schema.Union([
  Schema.Struct({ environmentId: EnvironmentId, pageId: SpacePageId }),
  Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
]);
export type SpacePageSessionsInput = typeof SpacePageSessionsInput.Type;
export const SpacePageSession = Schema.Struct({
  pageId: SpacePageId,
  threadId: ThreadId,
  reasons: Schema.Array(SpacePageSessionReason).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  lastAt: IsoDateTime,
});
export type SpacePageSession = typeof SpacePageSession.Type;
export const SpacePageSessionsResult = Schema.Struct({
  /** Newest lastAt first. */
  items: Schema.Array(SpacePageSession).check(Schema.isMaxLength(SPACE_PAGE_SESSIONS_MAX)),
});
export type SpacePageSessionsResult = typeof SpacePageSessionsResult.Type;

export const SpaceAgentAskAction = Schema.Literals([
  "improve",
  "shorten",
  "fix_grammar",
  "summarize",
  "translate",
  "draft",
]);
export type SpaceAgentAskAction = typeof SpaceAgentAskAction.Type;
export const SpaceAgentAskInput = Schema.Struct({
  environmentId: EnvironmentId,
  /** Client-minted; the same id is the same send. */
  requestId: StableId,
  pageId: SpacePageId,
  /** Absent: the whole page. */
  blockId: Schema.optionalKey(SpaceBlockId),
  quote: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SPACE_AGENT_ASK_LIMITS.maxQuoteChars),
    ),
  ),
  prompt: Schema.String.check(Schema.isMaxLength(SPACE_AGENT_ASK_LIMITS.maxPromptChars)),
  action: Schema.optionalKey(SpaceAgentAskAction),
  language: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SPACE_AGENT_ASK_LIMITS.maxLanguageChars),
    ),
  ),
  mode: SpaceCommentDispatchMode,
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
    Schema.Struct({ kind: Schema.Literal("new"), projectId: ProjectId }),
  ]),
  creationSource: Schema.Literals(["web", "mobile"]),
  /** Only for a new session: the harness and model it starts with. Absent: the project default. */
  modelSelection: Schema.optionalKey(ModelSelection),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.prompt.trim().length > 0 || input.action !== undefined) &&
      (input.action === "translate") === (input.language !== undefined) &&
      !(input.action === "draft" && (input.blockId !== undefined || input.mode !== "edit")),
  ),
);
export type SpaceAgentAskInput = typeof SpaceAgentAskInput.Type;
export const SpaceAgentAskResult = Schema.Struct({
  status: Schema.Literal("sent"),
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
});
export type SpaceAgentAskResult = typeof SpaceAgentAskResult.Type;
