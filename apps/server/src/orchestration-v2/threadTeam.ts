import {
  isListedThreadLineage,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ProviderInstanceId,
} from "@t3tools/contracts";

const memberLine = (member: ModelSelection, providerName: string | undefined) => {
  const target = JSON.stringify({
    providerInstanceId: member.instanceId,
    model: member.model,
    ...(member.options === undefined || member.options.length === 0
      ? {}
      : { options: member.options }),
  });
  return `- ${providerName ?? member.instanceId} · ${member.model}: ${target}`;
};

/**
 * What the lead agent of a thread with a team reads after the user's words on each turn, so a
 * compacted conversation or an edited team still reaches it. Delegated work never leads a team.
 */
export const threadTeamBrief = (
  thread: Pick<OrchestrationV2AppThread, "team" | "lineage">,
  providerName: (instanceId: ProviderInstanceId) => string | undefined,
): string | undefined => {
  const team = thread.team ?? [];
  if (team.length === 0 || !isListedThreadLineage(thread.lineage)) return undefined;
  return [
    "<k2_team>",
    "The user gave this thread a team, and you lead it. Split the work into tasks, give each to the member that suits it with `delegate_task` and that member's `target`, check what comes back against the code, and give fixes to a member with a new `delegate_task`. Do parts yourself when that is quicker. A small request needs no member.",
    ...team.map((member) => memberLine(member, providerName(member.instanceId))),
    'A member sees only its `task`, so write each one to stand alone. Members work in your checkout: give members that run at once separate files, or `isolation:"worktree"`.',
    "</k2_team>",
  ].join("\n");
};
