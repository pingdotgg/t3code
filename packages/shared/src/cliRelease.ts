import { compareSemverVersions } from "./semver.ts";

export const CLI_RELEASE_REPOSITORY = "luinbytes/l3code";
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
export const CLI_RELEASE_BASE_URL_ENV = "L3CODE_RELEASE_BASE_URL";

// release.yml publishes linux-x64. Keep the other keys for compatible archive mirrors and local builds.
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
  return `l3-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

/** Where `l3 update` and server updates download from; nothing overrides it. */
const CLI_RELEASE_DOWNLOAD_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;

/** github.com answers release downloads with a redirect to one of these asset hosts. */
const CLI_RELEASE_ASSET_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

/** Whether a release download, or a redirect it follows, stays on GitHub's release hosts. */
export function isCliReleaseAssetUrl(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed?.protocol === "https:" && CLI_RELEASE_ASSET_HOSTS.has(parsed.host);
}

/** The SSH bootstrap's download base; it alone still honors an archive mirror. */
export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DOWNLOAD_BASE_URL,
): string {
  return `${(baseUrl?.trim() || CLI_RELEASE_DOWNLOAD_BASE_URL).replace(/\/+$/, "")}/v${version}`;
}

/** A file of release `version` on the fork's GitHub releases. */
export function cliReleaseAssetUrl(version: string, fileName: string): string {
  return `${CLI_RELEASE_DOWNLOAD_BASE_URL}/v${encodeURIComponent(version)}/${encodeURIComponent(fileName)}`;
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
export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/** The desktop update track a build belongs to. Preview builds have no feed and read as Stable. */
export function desktopUpdateChannelOf(version: string): "latest" | "nightly" {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

/** Why a desktop app update that prepared another build than the user confirmed stops before installing. */
export function desktopUpdateVersionChangedReason(confirmed: string, prepared: string): string {
  return `The desktop app prepared L3 Code ${prepared}, not the ${confirmed} you confirmed. A new version is available: check for updates and confirm again.`;
}

/** Page until the channel matches; nightlies can push preview/stable releases past the first page. */
export function cliReleaseIndexPageUrl(page: number): string {
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`;
}

/** release.yml's stable version grammar, so discovery never offers a tag it would refuse. */
const CLI_STABLE_RELEASE_TAG = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

/**
 * The newest stable release a `l3 update` may install. Drafts, GitHub prereleases and
 * channel-suffixed tags never qualify, so the index order does not matter.
 */
export function latestStableCliReleaseVersion(
  releases: ReadonlyArray<{
    readonly tag_name: string;
    readonly draft?: boolean | undefined;
    readonly prerelease?: boolean | undefined;
  }>,
): string | undefined {
  let newest: string | undefined;
  for (const release of releases) {
    if (release.draft === true || release.prerelease === true) continue;
    const version = CLI_STABLE_RELEASE_TAG.exec(release.tag_name)?.[1];
    if (
      version !== undefined &&
      (newest === undefined || compareSemverVersions(version, newest) > 0)
    ) {
      newest = version;
    }
  }
  return newest;
}

export const CLI_RELEASES_PAGE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases`;

/** release.yml publishes only a Linux x64 archive, so other hosts update by hand. */
export function cliSelfUpdateUnsupportedReason(
  platform: NodeJS.Platform,
  arch: string,
): string | undefined {
  if (platform === "linux" && arch === "x64") return undefined;
  return `L3 Code publishes self-updates for Linux x64 only, so this ${platform}-${arch} install cannot update itself. Update it manually from ${CLI_RELEASES_PAGE_URL}.`;
}
