// Release facts: which version is next, and whether a release is already under way.

export type Version = readonly [number, number, number];

export const parseVersion = (value: string): Version | null => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

export const compareVersions = (left: Version, right: Version) =>
  left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

export const formatVersion = (version: Version) => version.join(".");

export interface Release {
  readonly tagName: string;
  readonly isDraft: boolean;
  readonly isPrerelease?: boolean;
}

const versions = (values: ReadonlyArray<string>) =>
  values.map(parseVersion).filter((version): version is Version => version !== null);

/** The highest published (not draft, not prerelease) release, or nothing. */
export const latestPublished = (releases: ReadonlyArray<Release>): string | null => {
  const published = releases
    .filter((release) => !release.isDraft && release.isPrerelease !== true)
    .map((release) => ({ tag: release.tagName, version: parseVersion(release.tagName) }))
    .filter((entry): entry is { tag: string; version: Version } => entry.version !== null)
    .toSorted((left, right) => compareVersions(right.version, left.version));
  return published[0]?.tag ?? null;
};

export interface VersionInputs {
  /** `major.minor` of the line to release, from the release commit's apps/server/package.json. */
  readonly line: string;
  /** That package.json version itself. */
  readonly packageVersion: string;
  readonly releases: ReadonlyArray<Release>;
  readonly tags: ReadonlyArray<string>;
  /** Versions started by TruSphere's t3code-desktop-release.yml, from its run logs. */
  readonly runVersions: ReadonlyArray<string>;
  /** Versions a release coordinator holds for their own release (t3code `HUB_RESERVED_VERSIONS`). */
  readonly reserved?: ReadonlyArray<string>;
}

/**
 * The next micro version of `line` above every version seen in it: published and draft releases,
 * tags, runs of the release workflow (a run publishes the Work add-on for its version at once, so a
 * version that was ever dispatched is never used again) and the release commit's own package.json.
 * Versions of other lines are ignored, so the line never moves on its own.
 */
export const nextVersion = (inputs: VersionInputs): string => {
  const line = /^(\d+)\.(\d+)$/.exec(inputs.line);
  if (line === null) throw new Error(`Release line "${inputs.line}" is not major.minor.`);
  const [major, minor] = [Number(line[1]), Number(line[2])];
  const seen = versions([
    inputs.packageVersion,
    ...inputs.releases.map((release) => release.tagName),
    ...inputs.tags,
    ...inputs.runVersions,
    ...(inputs.reserved ?? []),
  ]).filter((version) => version[0] === major && version[1] === minor);
  const highest = Math.max(-1, ...seen.map((version) => version[2]));
  return formatVersion([major, minor, highest + 1]);
};

/** `major.minor` of a package.json version. */
export const lineOf = (packageVersion: string) => {
  const version = parseVersion(packageVersion);
  if (version === null) throw new Error(`Version "${packageVersion}" is not x.y.z.`);
  return `${version[0]}.${version[1]}`;
};

/** The version a release workflow run was dispatched with, from its first job's log. */
export const versionFromRunLog = (log: string): string | null => {
  const match = /^\S*\s+VERSION:\s*(\d+\.\d+\.\d+)\s*$/m.exec(log);
  return match?.[1] ?? null;
};

export interface Run {
  readonly name: string;
  readonly status: string;
  readonly url?: string;
}

/**
 * Whether another release is under way: a draft above the latest published release (older stale
 * drafts are ignored and never deleted), or a release or update-path run that has not completed.
 */
export const busyReasons = (input: {
  readonly releases: ReadonlyArray<Release>;
  readonly runs: ReadonlyArray<Run>;
}): ReadonlyArray<string> => {
  const latest = latestPublished(input.releases);
  const floor = latest === null ? null : parseVersion(latest);
  const drafts = input.releases
    .filter((release) => release.isDraft)
    .filter((release) => {
      const version = parseVersion(release.tagName);
      return version !== null && (floor === null || compareVersions(version, floor) > 0);
    })
    .map((release) => `draft release ${release.tagName} is above ${latest ?? "nothing published"}`);
  const running = input.runs
    .filter((run) => run.status !== "completed")
    .map((run) => `${run.name} run is ${run.status}${run.url ? ` (${run.url})` : ""}`);
  return [...drafts, ...running];
};

/** GitHub's compare status: whether `head` contains `base` (`base...head` identical or ahead). */
export const contains = (compareStatus: string) =>
  compareStatus === "identical" || compareStatus === "ahead";

/** `HUB_RESERVED_VERSIONS`: versions separated by commas or spaces, `v` prefix optional. */
export const parseReserved = (value: string | null): ReadonlyArray<string> =>
  (value ?? "").split(/[\s,]+/u).filter((part) => part !== "");
