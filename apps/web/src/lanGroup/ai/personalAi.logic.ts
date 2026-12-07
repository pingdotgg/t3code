import type {
  LanGroupAiRequest,
  LanGroupAutoAcceptEntry,
  LanGroupId,
  LanGroupPersonalAiGroupSettings,
  LanGroupPersonalAiSettings,
  ModelSelection,
  ProjectId,
} from "@t3tools/contracts";

const RECENT_SHOWN = 20;

/** Requests waiting for my yes or no, and the rest (an accepted one may wait for a project). */
export function splitRequests(requests: ReadonlyArray<LanGroupAiRequest>): {
  readonly pending: ReadonlyArray<LanGroupAiRequest>;
  readonly recent: ReadonlyArray<LanGroupAiRequest>;
} {
  const pending = requests.filter(
    (request) => request.status === "pending" && request.decidedAt === null,
  );
  const recent = requests
    .filter((request) => !(request.status === "pending" && request.decidedAt === null))
    .slice(0, RECENT_SHOWN);
  return { pending, recent };
}

const sameEntry = (a: LanGroupAutoAcceptEntry, b: LanGroupAutoAcceptEntry) =>
  a.groupId === b.groupId && a.memberId === b.memberId;

export function isAutoAccepted(
  settings: LanGroupPersonalAiSettings,
  entry: LanGroupAutoAcceptEntry,
): boolean {
  return settings.autoAcceptFrom.some((candidate) => sameEntry(candidate, entry));
}

export function withAutoAccept(
  settings: LanGroupPersonalAiSettings,
  entry: LanGroupAutoAcceptEntry,
  on: boolean,
): LanGroupPersonalAiSettings {
  const rest = settings.autoAcceptFrom.filter((candidate) => !sameEntry(candidate, entry));
  return { ...settings, autoAcceptFrom: on ? [...rest, entry] : rest };
}

export interface KnownGroup {
  readonly groupId: string;
  readonly groupName: string;
  readonly members: ReadonlyArray<LanGroupAutoAcceptEntry>;
}

/** People to pick from, by group; someone already on my list stays listed even if not known now. */
export function knownGroups(
  known: ReadonlyArray<LanGroupAutoAcceptEntry>,
  settings: LanGroupPersonalAiSettings,
): ReadonlyArray<KnownGroup> {
  const groups = new Map<string, { groupName: string; members: Array<LanGroupAutoAcceptEntry> }>();
  for (const entry of [...known, ...settings.autoAcceptFrom]) {
    const group = groups.get(entry.groupId) ?? { groupName: entry.groupName, members: [] };
    if (!group.members.some((candidate) => sameEntry(candidate, entry))) group.members.push(entry);
    groups.set(entry.groupId, group);
  }
  return [...groups].map(([groupId, group]) => ({ groupId, ...group }));
}

/** What my AI does in one group; a group without its own entry follows my defaults. */
export function groupAiSettings(
  settings: LanGroupPersonalAiSettings,
  groupId: LanGroupId,
): LanGroupPersonalAiGroupSettings {
  return (
    settings.groups?.find((entry) => entry.groupId === groupId) ?? {
      groupId,
      projectId: null,
      modelSelection: null,
      requesterMayApprove: true,
      trustedDispatchers: [],
    }
  );
}

/** One group's entry changed; every other group and field stays as it was. */
export function withGroupAiSettings(
  settings: LanGroupPersonalAiSettings,
  groupId: LanGroupId,
  change: Partial<Omit<LanGroupPersonalAiGroupSettings, "groupId">>,
): LanGroupPersonalAiSettings {
  const groups = settings.groups ?? [];
  const next = { ...groupAiSettings(settings, groupId), ...change };
  return {
    ...settings,
    groups: groups.some((entry) => entry.groupId === groupId)
      ? groups.map((entry) => (entry.groupId === groupId ? next : entry))
      : [...groups, next],
  };
}

/** Where a value my AI uses in a group comes from. */
export type AiValueSource = "group" | "personal" | "project";

/** The project my AI works in for a group: the group's own, else my default; null when neither. */
export function effectiveAiProject(
  settings: LanGroupPersonalAiSettings,
  groupId: LanGroupId,
): { readonly projectId: ProjectId | null; readonly source: AiValueSource | null } {
  const group = groupAiSettings(settings, groupId);
  if (group.projectId !== null) return { projectId: group.projectId, source: "group" };
  if (settings.projectId !== null) return { projectId: settings.projectId, source: "personal" };
  return { projectId: null, source: null };
}

/**
 * The model my AI uses in a group: the group's own, else my default, else (null) whatever the
 * project starts new threads with.
 */
export function effectiveAiModel(
  settings: LanGroupPersonalAiSettings,
  groupId: LanGroupId,
): { readonly selection: ModelSelection | null; readonly source: AiValueSource } {
  const group = groupAiSettings(settings, groupId);
  if (group.modelSelection !== null) return { selection: group.modelSelection, source: "group" };
  const personal = settings.modelSelection ?? null;
  if (personal !== null) return { selection: personal, source: "personal" };
  return { selection: null, source: "project" };
}

/**
 * Saves settings one edit at a time. Each edit applies to what the edit before it saved, not to
 * the settings the page showed, so quick edits do not overwrite each other on the way.
 */
export function createSettingsSaver<S>(write: (settings: S) => Promise<unknown>) {
  let latest: { readonly settings: S } | null = null;
  let queue: Promise<void> = Promise.resolve();
  let waiting = 0;
  return (current: S, change: (settings: S) => S, onError: (error: unknown) => void) => {
    const next = change(latest === null ? current : latest.settings);
    latest = { settings: next };
    waiting += 1;
    queue = queue
      .then(() => write(next))
      .then(() => undefined, onError)
      .finally(() => {
        waiting -= 1;
        if (waiting === 0) latest = null;
      });
    return queue;
  };
}
