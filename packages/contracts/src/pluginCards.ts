import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { PluginLiveCliSession } from "./cliSessions.ts";
import { JarvisCard } from "./jarvis.ts";

/** Format `${kind}:${key}`; the source picks the key. */
export const PluginCardId = TrimmedNonEmptyString;
export type PluginCardId = typeof PluginCardId.Type;

export const PluginCardKind = Schema.Literals([
  "dispatch.decision",
  "dispatch.plan",
  "dispatch.verify",
  "dispatch.runProgress",
  "livecheck.result",
  "livecheck.progress",
  "iter8.round",
  "gitty.push",
  "gitty.conflict",
  "jarvis.proposal",
  "reviewdesk.queue",
]);
export type PluginCardKind = typeof PluginCardKind.Type;

export const PluginStepState = Schema.Literals(["done", "running", "failed", "pending", "stale"]);
export type PluginStepState = typeof PluginStepState.Type;

export const PluginCheckState = Schema.Literals([
  "pass",
  "fail",
  "stale",
  "running",
  "pending",
  "skipped",
]);
export type PluginCheckState = typeof PluginCheckState.Type;

export const PluginCardErrorReason = Schema.Literals([
  "unknown-card",
  "unknown-option",
  "unknown-action",
  "unknown-asset",
  "decision-closed",
  "not-this-chat",
  "terminal-only",
  "answer-in-progress",
  "dp-missing",
  "dp-incompatible",
  "dp-failed",
  "run-not-found",
  "run-closed",
  "message-refused",
  "message-not-found",
  "message-not-cancellable",
  "message-not-retryable",
  "steering-unavailable",
  "initiative-closed",
  "drop-in-progress",
  "pair-incomplete",
  "pair-close-refused",
  "close-in-progress",
  "message-not-in-transcript",
  "chat-quote-invalid",
  "protected-decision",
  "consult-missing",
  "close-refused",
  "close-target-changed",
  "close-outcome-unknown",
  "reopen-refused",
  "reopen-in-progress",
  "reopen-outcome-unknown",
  "placement-conflict",
  "board-card-closed",
  "placement-unreadable",
  "source-failed",
  "unavailable",
  "jarvis-unavailable",
  "jarvis-card-changed",
  "jarvis-action-failed",
  "jarvis-refused",
  "jarvis-outcome-unknown",
]);
export type PluginCardErrorReason = typeof PluginCardErrorReason.Type;

const PLUGIN_CARD_ERROR_MESSAGES = {
  "unknown-card": "This card is no longer in the chat.",
  "unknown-option": "That option is not part of this decision.",
  "unknown-action": "That action is not available on this card.",
  "unknown-asset": "That image is not available on this card.",
  "decision-closed": "This decision was already answered or closed.",
  "not-this-chat": "This decision belongs to a different chat.",
  "terminal-only": "This decision can only be answered from a terminal.",
  "answer-in-progress": "This decision is already being answered.",
  "dp-missing": "The tool for recording answers is missing on this machine.",
  "dp-incompatible": "The installed version of dispatch is incompatible.",
  "dp-failed": "Couldn't record your answer.",
  "run-not-found": "This run could not be found.",
  "run-closed": "This run has already closed.",
  "message-refused": "This message could not be queued.",
  "message-not-found": "This message could not be found.",
  "message-not-cancellable": "This message can no longer be cancelled.",
  "message-not-retryable": "This message is in a state that prevents retrying it.",
  "steering-unavailable": "Steering is unavailable on this server.",
  "initiative-closed": "This initiative has already closed.",
  "drop-in-progress": "This initiative is already being dropped.",
  "pair-incomplete": "Dispatch still lists unfinished work for this pair.",
  "pair-close-refused": "Dispatch refused to close this pair.",
  "close-in-progress": "This pair is already being closed.",
  "message-not-in-transcript": "The answer message has not reached the chat transcript yet.",
  "chat-quote-invalid": "The answer message could not be quoted from the chat transcript.",
  "protected-decision": "This decision is protected and cannot be answered from here.",
  "consult-missing": "Dispatch found no consult covering this checkout.",
  "close-refused": "Dispatch refused to close this initiative.",
  "close-target-changed": "This initiative's checkout changed since you opened the close dialog.",
  "close-outcome-unknown": "RuCode could not confirm whether dispatch closed this initiative.",
  "reopen-refused": "Dispatch refused to reopen this initiative.",
  "reopen-in-progress": "This initiative is already being reopened.",
  "reopen-outcome-unknown": "RuCode could not confirm whether dispatch reopened this initiative.",
  "placement-conflict": "The board changed since you last loaded it.",
  "board-card-closed": "This initiative is closed, so its card stays in Done until it is reopened.",
  "placement-unreadable": "The board's saved placements could not be read.",
  "source-failed": "The plugin data for this card could not be read.",
  unavailable: "Plugin cards are not available on this server.",
  "jarvis-unavailable": "Jarvis isn't reachable, so nothing ran.",
  "jarvis-card-changed": "This card changed or was already decided, so nothing ran.",
  "jarvis-action-failed": "Jarvis ran it and it failed.",
  "jarvis-refused": "Jarvis refused to run it.",
  "jarvis-outcome-unknown": "Jarvis may have run it; the outcome isn't known yet.",
} as const satisfies Record<PluginCardErrorReason, string>;

export class PluginCardError extends Schema.TaggedError<PluginCardError>()("PluginCardError", {
  reason: PluginCardErrorReason,
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    const base = PLUGIN_CARD_ERROR_MESSAGES[this.reason];
    return this.reason === "dp-failed" || this.detail === undefined || this.detail === ""
      ? base
      : `${base} ${this.detail}`;
  }
}

export const PluginCardPlacement = Schema.Union([
  Schema.Struct({ type: Schema.Literal("turnItem"), turnItemId: TurnItemId }),
  Schema.Struct({ type: Schema.Literal("time"), at: IsoDateTime }),
]);
export type PluginCardPlacement = typeof PluginCardPlacement.Type;

export const PluginCardAction = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    type: Schema.Literal("message"),
    message: Schema.String,
  }),
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    type: Schema.Literal("command"),
  }),
]);
export type PluginCardAction = typeof PluginCardAction.Type;

const cardBase = {
  id: PluginCardId,
  threadId: ThreadId,
  placement: PluginCardPlacement,
  updatedAt: IsoDateTime,
  actions: Schema.Array(PluginCardAction),
};

export const PluginDecisionAnswerProgress = Schema.Struct({
  attemptId: Schema.optionalKey(Schema.String),
  optionKey: Schema.String,
  status: Schema.Literals(["posting", "recording", "failed"]),
  reason: Schema.NullOr(PluginCardErrorReason),
  detail: Schema.NullOr(Schema.String),
});
export type PluginDecisionAnswerProgress = typeof PluginDecisionAnswerProgress.Type;

export const DispatchDecisionCardData = Schema.Struct({
  decisionId: Schema.String,
  dir: Schema.String,
  decisionKind: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({ key: Schema.String, label: Schema.String, recommended: Schema.Boolean }),
  ),
  defaultKey: Schema.NullOr(Schema.String),
  state: Schema.Literals(["open", "answered", "defaulted", "superseded"]),
  choice: Schema.NullOr(Schema.String),
  chosenBy: Schema.NullOr(Schema.String),
  chosenVia: Schema.NullOr(Schema.String),
  raisedAt: IsoDateTime,
  applyAfter: Schema.NullOr(IsoDateTime),
  resolvedAt: Schema.NullOr(IsoDateTime),
  needsPerson: Schema.Boolean,
  protection: Schema.NullOr(Schema.Literals(["outward", "always-ask"])),
  initiative: Schema.NullOr(Schema.String),
  part: Schema.String,
  wave: Schema.Number,
  phase: Schema.NullOr(Schema.String),
  answerable: Schema.Literals(["yes", "terminal-only"]),
  answer: Schema.NullOr(PluginDecisionAnswerProgress),
});
export type DispatchDecisionCardData = typeof DispatchDecisionCardData.Type;
export const DispatchDecisionCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("dispatch.decision"),
  data: DispatchDecisionCardData,
});
export type DispatchDecisionCard = typeof DispatchDecisionCard.Type;

/**
 * No default the agent will go with on its own: needs-person, protected, or raised without one.
 * The card and the sidebar's waiting state both read this, so they cannot disagree.
 */
export const decisionWaitsOnPerson = (
  data: Pick<DispatchDecisionCardData, "needsPerson" | "protection" | "defaultKey" | "applyAfter">,
): boolean =>
  data.needsPerson ||
  data.protection !== null ||
  data.defaultKey === null ||
  data.applyAfter === null;

export const DispatchPlanCardData = Schema.Struct({
  task: Schema.String,
  specPath: Schema.String,
  dir: Schema.String,
  status: Schema.String,
  wave: Schema.Struct({ current: Schema.Number, total: Schema.Number }),
  phases: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      wave: Schema.Number,
      tier: Schema.String,
      status: Schema.String,
      risk: Schema.Boolean,
    }),
  ),
  initiative: Schema.NullOr(Schema.String),
  part: Schema.NullOr(Schema.String),
});
export type DispatchPlanCardData = typeof DispatchPlanCardData.Type;
export const DispatchPlanCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("dispatch.plan"),
  data: DispatchPlanCardData,
});
export type DispatchPlanCard = typeof DispatchPlanCard.Type;

export const DispatchVerifyCardData = Schema.Struct({
  task: Schema.String,
  specPath: Schema.String,
  dir: Schema.String,
  revision: Schema.NullOr(Schema.String),
  checks: Schema.Array(
    Schema.Struct({ name: Schema.String, summary: Schema.String, state: PluginCheckState }),
  ),
});
export type DispatchVerifyCardData = typeof DispatchVerifyCardData.Type;
export const DispatchVerifyCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("dispatch.verify"),
  data: DispatchVerifyCardData,
});
export type DispatchVerifyCard = typeof DispatchVerifyCard.Type;

export const DispatchRunProgressCardData = Schema.Struct({
  runId: Schema.String,
  dir: Schema.String,
  part: Schema.String,
  wave: Schema.Number,
  initiative: Schema.NullOr(Schema.String),
  spec: Schema.String,
  outcome: Schema.Literals(["running", "passed", "failed", "aborted"]),
  reason: Schema.NullOr(Schema.String),
  phases: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      state: PluginStepState,
      attempt: Schema.NullOr(Schema.Number),
    }),
  ),
  phasesTotal: Schema.Number,
  startedAt: IsoDateTime,
  settledAt: Schema.NullOr(IsoDateTime),
  costUsd: Schema.NullOr(Schema.Number),
});
export type DispatchRunProgressCardData = typeof DispatchRunProgressCardData.Type;
export const DispatchRunProgressCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("dispatch.runProgress"),
  data: DispatchRunProgressCardData,
});
export type DispatchRunProgressCard = typeof DispatchRunProgressCard.Type;

export const LivecheckResultCardData = Schema.Struct({
  runId: Schema.String,
  runDir: Schema.String,
  target: Schema.String,
  verdict: Schema.Literals(["pass", "fail", "blocked", "error"]),
  summary: Schema.String,
  judge: Schema.NullOr(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      label: Schema.String,
      state: PluginStepState,
      assetId: Schema.NullOr(Schema.String),
    }),
  ),
  failedStepIndex: Schema.NullOr(Schema.Number),
  finishedAt: Schema.NullOr(IsoDateTime),
});
export type LivecheckResultCardData = typeof LivecheckResultCardData.Type;
export const LivecheckResultCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("livecheck.result"),
  data: LivecheckResultCardData,
});
export type LivecheckResultCard = typeof LivecheckResultCard.Type;

export const LivecheckProgressCardData = Schema.Struct({
  runId: Schema.String,
  runDir: Schema.String,
  target: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      label: Schema.String,
      state: PluginStepState,
      durationMs: Schema.NullOr(Schema.Number),
    }),
  ),
  currentStep: Schema.NullOr(Schema.Number),
  totalSteps: Schema.Number,
  heartbeatAt: Schema.NullOr(IsoDateTime),
  latestAssetId: Schema.NullOr(Schema.String),
});
export type LivecheckProgressCardData = typeof LivecheckProgressCardData.Type;
export const LivecheckProgressCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("livecheck.progress"),
  data: LivecheckProgressCardData,
});
export type LivecheckProgressCard = typeof LivecheckProgressCard.Type;

export const Iter8RoundCardData = Schema.Struct({
  round: Schema.Number,
  page: Schema.String,
  pagePath: Schema.NullOr(Schema.String),
  notes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      state: Schema.Literals(["open", "resolved"]),
      author: Schema.NullOr(Schema.String),
      anchor: Schema.NullOr(Schema.String),
    }),
  ),
});
export type Iter8RoundCardData = typeof Iter8RoundCardData.Type;
export const Iter8RoundCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("iter8.round"),
  data: Iter8RoundCardData,
});
export type Iter8RoundCard = typeof Iter8RoundCard.Type;

export const GittyPushCardData = Schema.Struct({
  branch: Schema.String,
  batches: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      state: PluginStepState,
      commit: Schema.NullOr(Schema.String),
    }),
  ),
  mergeRequest: Schema.NullOr(
    Schema.Struct({
      url: Schema.NullOr(Schema.String),
      number: Schema.NullOr(Schema.Number),
      draft: Schema.Boolean,
      additions: Schema.NullOr(Schema.Number),
      deletions: Schema.NullOr(Schema.Number),
      pipeline: Schema.Literals(["none", "running", "passed", "failed"]),
    }),
  ),
});
export type GittyPushCardData = typeof GittyPushCardData.Type;
export const GittyPushCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("gitty.push"),
  data: GittyPushCardData,
});
export type GittyPushCard = typeof GittyPushCard.Type;

export const GittyConflictCardData = Schema.Struct({
  file: Schema.String,
  base: Schema.NullOr(Schema.String),
  sides: Schema.Array(Schema.Struct({ label: Schema.String, summary: Schema.String })),
  resolutions: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      label: Schema.String,
      predictedOutcome: Schema.String,
    }),
  ),
});
export type GittyConflictCardData = typeof GittyConflictCardData.Type;
export const GittyConflictCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("gitty.conflict"),
  data: GittyConflictCardData,
});
export type GittyConflictCard = typeof GittyConflictCard.Type;

export const JarvisProposalCardData = Schema.Struct({ card: JarvisCard });
export type JarvisProposalCardData = typeof JarvisProposalCardData.Type;
export const JarvisProposalCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("jarvis.proposal"),
  data: JarvisProposalCardData,
});
export type JarvisProposalCard = typeof JarvisProposalCard.Type;

export const ReviewdeskQueueRow = Schema.Struct({
  ref: Schema.String,
  title: Schema.String,
  url: Schema.String,
  role: Schema.Literals(["author", "reviewer"]),
  turn: Schema.NullOr(
    Schema.Struct({ who: Schema.Literals(["you", "them"]), name: Schema.String }),
  ),
  why: Schema.NullOr(Schema.Struct({ text: Schema.String, at: Schema.NullOr(IsoDateTime) })),
  ballSince: IsoDateTime,
});
export type ReviewdeskQueueRow = typeof ReviewdeskQueueRow.Type;

export const ReviewdeskQueueCardData = Schema.Struct({
  status: Schema.Literals(["ok", "failed"]),
  rows: Schema.Array(ReviewdeskQueueRow).check(Schema.isMaxLength(50)),
  total: NonNegativeInt,
  readAt: IsoDateTime,
});
export type ReviewdeskQueueCardData = typeof ReviewdeskQueueCardData.Type;
export const ReviewdeskQueueCard = Schema.Struct({
  ...cardBase,
  kind: Schema.Literal("reviewdesk.queue"),
  data: ReviewdeskQueueCardData,
});
export type ReviewdeskQueueCard = typeof ReviewdeskQueueCard.Type;

export const PluginCard = Schema.Union([
  DispatchDecisionCard,
  DispatchPlanCard,
  DispatchVerifyCard,
  DispatchRunProgressCard,
  LivecheckResultCard,
  LivecheckProgressCard,
  Iter8RoundCard,
  GittyPushCard,
  GittyConflictCard,
  JarvisProposalCard,
  ReviewdeskQueueCard,
]);
export type PluginCard = typeof PluginCard.Type;

export const PluginThreadCards = Schema.Struct({
  threadId: ThreadId,
  cards: Schema.Array(PluginCard),
});
export type PluginThreadCards = typeof PluginThreadCards.Type;

export const PluginAgentRole = Schema.Literals([
  "driver",
  "supervisor",
  "executor",
  "reviewer",
  "fixer",
  "judge",
  "other",
]);
export type PluginAgentRole = typeof PluginAgentRole.Type;

export const PluginAgentRun = Schema.Struct({
  engine: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  role: PluginAgentRole,
  part: Schema.NullOr(Schema.String),
});
export type PluginAgentRun = typeof PluginAgentRun.Type;

export const PluginAgentTally = Schema.Struct({
  engine: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  runs: Schema.Number,
  roles: Schema.Array(Schema.Struct({ role: PluginAgentRole, runs: Schema.Number })),
});
export type PluginAgentTally = typeof PluginAgentTally.Type;

export const PluginAgentRunsSoFar = Schema.Struct({
  runs: Schema.Number,
  byModel: Schema.Array(PluginAgentTally),
  complete: Schema.Boolean,
});
export type PluginAgentRunsSoFar = typeof PluginAgentRunsSoFar.Type;

/** `soFar` is null where only the running agents are computed. */
export const PluginInitiativeAgents = Schema.Struct({
  running: Schema.Array(PluginAgentRun),
  soFar: Schema.NullOr(PluginAgentRunsSoFar),
});
export type PluginInitiativeAgents = typeof PluginInitiativeAgents.Type;

export const PluginLiveInitiative = Schema.Struct({
  slug: Schema.String,
  title: Schema.NullOr(Schema.String),
  closed: Schema.Boolean,
  wave: Schema.Struct({
    current: Schema.Number,
    total: Schema.Number,
    partsSettled: Schema.Number,
    partsTotal: Schema.Number,
  }),
  settled: Schema.Struct({ count: Schema.Number, total: Schema.Number }),
  running: Schema.Number,
  openDecisions: Schema.Number,
  spend: Schema.Struct({
    usd: Schema.NullOr(Schema.Number),
    state: Schema.Literals(["exact", "estimated", "incomplete", "unknown"]),
    ceilingUsd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  }),
  agents: Schema.optionalKey(PluginInitiativeAgents),
  orchestratorThreadId: Schema.NullOr(ThreadId),
  asOf: IsoDateTime,
  parts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.NullOr(Schema.String),
      wave: Schema.Number,
      status: Schema.String,
      threadIds: Schema.Array(ThreadId),
    }),
  ),
  lastLedgerEventAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  lastDecisionActivityAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** The checkout `dp initiative close --dir` reads its consult check from. */
  checkout: Schema.optionalKey(Schema.NullOr(Schema.String)),
  repoRoots: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type PluginLiveInitiative = typeof PluginLiveInitiative.Type;

export const PluginLiveChild = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["run", "child"]),
  initiative: Schema.NullOr(Schema.String),
  part: Schema.String,
  wave: Schema.Number,
  phase: Schema.NullOr(Schema.String),
  state: Schema.Literals(["running", "settled", "failed", "aborted"]),
  threadId: Schema.NullOr(ThreadId),
  dir: Schema.String,
  startedAt: Schema.NullOr(IsoDateTime),
  updatedAt: Schema.NullOr(IsoDateTime),
  costUsd: Schema.NullOr(Schema.Number),
});
export type PluginLiveChild = typeof PluginLiveChild.Type;

export const PluginLiveDecision = Schema.Struct({
  cardId: PluginCardId,
  decisionId: Schema.String,
  dir: Schema.String,
  kind: Schema.String,
  question: Schema.String,
  initiative: Schema.NullOr(Schema.String),
  part: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  needsPerson: Schema.Boolean,
  raisedAt: IsoDateTime,
  applyAfter: Schema.NullOr(IsoDateTime),
  waitsOnPerson: Schema.optionalKey(Schema.Boolean),
});
export type PluginLiveDecision = typeof PluginLiveDecision.Type;

export const PluginSpendState = Schema.Literals(["exact", "estimated", "incomplete", "unknown"]);
export type PluginSpendState = typeof PluginSpendState.Type;

export const PluginRunRole = Schema.Literals(["driver", "supervisor"]);
export type PluginRunRole = typeof PluginRunRole.Type;

export const PluginRunPairState = Schema.Literals([
  "running",
  "degraded",
  "maintenance",
  "closing",
  "closed",
]);
export type PluginRunPairState = typeof PluginRunPairState.Type;

export const PluginRunFlagKind = Schema.Literals([
  "needs-person",
  "driver-waiting",
  "status-stale",
  "heartbeat-late",
  "spend-near-ceiling",
  "run-done",
  "arm-missing",
  "watch-missing",
  "other",
]);
export type PluginRunFlagKind = typeof PluginRunFlagKind.Type;

export const PluginRunFlag = Schema.Struct({ kind: PluginRunFlagKind, raw: Schema.String });
export type PluginRunFlag = typeof PluginRunFlag.Type;

export const PluginRunRoleState = Schema.Struct({
  role: PluginRunRole,
  sessionId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  incarnation: Schema.Number,
  incarnations: Schema.Number,
  threadIds: Schema.Array(ThreadId),
  model: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  paneId: Schema.NullOr(Schema.String),
  attachCommand: Schema.NullOr(Schema.String),
});
export type PluginRunRoleState = typeof PluginRunRoleState.Type;

export const PluginRunCheckIn = Schema.Struct({ at: IsoDateTime, text: Schema.String });
export type PluginRunCheckIn = typeof PluginRunCheckIn.Type;

export const PluginRunSpend = Schema.Struct({
  usd: Schema.NullOr(Schema.Number),
  ceilingUsd: Schema.NullOr(Schema.Number),
  state: PluginSpendState,
  asOf: Schema.NullOr(IsoDateTime),
});
export type PluginRunSpend = typeof PluginRunSpend.Type;

export const PluginRunMessageId = TrimmedNonEmptyString;
export type PluginRunMessageId = typeof PluginRunMessageId.Type;

export const PluginRunMessageStatus = Schema.Literals([
  "queued",
  "sending",
  "delivered",
  "unconfirmed",
  "failed",
  "stuck",
  "cancelled",
]);
export type PluginRunMessageStatus = typeof PluginRunMessageStatus.Type;

export const PluginRunMessageReason = Schema.Literals([
  "busy",
  "waiting-on-terminal",
  "composer-not-empty",
  "operation-in-progress",
  "role-unbound",
  "unsettled-send",
  "ambiguous",
  "target-missing",
  "terminal-unavailable",
  "tool-missing",
  "not-confirmed",
  "refused",
  "dp-missing",
  "dp-incompatible",
  "dp-failed",
  "run-closed",
]);
export type PluginRunMessageReason = typeof PluginRunMessageReason.Type;

export const PluginRunMessage = Schema.Struct({
  id: PluginRunMessageId,
  slug: Schema.String,
  to: PluginRunRole,
  text: Schema.String,
  sentText: Schema.NullOr(Schema.String),
  filePath: Schema.NullOr(Schema.String),
  attachmentCount: Schema.Number,
  status: PluginRunMessageStatus,
  reason: Schema.NullOr(PluginRunMessageReason),
  detail: Schema.NullOr(Schema.String),
  targetSessionId: Schema.NullOr(Schema.String),
  attempts: Schema.Number,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
});
export type PluginRunMessage = typeof PluginRunMessage.Type;

export const PluginRun = Schema.Struct({
  slug: Schema.String,
  dir: Schema.String,
  state: PluginRunPairState,
  stateReason: Schema.NullOr(Schema.String),
  stateAt: Schema.NullOr(IsoDateTime),
  admission: Schema.Literals(["open", "closed"]),
  done: Schema.Boolean,
  needsPersonCount: Schema.Number,
  flags: Schema.Array(PluginRunFlag),
  flagsAt: Schema.NullOr(IsoDateTime),
  lastCheckIn: Schema.NullOr(PluginRunCheckIn),
  spend: PluginRunSpend,
  roles: Schema.Struct({ driver: PluginRunRoleState, supervisor: PluginRunRoleState }),
  messages: Schema.Array(PluginRunMessage),
  updatedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type PluginRun = typeof PluginRun.Type;

export const PluginDispatchToolStatus = Schema.Literals([
  "ok",
  "missing",
  "incompatible",
  "failed",
]);
export type PluginDispatchToolStatus = typeof PluginDispatchToolStatus.Type;

export const PluginDispatchReadiness = Schema.Struct({
  checkedAt: IsoDateTime,
  dp: Schema.Struct({
    status: PluginDispatchToolStatus,
    path: Schema.NullOr(Schema.String),
    version: Schema.NullOr(Schema.String),
    minimumVersion: Schema.String,
    detail: Schema.NullOr(Schema.String),
  }),
  tmux: Schema.Struct({
    available: Schema.Boolean,
    version: Schema.NullOr(Schema.String),
    reason: Schema.NullOr(Schema.String),
  }),
  claude: Schema.Struct({ found: Schema.Boolean, version: Schema.NullOr(Schema.String) }),
  messaging: Schema.Struct({ usable: Schema.Boolean, reason: Schema.NullOr(Schema.String) }),
  steering: Schema.Struct({
    available: Schema.Boolean,
    reason: Schema.NullOr(PluginRunMessageReason),
  }),
});
export type PluginDispatchReadiness = typeof PluginDispatchReadiness.Type;

export const PluginSummaryAttention = Schema.Struct({
  level: Schema.Literals(["urgent", "warn", "info"]),
  kind: Schema.String,
  text: Schema.String,
  machine: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
});

export const PluginSummaryAllowance = Schema.Struct({
  accountUuid: Schema.String,
  organizationName: Schema.NullOr(Schema.String),
  usedPercentage: Schema.NullOr(Schema.Number),
  resetsAt: Schema.NullOr(Schema.String),
  forecast: Schema.String,
  runsOutAt: Schema.NullOr(Schema.String),
  warning: Schema.Literals(["none", "early", "urgent"]),
  hoursLeft: Schema.NullOr(Schema.Number),
});

export const PluginSummaryPauseCandidate = Schema.Struct({
  machine: Schema.String,
  account: Schema.String,
  initiative: Schema.String,
  usdPerHour: Schema.Number,
  command: Schema.NullOr(Schema.String),
});

export const PluginSummaryMachine = Schema.Struct({
  machine: Schema.String,
  account: Schema.NullOr(Schema.String),
  reachable: Schema.Boolean,
  stale: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

export const PluginDispatchSummary = Schema.Struct({
  hub: Schema.Struct({ machine: Schema.String, account: Schema.String }),
  isHub: Schema.Boolean,
  generatedAt: IsoDateTime,
  attention: Schema.Array(PluginSummaryAttention),
  allowance: Schema.Array(PluginSummaryAllowance),
  pauseCandidates: Schema.Array(PluginSummaryPauseCandidate),
  counts: Schema.Struct({
    needsYou: Schema.Number,
    openPairs: Schema.Number,
    running: Schema.Number,
    queued: Schema.Number,
  }),
  machines: Schema.Array(PluginSummaryMachine),
});
export type PluginDispatchSummary = typeof PluginDispatchSummary.Type;

export const PluginRunAttentionKind = Schema.Literals(["needs-you", "degraded", "done"]);
export type PluginRunAttentionKind = typeof PluginRunAttentionKind.Type;

export const PluginRunAttention = Schema.Struct({
  slug: Schema.String,
  kind: PluginRunAttentionKind,
  threadId: Schema.NullOr(ThreadId),
  at: IsoDateTime,
});
export type PluginRunAttention = typeof PluginRunAttention.Type;

export const PluginBoardColumn = Schema.Literals(["now", "next", "later", "parked"]);
export type PluginBoardColumn = typeof PluginBoardColumn.Type;

/** @public */
export const PLUGIN_BOARD_DEFAULT_COLUMN = "next" satisfies PluginBoardColumn;

export const PluginBoardPlacement = Schema.Struct({
  slug: TrimmedNonEmptyString,
  column: PluginBoardColumn,
  movedAt: IsoDateTime,
});
export type PluginBoardPlacement = typeof PluginBoardPlacement.Type;

export const PluginInitiativeOutcome = Schema.Literals(["verified", "unverified", "dropped"]);
export type PluginInitiativeOutcome = typeof PluginInitiativeOutcome.Type;

export const PluginBoardLane = Schema.Literals(["parked", "later", "next", "now", "done"]);
export type PluginBoardLane = typeof PluginBoardLane.Type;

/** In display order. */
export const PLUGIN_BOARD_LANES: ReadonlyArray<PluginBoardLane> = PluginBoardLane.literals;

/** A card leaves Done this many days after its initiative closed. */
export const PLUGIN_BOARD_DONE_DAYS = 7;

export const PluginBoardCard = Schema.Struct({
  slug: TrimmedNonEmptyString,
  lane: PluginBoardLane,
  /** 0 is the top of its lane. */
  index: NonNegativeInt,
  movedAt: IsoDateTime,
  /** The lane the server moved this card out of without the person asking; null once seen. */
  movedItselfFrom: Schema.NullOr(PluginBoardLane),
  /** The open lane a Done card goes back to when its initiative reopens. */
  returnTo: Schema.NullOr(PluginBoardColumn),
  closedAt: Schema.NullOr(IsoDateTime),
  outcome: Schema.NullOr(PluginInitiativeOutcome),
});
export type PluginBoardCard = typeof PluginBoardCard.Type;

export const PluginBoardState = Schema.Struct({
  revision: NonNegativeInt,
  /** The open lanes' cards, for clients that predate `cards`. */
  placements: Schema.Array(PluginBoardPlacement),
  cards: Schema.optionalKey(Schema.Array(PluginBoardCard)),
  /** The environment's `sidebarAutoSettleAfterDays`; null when quiet-tucking is off. */
  quietAfterDays: Schema.NullOr(Schema.Number),
  /** Why the placement file could not be read; moves are refused while it is set. */
  unreadable: Schema.optionalKey(Schema.String),
});
export type PluginBoardState = typeof PluginBoardState.Type;

export const PluginClosedInitiative = Schema.Struct({
  slug: Schema.String,
  title: Schema.NullOr(Schema.String),
  outcome: PluginInitiativeOutcome,
  closedAt: Schema.NullOr(IsoDateTime),
  /** The evidence or reason recorded on the close event. */
  note: Schema.NullOr(Schema.String),
  repoRoots: Schema.Array(Schema.String),
});
export type PluginClosedInitiative = typeof PluginClosedInitiative.Type;

export const PluginLiveState = Schema.Struct({
  asOf: IsoDateTime,
  initiatives: Schema.Array(PluginLiveInitiative),
  children: Schema.Array(PluginLiveChild),
  decisions: Schema.Array(PluginLiveDecision),
  waitingThreadIds: Schema.Array(ThreadId),
  cliSessions: Schema.optionalKey(Schema.Array(PluginLiveCliSession)),
  runs: Schema.optionalKey(Schema.Array(PluginRun)),
  dispatch: Schema.optionalKey(PluginDispatchReadiness),
  summary: Schema.optionalKey(PluginDispatchSummary),
  closedInitiatives: Schema.optionalKey(Schema.Array(PluginClosedInitiative)),
  board: Schema.optionalKey(PluginBoardState),
  readAt: Schema.optionalKey(IsoDateTime),
  readFailure: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ at: IsoDateTime, detail: Schema.String })),
  ),
});
export type PluginLiveState = typeof PluginLiveState.Type;

export const PluginInitiativeBoardInput = Schema.Struct({ slug: TrimmedNonEmptyString });
export type PluginInitiativeBoardInput = typeof PluginInitiativeBoardInput.Type;

export const PluginInitiativePartStatus = Schema.Literals([
  "planned",
  "briefed",
  "specced",
  "queued",
  "running",
  "gating",
  "gate-fail",
  "gate-pass",
  "mr-open",
  "merged",
]);
export type PluginInitiativePartStatus = typeof PluginInitiativePartStatus.Type;

export const PluginInitiativeCost = Schema.Struct({
  usd: Schema.NullOr(Schema.Number),
  state: PluginSpendState,
});
export type PluginInitiativeCost = typeof PluginInitiativeCost.Type;

export const PluginInitiativePhase = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: PluginStepState,
  attempt: Schema.NullOr(Schema.Number),
});
export type PluginInitiativePhase = typeof PluginInitiativePhase.Type;

export const PluginInitiativeGateCheck = Schema.Struct({
  id: Schema.String,
  state: PluginCheckState,
  summary: Schema.String,
});
export type PluginInitiativeGateCheck = typeof PluginInitiativeGateCheck.Type;

export const PluginInitiativeGate = Schema.Struct({
  state: Schema.Literals(["running", "passed", "failed"]),
  at: Schema.NullOr(IsoDateTime),
  checks: Schema.Array(PluginInitiativeGateCheck),
});
export type PluginInitiativeGate = typeof PluginInitiativeGate.Type;

export const PluginInitiativeMergeRequest = Schema.Struct({
  ref: Schema.String,
  url: Schema.NullOr(Schema.String),
  number: Schema.NullOr(Schema.Number),
});
export type PluginInitiativeMergeRequest = typeof PluginInitiativeMergeRequest.Type;

export const PluginInitiativePart = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  wave: Schema.Number,
  status: PluginInitiativePartStatus,
  phases: Schema.Array(PluginInitiativePhase),
  gate: Schema.NullOr(PluginInitiativeGate),
  branch: Schema.NullOr(Schema.String),
  mergeRequest: Schema.NullOr(PluginInitiativeMergeRequest),
  cost: PluginInitiativeCost,
  startedAt: Schema.NullOr(IsoDateTime),
  lastEventAt: Schema.NullOr(IsoDateTime),
});
export type PluginInitiativePart = typeof PluginInitiativePart.Type;

export const PluginInitiativeWave = Schema.Struct({
  number: Schema.Number,
  name: Schema.String,
  moreParts: Schema.Number,
  state: Schema.Literals(["done", "active", "waiting"]),
  partsSettled: Schema.Number,
  partsTotal: Schema.Number,
  parts: Schema.Array(PluginInitiativePart),
});
export type PluginInitiativeWave = typeof PluginInitiativeWave.Type;

export const PluginInitiativeDecision = Schema.Struct({
  cardId: PluginCardId,
  decisionId: Schema.String,
  kind: Schema.String,
  question: Schema.String,
  part: Schema.String,
  options: Schema.Array(
    Schema.Struct({ key: Schema.String, label: Schema.String, recommended: Schema.Boolean }),
  ),
  defaultKey: Schema.NullOr(Schema.String),
  applyAfter: Schema.NullOr(IsoDateTime),
  protection: Schema.NullOr(Schema.Literals(["outward", "always-ask"])),
  needsPerson: Schema.Boolean,
  raisedAt: IsoDateTime,
});
export type PluginInitiativeDecision = typeof PluginInitiativeDecision.Type;

export const PluginInitiativeHeadline = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("closed") }),
  Schema.Struct({
    kind: Schema.Literal("needs-you"),
    decisions: Schema.Number,
    part: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("failing"),
    part: Schema.String,
    failedChecks: Schema.Number,
  }),
  Schema.Struct({ kind: Schema.Literal("gating"), part: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("running"),
    part: Schema.String,
    phase: Schema.NullOr(Schema.Struct({ index: Schema.Number, total: Schema.Number })),
    nextPart: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("waiting"), nextPart: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("done") }),
]);
export type PluginInitiativeHeadline = typeof PluginInitiativeHeadline.Type;

export const PluginInitiativeBoard = Schema.Struct({
  slug: Schema.String,
  title: Schema.NullOr(Schema.String),
  closed: Schema.Boolean,
  startedAt: Schema.NullOr(IsoDateTime),
  asOf: IsoDateTime,
  headline: PluginInitiativeHeadline,
  parts: Schema.Struct({ settled: Schema.Number, total: Schema.Number }),
  spend: Schema.Struct({
    usd: Schema.NullOr(Schema.Number),
    state: PluginSpendState,
    ceilingUsd: Schema.NullOr(Schema.Number),
  }),
  agents: Schema.optionalKey(PluginInitiativeAgents),
  currentWave: Schema.Number,
  waves: Schema.Array(PluginInitiativeWave),
  needsYou: Schema.Array(PluginInitiativeDecision),
});
export type PluginInitiativeBoard = typeof PluginInitiativeBoard.Type;

export const PluginCardsThreadInput = Schema.Struct({ threadId: ThreadId });
export type PluginCardsThreadInput = typeof PluginCardsThreadInput.Type;

export const PluginDecisionAnswerInput = Schema.Struct({
  threadId: ThreadId,
  cardId: PluginCardId,
  optionKey: Schema.String,
});
export type PluginDecisionAnswerInput = typeof PluginDecisionAnswerInput.Type;

/** `reused`: the earlier posted message is quoted again instead of posting a second one. */
export const PluginDecisionAnswerResult = Schema.Struct({
  delivery: Schema.Literals(["started", "queued", "reused"]),
});
export type PluginDecisionAnswerResult = typeof PluginDecisionAnswerResult.Type;

export const PluginCardActionInput = Schema.Struct({
  threadId: ThreadId,
  cardId: PluginCardId,
  actionId: Schema.String,
});
export type PluginCardActionInput = typeof PluginCardActionInput.Type;

export const PluginCardAssetInput = Schema.Struct({
  threadId: ThreadId,
  cardId: PluginCardId,
  assetId: Schema.String,
});
export type PluginCardAssetInput = typeof PluginCardAssetInput.Type;

/** The wire is JSON, so the bytes travel as base64; the server caps them at 4 MiB. */
export const PluginCardAsset = Schema.Struct({
  mediaType: Schema.String,
  bytes: Schema.Uint8ArrayFromBase64,
});
export type PluginCardAsset = typeof PluginCardAsset.Type;

export const PluginRunAttachment = Schema.Struct({
  fileName: TrimmedNonEmptyString,
  mediaType: Schema.String,
  bytes: Schema.Uint8ArrayFromBase64,
});
export type PluginRunAttachment = typeof PluginRunAttachment.Type;

export const PluginRunSendInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  to: PluginRunRole,
  text: Schema.String,
  attachments: Schema.optionalKey(Schema.Array(PluginRunAttachment)),
  clientRequestId: TrimmedNonEmptyString,
});
export type PluginRunSendInput = typeof PluginRunSendInput.Type;

export const PluginRunSendResult = Schema.Struct({ message: PluginRunMessage });
export type PluginRunSendResult = typeof PluginRunSendResult.Type;

export const PluginRunMessageRef = Schema.Struct({
  slug: TrimmedNonEmptyString,
  messageId: PluginRunMessageId,
});
export type PluginRunMessageRef = typeof PluginRunMessageRef.Type;

export const PluginInitiativeDropInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type PluginInitiativeDropInput = typeof PluginInitiativeDropInput.Type;

export const PluginInitiativeDropResult = Schema.Struct({
  slug: Schema.String,
  droppedAt: IsoDateTime,
  pairOpen: Schema.Boolean,
});
export type PluginInitiativeDropResult = typeof PluginInitiativeDropResult.Type;

export const PluginPairCloseInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  abandon: Schema.Boolean,
  reason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PluginPairCloseInput = typeof PluginPairCloseInput.Type;

export const PluginPairCloseResult = Schema.Struct({
  slug: Schema.String,
  state: Schema.Literals(["closing", "closed"]),
});
export type PluginPairCloseResult = typeof PluginPairCloseResult.Type;

export const PluginInitiativeCloseInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  outcome: PluginInitiativeOutcome,
  /** Evidence for verified, the reason otherwise. */
  note: TrimmedNonEmptyString,
  /** The checkout the client displayed; the server refuses a close whose checkout differs. */
  dir: Schema.NullOr(TrimmedNonEmptyString),
  consultSkipReason: Schema.optionalKey(TrimmedNonEmptyString),
  /** Set when the Board started the close, so its card moves to Done without a "moved itself" mark. */
  origin: Schema.optionalKey(Schema.Literal("board")),
});
export type PluginInitiativeCloseInput = typeof PluginInitiativeCloseInput.Type;

export const PluginInitiativeCloseResult = Schema.Struct({
  slug: Schema.String,
  outcome: PluginInitiativeOutcome,
  closedAt: IsoDateTime,
  pair: Schema.Literals(["none", "open", "closing", "closed"]),
});
export type PluginInitiativeCloseResult = typeof PluginInitiativeCloseResult.Type;

export const PluginInitiativeReopenInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
  origin: Schema.optionalKey(Schema.Literal("board")),
});
export type PluginInitiativeReopenInput = typeof PluginInitiativeReopenInput.Type;

export const PluginInitiativeReopenResult = Schema.Struct({ slug: Schema.String });
export type PluginInitiativeReopenResult = typeof PluginInitiativeReopenResult.Type;

/** No edit can put a card in Done: only dispatch's own close does. */
export const PluginBoardEdit = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("move"),
    slug: TrimmedNonEmptyString,
    lane: PluginBoardColumn,
    index: NonNegativeInt,
  }),
  /** Puts the card at the top of Next. */
  Schema.Struct({ kind: Schema.Literal("add"), slug: TrimmedNonEmptyString }),
  /** Takes the card off the board; the initiative stays open. */
  Schema.Struct({ kind: Schema.Literal("remove"), slug: TrimmedNonEmptyString }),
  /** Clears the "moved itself" mark, whatever the revision. */
  Schema.Struct({ kind: Schema.Literal("seen"), slug: TrimmedNonEmptyString }),
]);
export type PluginBoardEdit = typeof PluginBoardEdit.Type;

/** The first shape is what clients before board edits send; it moves the card to the column's end. */
export const PluginBoardMoveInput = Schema.Union([
  Schema.Struct({
    slug: TrimmedNonEmptyString,
    column: PluginBoardColumn,
    expectedRevision: NonNegativeInt,
  }),
  Schema.Struct({ edit: PluginBoardEdit, expectedRevision: NonNegativeInt }),
]);
export type PluginBoardMoveInput = typeof PluginBoardMoveInput.Type;

export const PluginBoardMoveResult = Schema.Struct({ revision: NonNegativeInt });
export type PluginBoardMoveResult = typeof PluginBoardMoveResult.Type;

export const CONSULT_SKIP_MIN_WORDS = 3;

export function consultSkipReasonIsValid(reason: string): boolean {
  return reason.split(/\s+/).filter((word) => word !== "").length >= CONSULT_SKIP_MIN_WORDS;
}

// `--flag=value` keeps a note that begins with "-" from being read as another flag.
export function initiativeCloseArgs(input: PluginInitiativeCloseInput): ReadonlyArray<string> {
  return [
    "initiative",
    "close",
    input.slug,
    `--${input.outcome}=${input.note}`,
    ...(input.dir ? [`--dir=${input.dir}`] : []),
    ...(input.consultSkipReason ? [`--consult-skip=${input.consultSkipReason}`] : []),
  ];
}

const PAIR_CLOSE_OPERATOR = "rucode";

/** The confirmation is dp's canonical action string; the dialog the person confirmed names it. */
export function pairCloseArgs(input: PluginPairCloseInput): ReadonlyArray<string> {
  const action = input.abandon ? "close --abandon" : "close";
  return [
    "pair",
    "close",
    input.slug,
    ...(input.abandon ? ["--abandon"] : []),
    ...(input.reason === undefined ? [] : [`--reason=${input.reason}`]),
    `--operator=${PAIR_CLOSE_OPERATOR}`,
    `--confirm=pair ${action} ${input.slug}`,
    "--json",
  ];
}

/** Like `pairCloseArgs`: `--flag=value` keeps a reason that begins with "-" a value. */
export function initiativeReopenArgs(input: PluginInitiativeReopenInput): ReadonlyArray<string> {
  return [
    "initiative",
    "reopen",
    input.slug,
    `--reason=${input.reason}`,
    `--operator=${PAIR_CLOSE_OPERATOR}`,
    `--confirm=initiative reopen ${input.slug}`,
    "--json",
  ];
}

export const PluginRunSessionsInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  role: PluginRunRole,
  beforeIncarnation: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Number),
});
export type PluginRunSessionsInput = typeof PluginRunSessionsInput.Type;

export const PluginRunSession = Schema.Struct({
  incarnation: Schema.Number,
  sessionId: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  endedAt: Schema.NullOr(IsoDateTime),
});
export type PluginRunSession = typeof PluginRunSession.Type;

export const PluginRunSessionsPage = Schema.Struct({
  sessions: Schema.Array(PluginRunSession),
  nextBeforeIncarnation: Schema.NullOr(Schema.Number),
});
export type PluginRunSessionsPage = typeof PluginRunSessionsPage.Type;

// Leave headroom under dp tab send's 4096-byte limit.
/** @public */
export const RUN_MESSAGE_INLINE_MAX_BYTES = 4000;
/** @public */
export const RUN_MESSAGE_MAX_CHARS = 65_536;
/** @public */
export const RUN_MESSAGE_MAX_ATTACHMENTS = 4;
/** @public */
export const RUN_MESSAGE_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** @public */
export const RUN_MESSAGE_NEWLINE_MARKER = " ⏎ ";

export const PluginRunMessageRefusal = Schema.Literals([
  "empty",
  "slash-command",
  "bang-command",
  "too-long",
  "too-many-attachments",
  "attachment-too-large",
]);
export type PluginRunMessageRefusal = typeof PluginRunMessageRefusal.Type;

export function runMessageRefusal(
  text: string,
  attachmentSizes: ReadonlyArray<number> = [],
): PluginRunMessageRefusal | null {
  const trimmed = text.trimStart();
  if (trimmed === "" && attachmentSizes.length === 0) return "empty";
  const typed = flattenRunMessage(trimmed).text;
  if (typed.startsWith("/")) return "slash-command";
  if (typed.startsWith("!")) return "bang-command";
  if (text.length > RUN_MESSAGE_MAX_CHARS) return "too-long";
  if (attachmentSizes.length > RUN_MESSAGE_MAX_ATTACHMENTS) return "too-many-attachments";
  if (attachmentSizes.some((size) => size > RUN_MESSAGE_MAX_ATTACHMENT_BYTES)) {
    return "attachment-too-large";
  }
  return null;
}

export function flattenRunMessage(text: string): {
  readonly text: string;
  readonly flattened: boolean;
} {
  const line = text
    .replace(/[\r\n]+/g, RUN_MESSAGE_NEWLINE_MARKER)
    .replace(/\p{Cc}/gu, " ")
    .trim();
  return { text: line, flattened: line !== text };
}

const runMessageEncoder = new TextEncoder();

export function runMessageDelivery(
  text: string,
  attachmentCount: number,
):
  | { readonly kind: "inline"; readonly text: string; readonly flattened: boolean }
  | { readonly kind: "file" } {
  if (attachmentCount > 0) return { kind: "file" };
  const line = flattenRunMessage(text);
  if (runMessageEncoder.encode(line.text).byteLength > RUN_MESSAGE_INLINE_MAX_BYTES) {
    return { kind: "file" };
  }
  return { kind: "inline", ...line };
}
