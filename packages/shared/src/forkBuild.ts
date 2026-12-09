/**
 * A fork build's version is `<core>-fork.<builtAt>+<commit>`. Commits of one fork often share a
 * manifest version, and the service launcher only moves to a newer version, so `builtAt` (epoch
 * seconds) makes every build on a host newer than the one before. The commit names the build.
 */
const FORK_BUILD_VERSION = /^(\d+\.\d+\.\d+)-fork\.(\d+)\+([0-9a-f]{40}(?:[0-9a-f]{24})?)$/;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const FORK_UPDATE_TARGET_PREFIX = "fork:";

export const isForkCommit = (value: string): boolean => COMMIT.test(value);

export function forkBuildVersion(input: {
  /** The manifest version of the commit; only its `major.minor.patch` is kept. */
  readonly baseVersion: string;
  readonly builtAtSeconds: number;
  readonly commit: string;
}): string | undefined {
  const core = /^\d+\.\d+\.\d+/.exec(input.baseVersion.trim())?.[0];
  if (core === undefined || !isForkCommit(input.commit)) return undefined;
  return `${core}-fork.${Math.floor(input.builtAtSeconds)}+${input.commit}`;
}

/** The commit a fork build was made from; undefined for a release. */
export function forkBuildCommitOf(version: string | null | undefined): string | undefined {
  return version == null ? undefined : FORK_BUILD_VERSION.exec(version.trim())?.[3];
}

/** The build time, in epoch seconds, in a fork build's version; undefined for a release. */
export function forkBuildTimeOf(version: string | null | undefined): number | undefined {
  const seconds = version == null ? undefined : FORK_BUILD_VERSION.exec(version.trim())?.[2];
  return seconds === undefined ? undefined : Number(seconds);
}

export const isForkBuildVersion = (version: string | null | undefined): boolean =>
  forkBuildCommitOf(version) !== undefined;

/**
 * What a client sends as `targetVersion` to move a fork host to a commit. It is not a version, so
 * a host that runs releases refuses it instead of reading it as one.
 */
export const forkUpdateTarget = (commit: string): string => `${FORK_UPDATE_TARGET_PREFIX}${commit}`;

/**
 * The update a fork host on `serverVersion` needs when its branch is at `head`. Null when it runs
 * that commit, or when `head` is unknown.
 */
export function forkUpdateTargetFor(
  serverVersion: string,
  head: string | undefined,
): string | null {
  return head === undefined || forkBuildCommitOf(serverVersion) === head
    ? null
    : forkUpdateTarget(head);
}

export function forkUpdateTargetCommit(target: string): string | undefined {
  const trimmed = target.trim();
  if (!trimmed.startsWith(FORK_UPDATE_TARGET_PREFIX)) return undefined;
  const commit = trimmed.slice(FORK_UPDATE_TARGET_PREFIX.length);
  return isForkCommit(commit) ? commit : undefined;
}

/**
 * Whether a server reporting `serverVersion` runs `target`: a version, or a fork update target.
 * Fork builds compare by commit, since each host stamps its own build time into the version.
 */
export function serverRunsUpdateTarget(serverVersion: string, target: string): boolean {
  const commit = forkUpdateTargetCommit(target) ?? forkBuildCommitOf(target);
  return commit === undefined
    ? serverVersion === target
    : forkBuildCommitOf(serverVersion) === commit;
}

export const shortForkCommit = (commit: string): string => commit.slice(0, 7);

/** A version as a person reads it: a fork build shows its commit, a fork target its commit too. */
export function displayVersion(version: string): string {
  const commit = forkBuildCommitOf(version) ?? forkUpdateTargetCommit(version);
  return commit === undefined ? version : `fork ${shortForkCommit(commit)}`;
}
