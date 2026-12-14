import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId } from "./bots.ts";
import { ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";

/**
 * A bot's routines run as its owner and spend the owner's budget, so a turn its owner did not
 * start cannot change them. The bot proposes them instead, and the owner approves or discards
 * the whole proposal.
 */

const MAX_ROUTINES_PER_PROPOSAL = 10;

/**
 * One routine as proposed: a new one, or an edit of `taskId`, which must be the bot's own. Kept to
 * what the owner needs to judge it; a model override or cost cap is set on the routine after.
 */
export const BotRoutineProposalItem = Schema.Struct({
  taskId: Schema.optionalKey(ScheduledTaskId),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
  schedule: ScheduledTaskUpsertSchedule,
  timeZone: Schema.optionalKey(TrimmedNonEmptyString),
  expiresAt: Schema.optionalKey(IsoDateTime),
  runsRemaining: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type BotRoutineProposalItem = typeof BotRoutineProposalItem.Type;

export const BotRoutineProposalItems = Schema.Array(BotRoutineProposalItem).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_ROUTINES_PER_PROPOSAL),
);

export const BotRoutineProposalStatus = Schema.Literals(["pending", "approved", "discarded"]);
export type BotRoutineProposalStatus = typeof BotRoutineProposalStatus.Type;

export const BotRoutineProposal = Schema.Struct({
  id: TrimmedNonEmptyString,
  botId: BotId,
  status: BotRoutineProposalStatus,
  /** Who the proposing turn acted for, as its channel named them. */
  requestedBy: Schema.String,
  reason: Schema.NullOr(Schema.String),
  routines: Schema.Array(BotRoutineProposalItem),
  /** The routine each approved item made or changed, in order. */
  createdTaskIds: Schema.Array(ScheduledTaskId),
  createdAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
});
export type BotRoutineProposal = typeof BotRoutineProposal.Type;

export const BotRoutineProposalsInput = Schema.Struct({ botId: BotId });
export type BotRoutineProposalsInput = typeof BotRoutineProposalsInput.Type;

/** A bot's pending proposals, oldest first. */
export const BotRoutineProposalsResult = Schema.Struct({
  proposals: ForwardCompatibleArray(BotRoutineProposal),
});
export type BotRoutineProposalsResult = typeof BotRoutineProposalsResult.Type;

export const BotRoutineProposalDecideInput = Schema.Struct({
  botId: BotId,
  proposalId: TrimmedNonEmptyString,
});
export type BotRoutineProposalDecideInput = typeof BotRoutineProposalDecideInput.Type;
