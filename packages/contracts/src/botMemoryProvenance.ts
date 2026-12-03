import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotId } from "./bot.ts";

export const BotMemoryProposalCategory = Schema.Literals(["fact", "preference", "lesson"]);
export type BotMemoryProposalCategory = typeof BotMemoryProposalCategory.Type;

export const BotMemoryProposalStatus = Schema.Literals(["pending", "accepted", "deleted"]);
export type BotMemoryProposalStatus = typeof BotMemoryProposalStatus.Type;

export const BotMemoryProposalProvenance = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optionalKey(Schema.String),
  sourceLabel: Schema.optionalKey(Schema.String),
  /** True when the proposing run read untrusted external input, such as a webhook or issue. */
  fromUntrustedInput: Schema.Boolean,
});
export type BotMemoryProposalProvenance = typeof BotMemoryProposalProvenance.Type;

export const BotMemoryProposal = Schema.Struct({
  id: TrimmedNonEmptyString,
  botId: BotId,
  projectId: ProjectId,
  mode: Schema.Literals(["append", "replace"]),
  category: BotMemoryProposalCategory,
  text: TrimmedNonEmptyString,
  provenance: BotMemoryProposalProvenance,
  status: BotMemoryProposalStatus,
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type BotMemoryProposal = typeof BotMemoryProposal.Type;

export const BotMemoryProposalListInput = Schema.Struct({
  botId: Schema.optionalKey(BotId),
  includeResolved: Schema.optionalKey(Schema.Boolean),
});
export type BotMemoryProposalListInput = typeof BotMemoryProposalListInput.Type;

export const BotMemoryProposalListResult = Schema.Struct({
  proposals: Schema.Array(BotMemoryProposal),
  /**
   * Current MEMORY.md text of bots that have a pending replace-mode proposal
   * in `proposals`, so a reviewer can see what the replacement overwrites.
   */
  memoryByBotId: Schema.optionalKey(Schema.Record(BotId, Schema.String)),
});
export type BotMemoryProposalListResult = typeof BotMemoryProposalListResult.Type;

export const BotMemoryProposalAcceptInput = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
});
export type BotMemoryProposalAcceptInput = typeof BotMemoryProposalAcceptInput.Type;

export const BotMemoryProposalAcceptResult = Schema.Struct({
  proposal: BotMemoryProposal,
  memoryBytes: Schema.Int,
});
export type BotMemoryProposalAcceptResult = typeof BotMemoryProposalAcceptResult.Type;

export const BotMemoryProposalDeleteInput = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
});
export type BotMemoryProposalDeleteInput = typeof BotMemoryProposalDeleteInput.Type;

export const BotMemoryProposalDeleteResult = Schema.Struct({
  proposal: BotMemoryProposal,
});
export type BotMemoryProposalDeleteResult = typeof BotMemoryProposalDeleteResult.Type;

export class BotMemoryProposalError extends Schema.TaggedError<BotMemoryProposalError>()(
  "BotMemoryProposalError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/**
 * The note as it lands in MEMORY.md: the text itself plus where it came from, so a later
 * reader can judge how much to trust it instead of treating it as the bot's own voice.
 */
export function formatMemoryProposalCitation(
  proposal: Pick<BotMemoryProposal, "category" | "text" | "provenance">,
): string {
  const run = proposal.provenance.runId === undefined ? "" : `, run ${proposal.provenance.runId}`;
  return `${proposal.text.trim()} (source: thread ${proposal.provenance.threadId}${run})`;
}

/**
 * An accept applies exactly one proposal: append adds it after the memory that is there,
 * replace makes it the whole memory. Nothing else about the file moves.
 */
export function mergeAcceptedMemory(
  currentMemory: string,
  proposal: Pick<BotMemoryProposal, "mode" | "category" | "text" | "provenance">,
): string {
  const note = formatMemoryProposalCitation(proposal);
  if (proposal.mode === "replace") return note;
  const current = currentMemory.trim();
  return current.length === 0 ? note : `${current}\n\n${note}`;
}
