import {
  deriveWorkflowGroups,
  isTerminalSubagentStatus,
  projectedSubagentsToRuntime,
  workflowOpeningHeadline,
  type RuntimeSubagent,
  type WorkflowOpening as RuntimeWorkflowOpening,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  type OrchestrationV2Subagent,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";

/** One agent of a workflow, as apps/web's WorkflowMemberRow and its tooltip read it. */
export const WorkflowMember = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: OrchestrationV2TurnItemStatus,
  /** apps/web's row detail: the error, result or progress once settled, else the progress. */
  detail: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  speed: Schema.NullOr(Schema.String),
  progress: Schema.NullOr(Schema.String),
  /** What the tooltip shows as its result: the result, else the error. */
  result: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  /** The member's own thread, which its row opens; null while it has none. */
  childThreadId: Schema.NullOr(ThreadId),
});
export type WorkflowMember = typeof WorkflowMember.Type;

/**
 * apps/web's WorkflowOpeningBlock: a workflow thread's script message drawn as the workflow's
 * plan, its headline resolved, with the phases (only those with members) and their agents.
 */
export const WorkflowOpening = Schema.Struct({
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  /** "N agents · N working · …"; null before the coordinator row lists any. */
  agents: Schema.NullOr(Schema.String),
  script: Schema.String,
  driver: Schema.NullOr(Schema.String),
  /** The coordinator's provider; apps/web draws member rows only once it is known. */
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  phases: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      title: Schema.String,
      settledCount: Schema.Number,
      members: Schema.Array(WorkflowMember),
    }),
  ),
  unphasedMembers: Schema.Array(WorkflowMember),
});
export type WorkflowOpening = typeof WorkflowOpening.Type;

const memberOf = (member: RuntimeSubagent): WorkflowMember => ({
  id: member.id,
  title: member.title,
  status: member.status,
  detail:
    (isTerminalSubagentStatus(member.status)
      ? (member.error ?? member.result ?? member.progress)
      : member.progress
    )
      ?.replace(/`/g, "")
      .replace(/\s+/g, " ")
      .trim() || null,
  model: member.model,
  effort: member.effort,
  speed: member.speed ?? null,
  progress: member.progress,
  result: member.result ?? member.error,
  startedAt: member.startedAt,
  completedAt: member.completedAt,
  childThreadId: member.childThreadId === null ? null : ThreadId.make(member.childThreadId),
});

/**
 * apps/web resolveWorkflowOpening, past the gate the snapshot already passed (the thread opens
 * with a workflow script): the coordinator row on the parent names the workflow and lists its
 * agents. `parentSubagents` is null until the parent's rows load.
 */
export function resolveWorkflowOpening(
  input: {
    readonly threadId: ThreadId;
    readonly messageId: string;
    readonly script: string;
    readonly parentSubagents: ReadonlyArray<OrchestrationV2Subagent> | null;
  },
  m: M,
): WorkflowOpening {
  const coordinator = input.parentSubagents?.find(
    (subagent) => subagent.childThreadId === input.threadId,
  );
  const opening: RuntimeWorkflowOpening = {
    messageId: input.messageId,
    script: input.script,
    name: coordinator?.workflow?.name ?? null,
    description: coordinator?.title ?? null,
    driver: coordinator?.driver ?? null,
    providerInstanceId: coordinator?.providerInstanceId ?? null,
    group:
      coordinator?.workflow === undefined
        ? null
        : (deriveWorkflowGroups(projectedSubagentsToRuntime([coordinator]), m)[0] ?? null),
  };
  const headline = workflowOpeningHeadline(opening, m);
  return {
    ...headline,
    script: opening.script,
    driver: opening.driver,
    providerInstanceId: opening.providerInstanceId,
    phases: (opening.group?.phases ?? [])
      .filter((phase) => phase.members.length > 0)
      .map((phase) => ({
        index: phase.index,
        title: phase.title,
        settledCount: phase.settledCount,
        members: phase.members.map(memberOf),
      })),
    unphasedMembers: (opening.group?.unphasedMembers ?? []).map(memberOf),
  };
}
