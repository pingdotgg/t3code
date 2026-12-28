import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MAX_TEAM_MEMBERS,
  type OrchestrationV2TeamMode,
  type OrchestrationV2TeamPeerSpeaker,
  type OrchestrationV2TeamPeerBinding,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

export function teamSpeakerLabel(
  peer: OrchestrationV2TeamPeerSpeaker,
  roles: Record<"driver" | "reviewer", string>,
) {
  const { model, instanceId } = peer.modelSelection;
  return [model, instanceId, peer.role && roles[peer.role]].filter(Boolean).join(" · ");
}

export function updateTeamMemberOptions(
  members: readonly ModelSelection[],
  target: ModelSelection,
  options: ModelSelection["options"],
) {
  const updates = new Map(options?.map((option) => [option.id, option]));
  return members.map((member) =>
    teamModelKey(member) !== teamModelKey(target)
      ? member
      : {
          ...member,
          options: [
            ...(member.options ?? []).filter((option) => !updates.has(option.id)),
            ...updates.values(),
          ],
        },
  );
}

export type TeamMemberStatus =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped";

export type TeamMemberRole = "peer" | "driver" | "reviewer";

export interface ResolvedTeamMember {
  readonly selection: ModelSelection;
  readonly key: string;
  readonly role: TeamMemberRole;
  readonly status: TeamMemberStatus;
  readonly childThreadId: ThreadId | null;
  readonly hasPendingAttention: boolean;
}

export interface ResolvedTeamRoster {
  readonly mode: OrchestrationV2TeamMode;
  readonly members: ReadonlyArray<ResolvedTeamMember>;
  readonly activeCount: number;
  readonly completedCount: number;
  readonly idleCount: number;
  readonly hasPendingAttention: boolean;
}

export function teamModelKey(selection: Pick<ModelSelection, "instanceId" | "model">): string {
  return `${selection.instanceId}:${selection.model.trim().toLowerCase()}`;
}

/**
 * Deduplicates a room roster while preserving selection order and enforcing the shared cap.
 */
export function normalizeTeamMembers(
  teamMembers: ReadonlyArray<ModelSelection> | undefined,
): ReadonlyArray<ModelSelection> {
  if (!teamMembers || teamMembers.length === 0) return [];
  const seen = new Set<string>();
  const normalized: ModelSelection[] = [];
  for (const member of teamMembers) {
    const key = teamModelKey(member);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(member);
    if (normalized.length >= MAX_TEAM_MEMBERS) break;
  }
  return normalized;
}

/**
 * Promotes a member to index 0 (the Driver in Turns mode) while preserving the relative order
 * of all remaining members. If `target` is omitted or already first, swaps the first two members.
 */
export function promoteTeamDriver(
  teamMembers: ReadonlyArray<ModelSelection>,
  target?: Pick<ModelSelection, "instanceId" | "model">,
): ReadonlyArray<ModelSelection> {
  const normalized = normalizeTeamMembers(teamMembers);
  if (normalized.length < 2) return normalized;
  const targetKey = target ? teamModelKey(target) : null;
  const targetIndex =
    targetKey === null
      ? 1
      : normalized.findIndex((candidate) => teamModelKey(candidate) === targetKey);
  if (targetIndex <= 0) {
    const [first, second, ...rest] = normalized;
    return first && second ? [second, first, ...rest] : normalized;
  }
  const promoted = normalized[targetIndex]!;
  return [promoted, ...normalized.filter((_, index) => index !== targetIndex)];
}

function statusFromShell(shell: OrchestrationV2ThreadShell | undefined): {
  readonly status: TeamMemberStatus;
  readonly hasPendingAttention: boolean;
} {
  if (!shell) return { status: "idle", hasPendingAttention: false };
  const hasPendingAttention = shell.pendingRuntimeRequest !== null || shell.status === "failed";
  const effective = shell.activityRunStatus ?? shell.status;
  switch (effective) {
    case "preparing":
    case "queued":
    case "starting":
      return { status: "pending", hasPendingAttention };
    case "running":
      return { status: "running", hasPendingAttention };
    case "waiting":
      return { status: "waiting", hasPendingAttention: true };
    case "completed":
      return { status: "completed", hasPendingAttention };
    case "failed":
      return { status: "failed", hasPendingAttention: true };
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return { status: "stopped", hasPendingAttention };
    case "idle":
      return { status: "idle", hasPendingAttention };
  }
}

/**
 * Resolves a Team or Turns room's members against their persistent backing peer threads.
 * In Team mode every member has equal "peer" role; in Turns mode index 0 is "driver" and
 * the remaining members are "reviewer".
 */
export function resolveTeamRoster(input: {
  readonly teamMembers: ReadonlyArray<ModelSelection> | undefined;
  readonly teamMode?: OrchestrationV2TeamMode;
  readonly teamPeers: ReadonlyArray<OrchestrationV2TeamPeerBinding> | undefined;
  readonly threadShellsById?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
}): ResolvedTeamRoster | null {
  const normalized = normalizeTeamMembers(input.teamMembers);
  if (normalized.length < 2) return null;

  const mode: OrchestrationV2TeamMode = input.teamMode === "turns" ? "turns" : "team";
  const peerByKey = new Map<string, ThreadId>();
  for (const binding of input.teamPeers ?? []) {
    peerByKey.set(teamModelKey(binding.modelSelection), binding.threadId);
  }

  let activeCount = 0;
  let completedCount = 0;
  let idleCount = 0;
  let hasPendingAttention = false;

  const members: ResolvedTeamMember[] = normalized.map((selection, index) => {
    const key = teamModelKey(selection);
    const childThreadId = peerByKey.get(key) ?? null;
    const shell = childThreadId ? input.threadShellsById?.get(childThreadId) : undefined;
    const resolved = statusFromShell(shell);
    const role: TeamMemberRole = mode === "turns" ? (index === 0 ? "driver" : "reviewer") : "peer";

    if (
      resolved.status === "pending" ||
      resolved.status === "running" ||
      resolved.status === "waiting"
    ) {
      activeCount += 1;
    } else if (resolved.status === "completed") {
      completedCount += 1;
    } else if (resolved.status === "idle") {
      idleCount += 1;
    }
    if (resolved.hasPendingAttention) hasPendingAttention = true;

    return {
      selection,
      key,
      role,
      status: resolved.status,
      childThreadId,
      hasPendingAttention: resolved.hasPendingAttention,
    };
  });

  return {
    mode,
    members,
    activeCount,
    completedCount,
    idleCount,
    hasPendingAttention,
  };
}
