import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { compareSemverVersions, parseSemver } from "./semver.ts";

const CLI_RELEASE_REPOSITORY = "akshaynexus/akcode";
export const CLI_RELEASES_PAGE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases`;
export const AKCODE_RELEASES_LATEST_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/latest`;
export const AKCODE_ARCH_INSTALL_COMMAND =
  "curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash";
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
export const CLI_RELEASE_BASE_URL_ENV = "T3CODE_RELEASE_BASE_URL";

/** Whether a version string belongs to the legacy AK Code `-fork.N` scheme. */
export function isAkCodeForkVersion(version: string | null | undefined): boolean {
  const trimmed = version?.trim();
  if (!trimmed) return false;
  return /-fork\.\d+(?:\+[^\s]+)?$/.test(trimmed.replace(/^(?:personal-|v)(?=\d)/, ""));
}

/**
 * Whether a version string belongs to AK Code: either legacy `*-fork.N`
 * or plain SemVer `>= 1.0.0` (clear of upstream T3 Code's `0.x` line).
 */
export function isAkCodeReleaseVersion(version: string | null | undefined): boolean {
  const trimmed = version?.trim();
  if (!trimmed) return false;
  const bare = trimmed.replace(/^(?:personal-|v)(?=\d)/, "");
  if (isAkCodeForkVersion(bare)) return true;
  if (parseSemver(bare) === null) return false;
  if (cliReleaseChannelOf(bare) !== "stable") return false;
  return compareSemverVersions(bare, "1.0.0") >= 0;
}

/** Whether a server environment is running AK Code (by capability or AK Code version). */
export function isAkCodeServer(
  env:
    | {
        readonly serverVersion?: string | null | undefined;
        readonly capabilities?: {
          readonly akCode?: boolean | undefined;
          readonly issueAutoFix?: boolean | undefined;
        };
      }
    | null
    | undefined,
): boolean {
  if (!env) return false;
  return (
    env.capabilities?.akCode === true ||
    env.capabilities?.issueAutoFix === true ||
    isAkCodeReleaseVersion(env.serverVersion)
  );
}

// Keep archive keys aligned with the Linux matrix, Windows ARM64 build, and cli_archive rows in release.yml,
// and with the SSH runner's host check in packages/ssh/src/tunnel.ts.
// Node single-executables do not support darwin-x64 and segfault at startup.
const CLI_ARCHIVE_PLATFORM_KEYS = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: NodeJS.Platform,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

/** Use System32 bsdtar on Windows; Git-for-Windows GNU tar cannot open zip archives. */
export function cliArchiveTarCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `t3-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

const CLI_RELEASE_DEFAULT_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;

export function cliReleaseTags(version: string, baseUrl?: string) {
  const bare = version.replace(/^(?:personal-|v)(?=\d)/, "");
  const personal = `personal-${bare}`;
  const legacy = `v${bare}`;
  const mirror = baseUrl?.trim().replace(/\/+$/, "");
  return version === legacy ||
    (version !== personal &&
      mirror &&
      mirror !== CLI_RELEASE_DEFAULT_BASE_URL &&
      !isAkCodeReleaseVersion(bare))
    ? ([legacy, personal] as const)
    : ([personal, legacy] as const);
}

export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(
    baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL,
    cliReleaseTags(version, baseUrl)[0],
  );
}

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
export function releaseAssetUrl(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

/** A file of release `version`, from `baseUrl` laid out as GitHub's release downloads. */
export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(cliReleaseDownloadBaseUrl(version, baseUrl), fileName);
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(
    version.replace(/^(?:personal-|v)(?=\d)/, ""),
  )?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/** A version for a short line: "0.1.19 nightly" rather than its date and build number. */
export function shortReleaseVersion(version: string): string {
  const channel = cliReleaseChannelOf(version);
  return channel === "stable" ? version : `${version.slice(0, version.indexOf("-"))} ${channel}`;
}

/** Whether updating between these versions crosses Stable and Nightly. Preview builds cross nothing.
 * Hosts refuse a crossing outside a track switch, which checks the database first. */
export function crossesReleaseTrack(fromVersion: string, toVersion: string): boolean {
  const from = cliReleaseChannelOf(fromVersion);
  const to = cliReleaseChannelOf(toVersion);
  return from !== to && from !== "preview" && to !== "preview";
}

/** The desktop update track a build belongs to. Preview builds have no feed and read as Stable. */
export function desktopUpdateChannelOf(version: string): "latest" | "nightly" {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

export function desktopDownloadPage(_channel: "latest" | "nightly"): string {
  return "https://akshaynexus.github.io/akcode/";
}

/**
 * The update feed file a desktop app on this platform reads, which an update mirror publishes at
 * its root beside the release's CLI archives.
 */
export function updateFeedFileName(
  channel: "latest" | "nightly",
  platform: NodeJS.Platform,
  arch: string,
): string {
  if (platform === "darwin") return `${channel}-mac.yml`;
  if (platform === "linux")
    return arch === "arm64" ? `${channel}-linux-arm64.yml` : `${channel}-linux.yml`;
  return `${channel}.yml`;
}

/** Whether a track switch may install `found` after its database check cleared `checked`: any build
 * on the switch's track at least as new, since later releases only add migrations. */
export function acceptsTrackSwitchRelease(
  found: string,
  channel: "latest" | "nightly",
  checked: string,
): boolean {
  return (
    cliReleaseChannelOf(found) === (channel === "nightly" ? "nightly" : "stable") &&
    compareSemverVersions(found, checked) >= 0
  );
}

/** Page until the channel matches; nightlies can push preview/stable releases past the first page. */
export function cliReleaseIndexPageUrl(page: number, pageSize = 100): string {
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=${pageSize}&page=${page}`;
}

/** Draft assets are not publicly downloadable; include them only when authenticated. */
export function newestCliReleaseVersion(
  releases: ReadonlyArray<{
    readonly tag_name: string;
    readonly draft?: boolean | undefined;
  }>,
  channel: CliReleaseChannel,
  options?: { readonly includeDrafts?: boolean },
): string | undefined {
  let newest: string | undefined;
  for (const release of releases) {
    if (release.draft && options?.includeDrafts !== true) continue;
    const version = /^(?:personal-|v)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(
      release.tag_name,
    )?.[1];
    if (version === undefined) continue;
    if (
      cliReleaseChannelOf(version) === channel &&
      (newest === undefined || compareSemverVersions(version, newest) > 0)
    )
      newest = version;
  }
  return newest;
}

const NpmReleaseMigrationManifest = Schema.Struct({
  t3code: Schema.Struct({ databaseMigration: Schema.Int }),
});
const decodeNpmReleaseMigrationManifest = Schema.decodeUnknownOption(NpmReleaseMigrationManifest);

/** Highest database migration a release's server knows, from its npm `t3` manifest. */
export function npmReleaseDatabaseMigration(manifest: unknown): number | undefined {
  return Option.getOrUndefined(decodeNpmReleaseMigrationManifest(manifest))?.t3code
    .databaseMigration;
}
