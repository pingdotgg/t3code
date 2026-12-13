import type {
  ModelSelection,
  OrchestrationV2TeamPeerBinding,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";

export type TeamMemberStatus =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped";

export interface ResolvedTeamMember {
  readonly selection: ModelSelection;
  readonly key: string;
  readonly status: TeamMemberStatus;
  readonly childThreadId: ThreadId | null;
  readonly hasPendingAttention: boolean;
}

export interface ResolvedTeamRoster {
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
 * Deduplicates an equal-peer team roster while preserving selection order.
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
  }
  return normalized;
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
 * Resolves an equal-peer Team room's members against their persistent backing peer threads.
 * No member is a Lead; every selected model has equal status and inspection access.
 */
export function resolveTeamRoster(input: {
  readonly teamMembers: ReadonlyArray<ModelSelection> | undefined;
  readonly teamPeers: ReadonlyArray<OrchestrationV2TeamPeerBinding> | undefined;
  readonly threadShellsById?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
}): ResolvedTeamRoster | null {
  const normalized = normalizeTeamMembers(input.teamMembers);
  if (normalized.length < 2) return null;

  const peerByKey = new Map<string, ThreadId>();
  for (const binding of input.teamPeers ?? []) {
    peerByKey.set(teamModelKey(binding.modelSelection), binding.threadId);
  }

  let activeCount = 0;
  let completedCount = 0;
  let idleCount = 0;
  let hasPendingAttention = false;

  const members: ResolvedTeamMember[] = normalized.map((selection) => {
    const key = teamModelKey(selection);
    const childThreadId = peerByKey.get(key) ?? null;
    const shell = childThreadId ? input.threadShellsById?.get(childThreadId) : undefined;
    const resolved = statusFromShell(shell);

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
      status: resolved.status,
      childThreadId,
      hasPendingAttention: resolved.hasPendingAttention,
    };
  });

  return {
    members,
    activeCount,
    completedCount,
    idleCount,
    hasPendingAttention,
  };
}
