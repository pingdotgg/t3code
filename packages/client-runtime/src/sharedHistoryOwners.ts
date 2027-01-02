import type {
  AgentSessionProjectCandidate,
  AgentSessionSharedHistory,
} from "@t3tools/contracts/agentSessions";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

/**
 * Each shared history folder these projects have conversations in, with the instance that gets its
 * threads: the picked one, else the server's default.
 */
export function resolveSharedHistoryOwners(
  projects: ReadonlyArray<Pick<AgentSessionProjectCandidate, "sharedHistories">>,
  picked: ReadonlyArray<ProviderInstanceId>,
) {
  const histories = new Map(
    projects.flatMap((project) =>
      (project.sharedHistories ?? []).map((history) => [
        history.providerInstanceIds.join("\0"),
        history,
      ]),
    ),
  );
  return Array.from(histories.values()).flatMap((history) => {
    const owner =
      history.providerInstanceIds.find((instanceId) => picked.includes(instanceId)) ??
      history.providerInstanceIds[0];
    return owner === undefined ? [] : [{ ...history, owner }];
  });
}

/** Replaces the picked instance of one shared history folder and keeps the picks of the others. */
export function pickSharedHistoryOwner(
  picked: ReadonlyArray<ProviderInstanceId>,
  history: AgentSessionSharedHistory,
  owner: ProviderInstanceId,
): ReadonlyArray<ProviderInstanceId> {
  return [
    ...picked.filter((instanceId) => !history.providerInstanceIds.includes(instanceId)),
    owner,
  ];
}
