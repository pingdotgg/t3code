import {
  SANDBOX_CREATED_BY_TAG_KEY,
  type EnvironmentId,
  type SandboxConnectionInfo,
  type SandboxEntry,
  type SandboxProfileInfo,
  type SandboxProfileProvider,
  type SandboxStatusResult,
} from "@t3tools/contracts";
import {
  mergeSandboxProviders,
  validateSandboxProviderName,
} from "@t3tools/shared/sandbox/controlPlane";
import { displaySandboxName, type SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
import * as Option from "effect/Option";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { EnvironmentConnectionPresentation } from "../connection/presentation.ts";

/** A saved sandbox can be woken before its own connection or session exists. */
export function canWakeDisconnectedSandbox(
  connection: EnvironmentConnectionPresentation | null | undefined,
): boolean {
  return (
    connection?.phase !== "connected" &&
    connection?.phase !== "unsupported" &&
    connection?.phase !== "offline" &&
    !connection?.awaitingApproval
  );
}

const SANDBOX_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_SANDBOX_NAME_LENGTH = 31;

/** What is wrong with a sandbox name a person typed, or null when it is empty or fine. */
export function sandboxNameProblem(name: string): "too-long" | "invalid" | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_SANDBOX_NAME_LENGTH) return "too-long";
  return SANDBOX_NAME_PATTERN.test(trimmed) ? null : "invalid";
}

/**
 * Normalizes a requested branch into the bare branch name expected by `sbx up --branch`.
 */
export function normalizeSandboxCloneBranch(branch: string | null | undefined): string | null {
  const trimmed = branch?.trim();
  if (!trimmed) {
    return null;
  }
  const stripped = trimmed
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^origin\//, "");
  return stripped.length > 0 ? stripped : null;
}

export function normalizeRepoIdentifier(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;

  // SSH SCP-like syntax: git@github.com:owner/repo(.git)
  const scpMatch = /^[^@/\s]+@[^:/\s]+:(.+)$/.exec(trimmed);
  if (scpMatch?.[1]) {
    return scpMatch[1]
      .replace(/\.git$/i, "")
      .replace(/^\/+/, "")
      .toLowerCase();
  }

  // URL syntax: https://github.com/owner/repo(.git) or ssh://...
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
      return path.length > 0 ? path.toLowerCase() : null;
    } catch {
      return trimmed.replace(/\.git$/i, "").toLowerCase();
    }
  }

  return trimmed
    .replace(/\.git$/i, "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

export function repoMatchesSandbox(
  sandboxRepo: string | null | undefined,
  projectRepoUrl: string | null | undefined,
): boolean {
  const left = normalizeRepoIdentifier(sandboxRepo);
  const right = normalizeRepoIdentifier(projectRepoUrl);
  if (!left || !right) return false;
  if (left === right) return true;
  // Also match owner/repo against bare repo name if either side lacks an owner slash
  if (!left.includes("/") || !right.includes("/")) {
    const leftBase = left.split("/").pop();
    const rightBase = right.split("/").pop();
    return Boolean(leftBase && rightBase && leftBase === rightBase);
  }
  return false;
}

export function resolveEffectiveDefaultProfile(
  profiles: ReadonlyArray<SandboxProfileInfo>,
  statusDefaultProfile: string | null,
  preferredDefaultProfile?: string | null | ReadonlyArray<string | null | undefined>,
): string | null {
  const preferredCandidates = Array.isArray(preferredDefaultProfile)
    ? preferredDefaultProfile
    : [preferredDefaultProfile];
  for (const candidate of preferredCandidates) {
    const preferred = candidate?.trim();
    if (preferred && profiles.some((profile) => profile.name === preferred)) {
      return preferred;
    }
  }
  if (statusDefaultProfile && profiles.some((profile) => profile.name === statusDefaultProfile)) {
    return statusDefaultProfile;
  }
  return profiles.find((profile) => profile.isDefault)?.name ?? null;
}

/**
 * Where a device remembers the profile a project's last new sandbox used: its repository, so
 * every checkout of it agrees, else a local name for the project.
 */
export function sandboxProfileMemoryKey(input: {
  readonly repo?: string | null | undefined;
  readonly fallback?: string | null | undefined;
}): string | null {
  return normalizeRepoIdentifier(input.repo) ?? (input.fallback?.trim() || null);
}

export function resolveEffectiveProfile(
  profiles: ReadonlyArray<SandboxProfileInfo>,
  defaultProfile: string | null,
  selectedProfile?: string,
): string | null {
  if (selectedProfile && profiles.some((profile) => profile.name === selectedProfile)) {
    return selectedProfile;
  }
  if (defaultProfile && profiles.some((profile) => profile.name === defaultProfile)) {
    return defaultProfile;
  }
  return profiles.find((profile) => profile.isDefault)?.name ?? profiles[0]?.name ?? null;
}

export interface SandboxOwnerIdentity {
  readonly owner?: string | null | undefined;
  readonly person?: string | null | undefined;
  readonly email?: string | null | undefined;
}

export interface SandboxUsageCounts {
  readonly awake: number;
  readonly asleep: number;
  readonly total: number;
}

export interface SandboxProfileUsageRow extends SandboxUsageCounts {
  readonly profile: string;
}

export interface SandboxOwnerUsageRow extends SandboxUsageCounts {
  readonly owner: string | null;
  readonly isCurrentUser: boolean;
}

export interface SandboxUsageSummary {
  readonly hasKnownOwner: boolean;
  readonly currentOwnerLabel: string | null;
  readonly hasOwnedSandboxes: boolean;
  readonly hasOtherOwners: boolean;
  readonly all: SandboxUsageCounts;
  readonly yours: SandboxUsageCounts;
  readonly others: SandboxUsageCounts;
  readonly byProfile: ReadonlyArray<SandboxProfileUsageRow>;
  readonly byOwner: ReadonlyArray<SandboxOwnerUsageRow>;
}

function normalizedNonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

/** Picks a display label for the current sandbox user from person, owner, or email. */
export function resolveCurrentOwnerLabel(
  identity: SandboxOwnerIdentity | string | null | undefined,
): string | null {
  if (!identity) return null;
  if (typeof identity === "string") {
    const trimmed = identity.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  for (const candidate of [identity.person, identity.owner, identity.email]) {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed.length > 0) return trimmed;
  }
  return null;
}

/** Returns whether a sandbox's `owner` field belongs to the provided local or signed-in user. */
export function matchesSandboxOwner(
  sandboxOwner: string | null | undefined,
  identity: SandboxOwnerIdentity | string | null | undefined,
): boolean {
  const normalizedSandboxOwner = normalizedNonEmpty(sandboxOwner);
  if (!normalizedSandboxOwner || !identity) return false;

  if (typeof identity === "string") {
    const normalizedIdentity = normalizedNonEmpty(identity);
    if (!normalizedIdentity) return false;
    if (normalizedSandboxOwner === normalizedIdentity) return true;
    const atIndex = normalizedIdentity.indexOf("@");
    return (
      !normalizedSandboxOwner.includes("@") &&
      atIndex > 0 &&
      normalizedIdentity.slice(0, atIndex) === normalizedSandboxOwner
    );
  }

  const person = normalizedNonEmpty(identity.person);
  const owner = normalizedNonEmpty(identity.owner);
  const email = normalizedNonEmpty(identity.email);

  if (
    normalizedSandboxOwner === person ||
    normalizedSandboxOwner === owner ||
    normalizedSandboxOwner === email
  ) {
    return true;
  }

  if (!person && !normalizedSandboxOwner.includes("@")) {
    for (const emailCandidate of [email, owner]) {
      if (!emailCandidate) continue;
      const atIndex = emailCandidate.indexOf("@");
      if (atIndex > 0 && emailCandidate.slice(0, atIndex) === normalizedSandboxOwner) {
        return true;
      }
    }
  }

  return false;
}

/** Returns true when `sandbox.owner` matches the current user identity. */
export function isSandboxOwnedByUser(
  sandbox: Pick<SandboxEntry, "owner">,
  identity: SandboxOwnerIdentity | string | null | undefined,
): boolean {
  return matchesSandboxOwner(sandbox.owner, identity);
}

export function rankSandboxesForProject(input: {
  readonly sandboxes: ReadonlyArray<SandboxEntry>;
  readonly projectRepoUrl?: string | null | undefined;
  readonly preferredProfile?: string | null | undefined;
  readonly preferredSandboxName?: string | null | undefined;
  readonly preferredOwner?: SandboxOwnerIdentity | string | null | undefined;
}): ReadonlyArray<SandboxEntry> {
  const { sandboxes, projectRepoUrl, preferredProfile, preferredSandboxName, preferredOwner } =
    input;
  const preferredName = preferredSandboxName?.trim() || null;
  const hasOwnerPreference = resolveCurrentOwnerLabel(preferredOwner) !== null;
  return [...sandboxes].sort((left, right) => {
    if (preferredName) {
      const leftPreferredScore = left.name === preferredName ? 0 : 1;
      const rightPreferredScore = right.name === preferredName ? 0 : 1;
      if (leftPreferredScore !== rightPreferredScore) {
        return leftPreferredScore - rightPreferredScore;
      }
    }

    if (hasOwnerPreference) {
      const leftOwnerScore = isSandboxOwnedByUser(left, preferredOwner) ? 0 : 1;
      const rightOwnerScore = isSandboxOwnedByUser(right, preferredOwner) ? 0 : 1;
      if (leftOwnerScore !== rightOwnerScore) {
        return leftOwnerScore - rightOwnerScore;
      }
    }

    const leftRepoScore = repoMatchesSandbox(left.repo, projectRepoUrl) ? 0 : 1;
    const rightRepoScore = repoMatchesSandbox(right.repo, projectRepoUrl) ? 0 : 1;
    if (leftRepoScore !== rightRepoScore) return leftRepoScore - rightRepoScore;

    if (preferredProfile) {
      const leftProfileScore = left.profile === preferredProfile ? 0 : 1;
      const rightProfileScore = right.profile === preferredProfile ? 0 : 1;
      if (leftProfileScore !== rightProfileScore) return leftProfileScore - rightProfileScore;
    }

    const leftStatusScore = left.status === "awake" ? 0 : 1;
    const rightStatusScore = right.status === "awake" ? 0 : 1;
    if (leftStatusScore !== rightStatusScore) return leftStatusScore - rightStatusScore;

    return left.name.localeCompare(right.name);
  });
}

/** Splits sandboxes into awake and sleeping lists while preserving input order. */
export function partitionSandboxesByStatus<T extends Pick<SandboxEntry, "status">>(
  sandboxes: ReadonlyArray<T>,
): {
  readonly awakeSandboxes: ReadonlyArray<T>;
  readonly sleepingSandboxes: ReadonlyArray<T>;
} {
  const awakeSandboxes: T[] = [];
  const sleepingSandboxes: T[] = [];
  for (const sandbox of sandboxes) {
    if (sandbox.status === "awake") {
      awakeSandboxes.push(sandbox);
    } else {
      sleepingSandboxes.push(sandbox);
    }
  }
  return { awakeSandboxes, sleepingSandboxes };
}

function addSandboxCount(
  counts: { awake: number; asleep: number; total: number },
  status: SandboxEntry["status"],
): void {
  if (status === "awake") counts.awake += 1;
  else counts.asleep += 1;
  counts.total += 1;
}

/** Summarizes fleet counts, current-user ownership split, and profile/owner usage breakdowns. */
export function summarizeSandboxUsage(input: {
  readonly sandboxes: ReadonlyArray<Pick<SandboxEntry, "status" | "owner" | "profile">>;
  readonly currentOwner?: SandboxOwnerIdentity | string | null | undefined;
}): SandboxUsageSummary {
  const currentOwnerLabel = resolveCurrentOwnerLabel(input.currentOwner);
  const hasKnownOwner = currentOwnerLabel !== null;
  const all = { awake: 0, asleep: 0, total: 0 };
  const yours = { awake: 0, asleep: 0, total: 0 };
  const others = { awake: 0, asleep: 0, total: 0 };
  let hasOwnedSandboxes = false;
  const yourSandboxes: Array<Pick<SandboxEntry, "status" | "owner" | "profile">> = [];
  const ownerMap = new Map<
    string,
    { owner: string | null; isCurrentUser: boolean; awake: number; asleep: number; total: number }
  >();

  for (const sandbox of input.sandboxes) {
    addSandboxCount(all, sandbox.status);
    const ownerDisplay = sandbox.owner?.trim() || null;
    if (ownerDisplay !== null) {
      hasOwnedSandboxes = true;
    }
    const ownedByUser = hasKnownOwner && isSandboxOwnedByUser(sandbox, input.currentOwner);
    if (ownedByUser) {
      addSandboxCount(yours, sandbox.status);
      yourSandboxes.push(sandbox);
    } else {
      addSandboxCount(others, sandbox.status);
    }

    const ownerKey = ownedByUser
      ? "__current_user__"
      : ownerDisplay
        ? `owner:${ownerDisplay.toLowerCase()}`
        : "__unowned__";
    let ownerBucket = ownerMap.get(ownerKey);
    if (!ownerBucket) {
      ownerBucket = {
        owner: ownedByUser ? (currentOwnerLabel ?? ownerDisplay) : ownerDisplay,
        isCurrentUser: ownedByUser,
        awake: 0,
        asleep: 0,
        total: 0,
      };
      ownerMap.set(ownerKey, ownerBucket);
    } else if (ownedByUser) {
      ownerBucket.isCurrentUser = true;
    }
    addSandboxCount(ownerBucket, sandbox.status);
  }

  const profileSource = hasKnownOwner && hasOwnedSandboxes ? yourSandboxes : input.sandboxes;
  const profileMap = new Map<
    string,
    { profile: string; awake: number; asleep: number; total: number }
  >();
  for (const sandbox of profileSource) {
    let bucket = profileMap.get(sandbox.profile);
    if (!bucket) {
      bucket = { profile: sandbox.profile, awake: 0, asleep: 0, total: 0 };
      profileMap.set(sandbox.profile, bucket);
    }
    addSandboxCount(bucket, sandbox.status);
  }

  const byProfile = [...profileMap.values()].sort(
    (left, right) =>
      right.awake - left.awake ||
      right.total - left.total ||
      left.profile.localeCompare(right.profile),
  );

  const byOwner = [...ownerMap.values()].sort(
    (left, right) =>
      Number(right.isCurrentUser) - Number(left.isCurrentUser) ||
      right.awake - left.awake ||
      right.total - left.total ||
      (left.owner === null ? 1 : 0) - (right.owner === null ? 1 : 0) ||
      (left.owner ?? "").localeCompare(right.owner ?? ""),
  );

  return {
    hasKnownOwner,
    currentOwnerLabel,
    hasOwnedSandboxes,
    hasOtherOwners: others.total > 0,
    all,
    yours,
    others,
    byProfile,
    byOwner,
  };
}

const T3_CREATED_BY_TAG_VALUES = new Set(["t3", "s3", "t3code", "s3code"]);

/** Whether a sandbox was created by T3 / S3 Code (tagged `created-by=t3`). */
export function isSandboxCreatedByT3(sandbox: Pick<SandboxEntry, "tags">): boolean {
  const value = sandbox.tags?.[SANDBOX_CREATED_BY_TAG_KEY]?.trim().toLowerCase();
  return value !== undefined && T3_CREATED_BY_TAG_VALUES.has(value);
}

/** Splits sandboxes into T3-managed ones and all others, keeping input order. */
export function partitionT3Sandboxes<T extends Pick<SandboxEntry, "name" | "tags">>(
  sandboxes: ReadonlyArray<T>,
  hasConnectedChats?: (sandbox: T) => boolean,
): {
  readonly t3Sandboxes: ReadonlyArray<T>;
  readonly otherSandboxes: ReadonlyArray<T>;
} {
  const t3Sandboxes: T[] = [];
  const otherSandboxes: T[] = [];
  for (const sandbox of sandboxes) {
    if (isSandboxCreatedByT3(sandbox) || hasConnectedChats?.(sandbox) === true) {
      t3Sandboxes.push(sandbox);
    } else {
      otherSandboxes.push(sandbox);
    }
  }
  return { t3Sandboxes, otherSandboxes };
}

function catalogEntryProfiles(entry: ConnectionCatalogEntry) {
  return [entry.profile, ...(entry.alternateRoutes?.map((route) => route.profile) ?? [])].flatMap(
    (profile) => (Option.isSome(profile) ? [profile.value] : []),
  );
}

export function catalogEntrySshHosts(entry: ConnectionCatalogEntry): ReadonlyArray<string> {
  const hosts: string[] = [];
  for (const profile of catalogEntryProfiles(entry)) {
    if (profile._tag !== "SshConnectionProfile") continue;
    for (const candidate of [profile.target.alias, profile.target.hostname]) {
      const normalized = candidate.trim().replace(/\.nowake$/, "");
      if (normalized.length > 0 && !hosts.includes(normalized)) {
        hosts.push(normalized);
      }
    }
  }
  return hosts;
}

function catalogEntryHasSshHost(entry: ConnectionCatalogEntry, sshHost: string): boolean {
  const normalized = sshHost.trim().replace(/\.nowake$/, "");
  return normalized.length > 0 && catalogEntrySshHosts(entry).includes(normalized);
}

function normalizeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}

function catalogEntryHasHttpOrigin(entry: ConnectionCatalogEntry, httpBaseUrl: string): boolean {
  const targetOrigin = normalizeOrigin(httpBaseUrl);
  return catalogEntryProfiles(entry).some(
    (profile) =>
      profile._tag === "BearerConnectionProfile" &&
      normalizeOrigin(profile.httpBaseUrl) === targetOrigin,
  );
}

/** Extracts `<name>` from a catalog label prefixed with `sbx <name>` or `sbx-<name>`. */
function extractSandboxNameFromLabel(label: string): string | null {
  const match = /^sbx(?:\s+|-)(.+)$/i.exec(label.trim());
  const name = match?.[1]?.trim();
  return name && name.length > 0 ? name : null;
}

/** All catalog labels that identify a sandbox (`<name>`, `sbx <name>`, `sbx-<name>`, SSH host, Tailscale host). */
export function sandboxLabelsForEntry(
  sandbox: Pick<SandboxEntry, "name" | "sshHost"> & {
    readonly profile?: string | null | undefined;
  },
): ReadonlySet<string> {
  const labels = new Set<string>([sandbox.name, `sbx ${sandbox.name}`, `sbx-${sandbox.name}`]);
  const sshHost = sandbox.sshHost?.trim().replace(/\.nowake$/, "");
  if (sshHost && sshHost.length > 0) {
    labels.add(sshHost);
  }
  const profile = sandbox.profile?.trim();
  if (profile && profile.length > 0) {
    labels.add(`${profile}-${sandbox.name}`);
  }
  return labels;
}

/** All trimmed non-empty target and profile labels associated with a catalog entry. */
export function catalogEntryLabels(entry: ConnectionCatalogEntry): ReadonlyArray<string> {
  const labels = new Set<string>();
  const targetLabel = entry.target.label.trim();
  if (targetLabel.length > 0) {
    labels.add(targetLabel);
  }
  for (const profile of catalogEntryProfiles(entry)) {
    const profileLabel = profile.label.trim();
    if (profileLabel.length > 0) {
      labels.add(profileLabel);
    }
  }
  return [...labels];
}

/**
 * Extracts the `sbxctl` sandbox name from a catalog entry when it represents a sandbox
 * (`sbx-<name>` SSH target, `sbx <name>` label, or `sbx-<name>` label). Primary connections
 * and regular remote hosts return `null`.
 */
export function extractSandboxNameFromCatalogEntry(entry: ConnectionCatalogEntry): string | null {
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return null;
  }

  for (const host of catalogEntrySshHosts(entry)) {
    if (host.startsWith("sbx-") && host.length > 4) {
      return host.slice(4);
    }
  }

  for (const profile of catalogEntryProfiles(entry)) {
    const extracted = extractSandboxNameFromLabel(profile.label);
    if (extracted !== null) return extracted;
  }

  return extractSandboxNameFromLabel(entry.target.label);
}

/**
 * Heuristic check for catalog connections created for `sbxctl` sandboxes (`sbx-<name>` SSH target,
 * `sbx <name>` label, or `sbx-<name>` label). Primary local connections are never treated as sandboxes.
 */
export function isSandboxCatalogEntry(entry: ConnectionCatalogEntry): boolean {
  return extractSandboxNameFromCatalogEntry(entry) !== null;
}

/**
 * The label to show for a connection: a sandbox's name in the person's chosen script, else the
 * label as it is. `sandboxName` names the sandbox when the caller knows it from elsewhere.
 */
export function catalogEntryDisplayLabel(
  entry: ConnectionCatalogEntry,
  script: SandboxNameScript,
  sandboxName?: string | null,
): string {
  if (script === "latin") return entry.target.label;
  const name = sandboxName ?? extractSandboxNameFromCatalogEntry(entry);
  return name === null ? entry.target.label : displaySandboxName(name, script);
}

export function findMatchingSandboxEnvironmentIds(input: {
  readonly sandboxName: string;
  readonly sshHost?: string | null;
  readonly s3EnvironmentId?: string | null;
  readonly profile?: string | null;
  readonly persistedSandboxNames?: ReadonlyMap<EnvironmentId, string>;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly hostEnvironmentId?: EnvironmentId | null;
}): EnvironmentId[] {
  const expectedSshHost = input.sshHost?.trim() || `sbx-${input.sandboxName}`;
  const expectedLabels = sandboxLabelsForEntry({
    name: input.sandboxName,
    sshHost: input.sshHost ?? null,
    profile: input.profile ?? null,
  });
  const matched: EnvironmentId[] = [];
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === input.hostEnvironmentId) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (input.s3EnvironmentId && environmentId === input.s3EnvironmentId) {
      matched.push(environmentId);
      continue;
    }
    if (input.persistedSandboxNames?.get(environmentId) === input.sandboxName) {
      matched.push(environmentId);
      continue;
    }
    const extractedName = extractSandboxNameFromCatalogEntry(entry);
    if (
      extractedName === input.sandboxName ||
      catalogEntryHasSshHost(entry, expectedSshHost) ||
      catalogEntryLabels(entry).some((label) => expectedLabels.has(label))
    ) {
      matched.push(environmentId);
    }
  }
  return matched;
}

/**
 * Selects sandboxes that can be connected (`hasSshPlugin`, `hasT3Plugin`, or `hasS3Plugin`) and
 * do not yet have a matching connection entry in the client's catalog, preserving input order.
 */
export function selectDisconnectedConnectableSandboxes<
  T extends Pick<
    SandboxEntry,
    "name" | "sshHost" | "hasSshPlugin" | "hasT3Plugin" | "hasS3Plugin" | "s3EnvironmentId"
  > & { readonly profile?: string | null | undefined },
>(input: {
  readonly sandboxes: ReadonlyArray<T>;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly hostEnvironmentId?: EnvironmentId | null;
  readonly persistedSandboxNames?: ReadonlyMap<EnvironmentId, string>;
}): T[] {
  return input.sandboxes.filter(
    (sandbox) =>
      (sandbox.hasSshPlugin || sandbox.hasT3Plugin || Boolean(sandbox.hasS3Plugin)) &&
      findMatchingSandboxEnvironmentIds({
        sandboxName: sandbox.name,
        sshHost: sandbox.sshHost ?? null,
        s3EnvironmentId: sandbox.s3EnvironmentId ?? null,
        profile: sandbox.profile ?? null,
        ...(input.persistedSandboxNames
          ? { persistedSandboxNames: input.persistedSandboxNames }
          : {}),
        catalogEntries: input.catalogEntries,
        hostEnvironmentId: input.hostEnvironmentId ?? null,
      }).length === 0,
  );
}

/** The saved connection that reaches a sandbox: by S3 Connect environment ID, SSH host, then label. */
export function matchSandboxConnectedEnvironment(
  sandbox: Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
  },
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
): EnvironmentId | null {
  if (sandbox.s3EnvironmentId) {
    const entry = entries.get(sandbox.s3EnvironmentId as EnvironmentId);
    if (
      entry &&
      entry.target._tag !== "PrimaryConnectionTarget" &&
      entry.enabled &&
      entry.unsupportedReason === undefined
    ) {
      return sandbox.s3EnvironmentId as EnvironmentId;
    }
  }
  for (const [environmentId, entry] of entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    if (sandbox.sshHost && catalogEntryHasSshHost(entry, sandbox.sshHost)) {
      return environmentId;
    }
  }
  const expectedLabels = sandboxLabelsForEntry(sandbox);
  for (const [environmentId, entry] of entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (catalogEntryLabels(entry).some((label) => expectedLabels.has(label))) {
      return environmentId;
    }
  }
  return null;
}

/**
 * Finds the `SandboxEntry` corresponding to a saved environment ID, prioritizing explicit
 * `s3EnvironmentId` links over connected-environment matching, persisted names, and legacy SSH/label
 * fallbacks.
 */
export function findSandboxEntryForEnvironment<
  T extends Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
  },
>(input: {
  readonly environmentId: EnvironmentId;
  readonly sandboxes: ReadonlyArray<T>;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly knownSandboxName?: string | null | undefined;
}): T | null {
  for (const candidate of input.sandboxes) {
    if (candidate.s3EnvironmentId === input.environmentId) {
      return candidate;
    }
  }
  for (const candidate of input.sandboxes) {
    if (matchSandboxConnectedEnvironment(candidate, input.catalogEntries) === input.environmentId) {
      return candidate;
    }
  }
  const entry = input.catalogEntries.get(input.environmentId);
  if (entry?.target._tag === "PrimaryConnectionTarget") {
    return null;
  }
  const knownName = input.knownSandboxName?.trim() || null;
  const extractedName = entry ? extractSandboxNameFromCatalogEntry(entry) : null;
  const entryLabels = entry ? catalogEntryLabels(entry) : [];
  for (const candidate of input.sandboxes) {
    if (
      (knownName !== null && candidate.name === knownName) ||
      (extractedName !== null && candidate.name === extractedName)
    ) {
      return candidate;
    }
    if (
      entry &&
      catalogEntryHasSshHost(entry, candidate.sshHost?.trim() || `sbx-${candidate.name}`)
    ) {
      return candidate;
    }
    if (entryLabels.length > 0) {
      const candidateLabels = sandboxLabelsForEntry(candidate);
      if (entryLabels.some((label) => candidateLabels.has(label))) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Collects all catalog environment IDs (including disabled relay entries with a matching
 * `s3EnvironmentId`, persisted sandbox names, or matching labels) that correspond to the provided
 * sandboxes.
 */
export function collectMatchedSandboxEnvironmentIds(input: {
  readonly sandboxes: ReadonlyArray<
    Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId"> & {
      readonly profile?: string | null | undefined;
    }
  >;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly hostEnvironmentId?: EnvironmentId | null;
  readonly persistedSandboxNames?: ReadonlyMap<EnvironmentId, string>;
}): EnvironmentId[] {
  const matched = new Set<EnvironmentId>();
  const liveNames = new Set(input.sandboxes.map((sandbox) => sandbox.name));
  const liveLabels = new Set<string>();
  for (const sandbox of input.sandboxes) {
    for (const label of sandboxLabelsForEntry(sandbox)) {
      liveLabels.add(label);
    }
  }
  for (const sandbox of input.sandboxes) {
    if (sandbox.s3EnvironmentId) {
      const s3EnvId = sandbox.s3EnvironmentId as EnvironmentId;
      const entry = input.catalogEntries.get(s3EnvId);
      if (
        entry &&
        entry.target._tag !== "PrimaryConnectionTarget" &&
        s3EnvId !== input.hostEnvironmentId
      ) {
        matched.add(s3EnvId);
      }
    }
    const connectedId = matchSandboxConnectedEnvironment(sandbox, input.catalogEntries);
    if (
      connectedId !== null &&
      connectedId !== input.hostEnvironmentId &&
      input.catalogEntries.get(connectedId)?.target._tag !== "PrimaryConnectionTarget"
    ) {
      matched.add(connectedId);
    }
  }
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === input.hostEnvironmentId) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    const persistedName = input.persistedSandboxNames?.get(environmentId)?.trim();
    if (persistedName && liveNames.has(persistedName)) {
      matched.add(environmentId);
      continue;
    }
    if (catalogEntryLabels(entry).some((label) => liveLabels.has(label))) {
      matched.add(environmentId);
    }
  }
  return [...matched];
}

/**
 * The saved connection a sandbox's connection details point at, when it is on and usable:
 * a relay sandbox by its environment, and pairing/SSH sandboxes by origin, SSH host, or label.
 */
export function findCatalogEnvironmentForSandboxConnection(input: {
  readonly connection: SandboxConnectionInfo;
  readonly sandboxName: string;
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly usable: (environmentId: EnvironmentId) => boolean;
}): EnvironmentId | null {
  const { connection, entries, usable } = input;
  if (connection.kind === "relay") {
    const environmentId = connection.environmentId as EnvironmentId;
    return entries.get(environmentId)?.enabled && usable(environmentId) ? environmentId : null;
  }

  for (const [environmentId, entry] of entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    const matched =
      connection.kind === "pairing"
        ? catalogEntryHasHttpOrigin(entry, connection.httpBaseUrl) ||
          (connection.sshHost ? catalogEntryHasSshHost(entry, connection.sshHost) : false)
        : catalogEntryHasSshHost(entry, connection.sshHost);
    if (matched && usable(environmentId)) return environmentId;
  }

  const labelFallback = matchSandboxConnectedEnvironment(
    { name: input.sandboxName, sshHost: connection.sshHost ?? null },
    entries,
  );
  return labelFallback !== null && usable(labelFallback) ? labelFallback : null;
}

export function formatSandboxDisplayLabel(label: string | null | undefined): string | null {
  const trimmed = label?.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^sbx(?:\s+|-)/i, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

export type SandboxSleepState = "awake" | "asleep" | "waking" | "deleted";

const SANDBOX_ASLEEP_ERROR_PATTERNS = [
  /\bis asleep\b/i,
  /\bno-wake\b/i,
  /\bsandbox\b.*\basleep\b/i,
  /\bsbx up\b/i,
] as const;

const SANDBOX_DELETED_ERROR_PATTERNS = [
  /\bno sandbox named\b/i,
  /\bsandbox\b.*\b(not found|does not exist|deleted|removed)\b/i,
  /\bcould not resolve hostname sbx-/i,
] as const;

/**
 * Recognizes connection errors emitted by `sbxctl` (`SBX_SSH_NO_WAKE=1` or asleep sandboxes)
 * so the UI can treat an unreachable sandbox as asleep immediately, before `sbx status` refreshes.
 */
export function isSandboxAsleepErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  return SANDBOX_ASLEEP_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

/**
 * Recognizes connection errors emitted when a sandbox has been deleted (`sbx rm`) so the UI can
 * mark it deleted immediately before cached `sbx status` refreshes.
 */
export function isSandboxDeletedErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  return SANDBOX_DELETED_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

export function shouldRefreshSandboxStatusOnDisconnect(input: {
  readonly sandboxStatus: SandboxEntry["status"] | "waking" | null | undefined;
  readonly connectionPhase: EnvironmentConnectionPresentation["phase"] | null | undefined;
  readonly connectionError?: string | null | undefined;
}): boolean {
  if (
    input.connectionPhase === null ||
    input.connectionPhase === undefined ||
    input.connectionPhase === "connected" ||
    input.connectionPhase === "connecting" ||
    input.connectionPhase === "offline"
  ) {
    return false;
  }
  if (isSandboxAsleepErrorMessage(input.connectionError) && input.sandboxStatus !== "asleep") {
    return true;
  }
  if (isSandboxDeletedErrorMessage(input.connectionError) && input.sandboxStatus !== null) {
    return true;
  }
  return (
    (input.connectionPhase === "reconnecting" || input.connectionPhase === "error") &&
    input.sandboxStatus !== "asleep" &&
    input.sandboxStatus !== "waking"
  );
}

/**
 * Resolves the UI sleep state for an existing sandbox from local waking overrides, live
 * connection state, cached `sbx status` output, and no-wake SSH error hints.
 */
export function resolveSandboxSleepState(input: {
  readonly sandboxStatus?: SandboxEntry["status"] | "waking" | null | undefined;
  readonly connectionPhase?: EnvironmentConnectionPresentation["phase"] | null | undefined;
  readonly connectionError?: string | null | undefined;
  readonly isWaking?: boolean | undefined;
  readonly isDeleted?: boolean | undefined;
}): SandboxSleepState | null {
  if (input.isWaking) {
    return "waking";
  }
  if (input.connectionPhase === "connected") {
    return "awake";
  }
  if (isSandboxDeletedErrorMessage(input.connectionError)) {
    return "deleted";
  }
  if (input.sandboxStatus === "asleep") {
    return "asleep";
  }
  if (input.sandboxStatus === "waking") {
    return "waking";
  }
  if (isSandboxAsleepErrorMessage(input.connectionError)) {
    return "asleep";
  }
  if (input.sandboxStatus === "awake") {
    return "awake";
  }
  if (input.isDeleted && input.connectionPhase !== "connecting") {
    return "deleted";
  }
  return null;
}

/** Collects deduplicated selectable compute providers from `status.providers` and profiles. */
export function collectSandboxProviders(
  status: Pick<SandboxStatusResult, "providers" | "profiles"> | null | undefined,
): ReadonlyArray<SandboxProfileProvider> {
  if (!status) return [];
  const groups: Array<ReadonlyArray<SandboxProfileProvider>> = [];
  if (status.providers && status.providers.length > 0) {
    groups.push(status.providers);
  }
  for (const profile of status.profiles) {
    if (profile.providers && profile.providers.length > 0) {
      groups.push(profile.providers);
      continue;
    }
    const bare = validateSandboxProviderName(profile.provider);
    if (bare) {
      groups.push([{ name: bare, description: bare }]);
    }
  }
  return mergeSandboxProviders(...groups);
}
