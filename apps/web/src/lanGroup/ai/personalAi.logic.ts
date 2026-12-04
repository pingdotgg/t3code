import type {
  LanGroupAiRequest,
  LanGroupAutoAcceptEntry,
  LanGroupPersonalAiSettings,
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
