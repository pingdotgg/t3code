import type { VcsRef } from "@t3tools/contracts";
import { refSearchMatches } from "@t3tools/shared/git";

export interface BaseRefChoice {
  readonly id: string;
  readonly label: string;
  readonly local: VcsRef | null;
  readonly remote: VcsRef | null;
}

function remoteBranchName(ref: VcsRef): string {
  if (ref.remoteName && ref.name.startsWith(`${ref.remoteName}/`)) {
    return ref.name.slice(ref.remoteName.length + 1);
  }
  return ref.name;
}

interface RemoteRefBucket {
  readonly origin: Array<VcsRef>;
  originIndex: number;
  readonly other: Array<VcsRef>;
  otherIndex: number;
}

function takeUnusedRemote(bucket: RemoteRefBucket, usedRemoteRefs: Set<VcsRef>): VcsRef | null {
  while (bucket.originIndex < bucket.origin.length) {
    const candidate = bucket.origin[bucket.originIndex];
    bucket.originIndex += 1;
    if (candidate !== undefined && !usedRemoteRefs.has(candidate)) {
      usedRemoteRefs.add(candidate);
      return candidate;
    }
  }
  while (bucket.otherIndex < bucket.other.length) {
    const candidate = bucket.other[bucket.otherIndex];
    bucket.otherIndex += 1;
    if (candidate !== undefined && !usedRemoteRefs.has(candidate)) {
      usedRemoteRefs.add(candidate);
      return candidate;
    }
  }
  return null;
}

export function buildBaseRefChoices(
  localRefs: ReadonlyArray<VcsRef>,
  remoteRefs: ReadonlyArray<VcsRef>,
): ReadonlyArray<BaseRefChoice> {
  if (remoteRefs.length === 0) {
    return localRefs.map((local) => ({
      id: `local:${local.name}`,
      label: local.name,
      local,
      remote: null,
    }));
  }
  if (localRefs.length === 0) {
    return remoteRefs.map((remote) => ({
      id: `remote:${remote.name}`,
      label: remote.name,
      local: null,
      remote,
    }));
  }

  const remoteBucketsByBranchName = new Map<string, RemoteRefBucket>();
  for (const remote of remoteRefs) {
    const branchName = remoteBranchName(remote);
    let bucket = remoteBucketsByBranchName.get(branchName);
    if (!bucket) {
      bucket = { origin: [], originIndex: 0, other: [], otherIndex: 0 };
      remoteBucketsByBranchName.set(branchName, bucket);
    }
    if (remote.remoteName === "origin") {
      bucket.origin.push(remote);
    } else {
      bucket.other.push(remote);
    }
  }

  const usedRemoteRefs = new Set<VcsRef>();
  const choices: Array<BaseRefChoice> = [];

  for (const local of localRefs) {
    const bucket = remoteBucketsByBranchName.get(local.name);
    const remote = bucket ? takeUnusedRemote(bucket, usedRemoteRefs) : null;
    choices.push({
      id: `local:${local.name}`,
      label: local.name,
      local,
      remote,
    });
  }

  for (const remote of remoteRefs) {
    if (usedRemoteRefs.has(remote)) continue;
    choices.push({
      id: `remote:${remote.name}`,
      label: remote.name,
      local: null,
      remote,
    });
  }

  return choices;
}

export function filterBaseRefChoices(
  choices: ReadonlyArray<BaseRefChoice>,
  query: string,
): ReadonlyArray<BaseRefChoice> {
  const normalizedQuery = query.trim();
  if (normalizedQuery.length === 0) return choices;
  return choices.filter(
    (choice) =>
      refSearchMatches(choice.label, normalizedQuery) ||
      (choice.local !== null && refSearchMatches(choice.local.name, normalizedQuery)) ||
      (choice.remote !== null && refSearchMatches(choice.remote.name, normalizedQuery)),
  );
}
