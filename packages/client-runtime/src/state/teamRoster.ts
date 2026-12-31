import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MAX_TEAM_MEMBERS,
  DEFAULT_TURNS_MAX_STEPS,
  UNLIMITED_TURNS,
  OrchestrationV2TeamMembers,
  OrchestrationV2TeamMaxTurns,
  OrchestrationV2TeamDriverMinutes,
  type OrchestrationV2TurnItemStatus,
  OrchestrationV2TeamMode,
  type OrchestrationV2TeamPeerSpeaker,
  type OrchestrationV2TeamPeerBinding,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

export const DRIVER_MINUTES = [0, 2, 5, 10, 30, 60];
export const RoomSettings = Schema.Struct({
  teamMembers: OrchestrationV2TeamMembers,
  teamMode: OrchestrationV2TeamMode,
  teamDriverMinutes: Schema.optional(OrchestrationV2TeamDriverMinutes),
  teamMaxTurns: OrchestrationV2TeamMaxTurns,
});
export type RoomSettings = typeof RoomSettings.Type;
export function roomFromThread(
  thread:
    | Pick<
        OrchestrationV2ThreadShell,
        "teamMembers" | "teamMode" | "teamMaxTurns" | "teamDriverMinutes"
      >
    | null
    | undefined,
): RoomSettings | undefined {
  return thread?.teamMembers && thread.teamMembers.length >= 2
    ? {
        teamMembers: thread.teamMembers,
        teamMode: thread.teamMode ?? "team",
        ...(thread.teamDriverMinutes ? { teamDriverMinutes: thread.teamDriverMinutes } : {}),
        teamMaxTurns: thread.teamMaxTurns ?? DEFAULT_TURNS_MAX_STEPS,
      }
    : undefined;
}
export function roomSummary(room: RoomSettings, m: M) {
  const members = room.teamMembers.map(({ model, instanceId }, index) =>
    [
      room.teamMode === "turns" && index === 0 ? m(msg("Driver")) + ":" : "",
      "#" + (index + 1) + " " + model,
      "(" + instanceId + ")",
    ]
      .filter(Boolean)
      .join(" "),
  );
  return room.teamMembers.length + "/" + MAX_TEAM_MEMBERS + " · " + members.join(" · ");
}
export function roomUnavailable(
  room: RoomSettings,
  capabilities: {
    readonly threadTeams?: boolean | undefined;
    readonly threadTeamTurns?: boolean | undefined;
  },
  m: M,
) {
  if (!capabilities.threadTeams || (room.teamMode === "turns" && !capabilities.threadTeamTurns))
    return m(msg("Update this server to collaborate with a team of models."));
  return null;
}
/** Validate against the destination's selectable catalog, never a fallback row.
 * A missing peer must not silently change the account, roster or collaboration mode. */
export function roomLaunchError(
  room: RoomSettings,
  capabilities: Parameters<typeof roomUnavailable>[1],
  catalog: ReadonlyArray<{ readonly selection: ModelSelection; readonly isUnavailable?: boolean }>,
  m: M,
) {
  const unavailable = roomUnavailable(room, capabilities, m);
  if (unavailable) return unavailable;
  const keys = new Set(
    catalog.filter((item) => !item.isUnavailable).map((item) => teamModelKey(item.selection)),
  );
  const missing = room.teamMembers.filter((member) => !keys.has(teamModelKey(member)));
  if (
    missing.length ||
    room.teamMembers.length < 2 ||
    normalizeTeamMembers(room.teamMembers).length !== room.teamMembers.length
  )
    return [
      m(msg("Model unavailable. Open model settings.")),
      ...missing.map((member) => member.model + " (" + member.instanceId + ")"),
    ].join(" · ");
  return null;
}

export function roomOptionMember(room: RoomSettings | undefined, key: string | undefined) {
  return room?.teamMembers.find((member) => teamModelKey(member) === key) ?? room?.teamMembers[0];
}

export function toggleRoomMember(room: RoomSettings, pick: ModelSelection): RoomSettings {
  const remaining = room.teamMembers.filter(
    (member) => teamModelKey(member) !== teamModelKey(pick),
  );
  if (remaining.length === room.teamMembers.length && remaining.length < MAX_TEAM_MEMBERS)
    remaining.push(pick);
  return { ...room, teamMembers: remaining };
}
/** Rendered with each native picker's own primitives. Edits stay local until Apply. */
export function roomActions(input: {
  saved: RoomSettings | undefined;
  editing: RoomSettings | undefined;
  primary: ModelSelection | null;
  teams: boolean;
  optionMember: ModelSelection | undefined;
  selectOptions: (key: string) => void;
  turns: boolean;
  edit: (room: RoomSettings) => void;
  apply: (room: RoomSettings | undefined) => void;
  m: M;
}) {
  const { saved, editing, primary, turns, edit, apply, m } = input;
  const solo = { label: m(msg("Solo")), active: false, press: () => apply(undefined) };
  const room = editing ?? saved;
  const first = primary ?? room?.teamMembers[0];
  if (!input.teams || !first) return saved ? [solo] : [];
  const mode = (teamMode: OrchestrationV2TeamMode) =>
    edit({
      teamMembers: room?.teamMembers ?? [first],
      teamMode,
      ...(room?.teamDriverMinutes ? { teamDriverMinutes: room.teamDriverMinutes } : {}),
      teamMaxTurns: room?.teamMaxTurns ?? DEFAULT_TURNS_MAX_STEPS,
    });
  const actions = [
    { label: m(msg("Team")), active: room?.teamMode === "team", press: () => mode("team") },
  ];
  if (turns)
    actions.push({
      label: m(msg("Turns")),
      active: room?.teamMode === "turns",
      press: () => mode("turns"),
    });
  if (room?.teamMode === "turns" && turns) {
    if (room.teamMembers.length > 1)
      actions.push({
        label: m(msg("Switch driver")),
        active: false,
        press: () =>
          edit({ ...room, teamMembers: [...room.teamMembers.slice(1), room.teamMembers[0]!] }),
      });
    actions.push({
      label:
        m(msg("Driver timer")) +
        " " +
        (room.teamDriverMinutes ? room.teamDriverMinutes + " min" : m(msg("Off"))),
      active: false,
      press: () =>
        edit({
          ...room,
          teamDriverMinutes: DRIVER_MINUTES.find((n) => n > (room.teamDriverMinutes ?? 0)) ?? 0,
        }),
    });
    const limits = [4, 6, 8, 12, 16];
    actions.push({
      label: m(msg("Max turns")) + " " + (room.teamMaxTurns || "∞"),
      active: false,
      press: () =>
        edit({
          ...room,
          teamMaxTurns: limits.find((limit) => limit > room.teamMaxTurns) ?? UNLIMITED_TURNS,
        }),
    });
  }
  const target = input.optionMember;
  if (target && room) {
    const members = room.teamMembers;
    const index = members.findIndex((member) => teamModelKey(member) === teamModelKey(target));
    if (members.length > 1)
      actions.push({
        label: m(msg("Options")) + ": " + (index + 1) + "/" + members.length + " ↻",
        active: true,
        press: () => input.selectOptions(teamModelKey(members[(index + 1) % members.length]!)),
      });
    actions.push({
      label: m(msg("Remove")) + " #" + (index + 1),
      active: false,
      press: () => edit(toggleRoomMember(room, target)),
    });
  }
  if (saved) actions.push(solo);
  if (editing && editing.teamMembers.length >= 2 && (editing.teamMode === "team" || turns))
    actions.push({ label: m(msg("Apply")), active: true, press: () => apply(editing) });
  return actions;
}

export function teamSpeakerLabel(
  peer: OrchestrationV2TeamPeerSpeaker,
  roles: Record<"driver" | "reviewer", string>,
) {
  const { model, instanceId } = peer.modelSelection;
  return [model, instanceId, peer.role && roles[peer.role]].filter(Boolean).join(" · ");
}

export function teamReplyLabel(
  peer: OrchestrationV2TeamPeerSpeaker,
  status: OrchestrationV2TurnItemStatus,
  m: M,
) {
  const state =
    status === "interrupted" || status === "cancelled"
      ? m(msg("Interrupted"))
      : status === "failed"
        ? m(msg("Failed"))
        : status === "completed"
          ? m(msg("Completed"))
          : undefined;
  const verdict =
    peer.verdict === "approved"
      ? m(msg("Approved"))
      : peer.verdict === "changes_requested"
        ? m(msg("Changes requested"))
        : undefined;
  return [
    teamSpeakerLabel(peer, { driver: m(msg("Driver")), reviewer: m(msg("Reviewer")) }),
    state,
    verdict,
  ]
    .filter(Boolean)
    .join(" · ");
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
