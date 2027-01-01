import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/** A merge or close command an agent ran, with the pull requests it names. */
export interface AgentPullRequestEnd {
  readonly named: ReadonlySet<number> | "any";
  readonly succeeded: boolean;
  /** When a command that may only have armed auto-merge ended. The host made any later merge. */
  readonly autoMergeArmedAt?: number;
}

/**
 * Each thread's merge and close commands, by item. One stays while it runs and, if it succeeded,
 * until the read at its end is done. That read ends the watch without a wake, so a goal must not
 * pause for the watch meanwhile.
 */
export class AgentPullRequestEnds extends Context.Service<
  AgentPullRequestEnds,
  { readonly byThread: Map<ThreadId, Map<string, AgentPullRequestEnd>> }
>()("t3/orchestration-v2/AgentPullRequestEnds") {}

export const layer = Layer.sync(AgentPullRequestEnds, () => ({ byThread: new Map() }));

export const endsPullRequest = ({ named }: AgentPullRequestEnd, number: number) =>
  named === "any" || named.has(number);

/** Whether a command that ended made this merge or close, rather than the host's auto-merge. */
export const madeByAgent = (
  { succeeded, autoMergeArmedAt }: AgentPullRequestEnd,
  mergedAt: string | null | undefined,
) =>
  succeeded &&
  !(autoMergeArmedAt !== undefined && mergedAt && Date.parse(mergedAt) > autoMergeArmedAt);
