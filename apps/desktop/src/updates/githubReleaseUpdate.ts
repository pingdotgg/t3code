import { forkBranding } from "@t3tools/shared/desktopDistribution";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const Release = Schema.Struct({
  tag_name: Schema.String,
  prerelease: Schema.Boolean,
  draft: Schema.Boolean,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  published_at: Schema.optional(Schema.NullOr(Schema.String)),
  assets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      state: Schema.String,
      size: Schema.Number,
      digest: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const decodeRelease = Schema.decodeUnknownOption(Release);
const decodeReleaseList = Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown));

const MAX_RELEASE_PAGES = 10;

/** The `rel="next"` link of a GitHub list response, only when it stays on the API host. */
const nextPageUrl = (link: string | undefined): string | undefined => {
  const match = link === undefined ? null : /<([^>]+)>\s*;\s*rel="next"/.exec(link);
  if (match === null) return undefined;
  try {
    const url = new URL(match[1]!);
    return url.protocol === "https:" && url.hostname === "api.github.com" ? url.href : undefined;
  } catch {
    return undefined;
  }
};

const CALVER = /^[1-9]\d{3}\.(?:1[0-2]|[1-9])(?:0[1-9]|[12]\d|3[01])\.(?:0|[1-9]\d*)$/;
const SHA256_DIGEST = /^sha256:([0-9a-f]{64})$/i;

export interface GitHubReleaseOffer {
  readonly version: string;
  readonly tag: string;
  readonly downloadUrl: string;
  readonly sha256: string;
  readonly size: number;
  readonly notes: string | undefined;
  readonly releaseDate: string | undefined;
}

/**
 * Whether a build updates from GitHub release DMGs instead of an electron-updater feed. A feed
 * the managed policy names replaces GitHub, so it wins.
 */
export const usesGitHubReleaseFeed = (build: {
  readonly isFork: boolean;
  readonly platform: string;
  readonly arch: string;
  readonly isPackaged: boolean;
  readonly hasAppUpdateYml: boolean;
  readonly hasManagedFeed: boolean;
}) =>
  !build.hasManagedFeed &&
  build.isFork &&
  build.platform === "darwin" &&
  build.arch === "arm64" &&
  build.isPackaged &&
  !build.hasAppUpdateYml;

/** Drops the fork's disclaimer paragraph so the notes start at the release's own heading. */
const releaseNotesOf = (body: string | null | undefined): string | undefined => {
  const text = body?.trim();
  if (!text) return undefined;
  const heading = /^## /m.exec(text);
  return heading ? text.slice(heading.index) : text;
};

const dmgFileName = (version: string) =>
  `${forkBranding.name.replaceAll(/\s+/g, "-")}-${version}-arm64.dmg`;

/**
 * The newest stable fork release newer than `currentVersion` whose DMG is fully uploaded and
 * carries a sha256 digest. Releases that miss any of that, or that GitHub returns in an
 * unexpected shape, are skipped rather than failing the check.
 */
export const findGitHubReleaseUpdate = Effect.fn("desktop.updates.findGitHubReleaseUpdate")(
  function* (currentVersion: string, client: HttpClient.HttpClient) {
    const { pathname } = new URL(forkBranding.repositoryUrl);
    const releases: Array<unknown> = [];
    let next: string | undefined = `https://api.github.com/repos${pathname}/releases?per_page=30`;
    for (let page = 0; next !== undefined && page < MAX_RELEASE_PAGES; page++) {
      const response = yield* client.get(next, {
        headers: { accept: "application/vnd.github+json", "user-agent": forkBranding.name },
      });
      if (response.status === 404) {
        if (page === 0) return Option.none<GitHubReleaseOffer>();
        break;
      }
      yield* HttpClientResponse.filterStatusOk(response);
      releases.push(...(yield* decodeReleaseList(yield* response.json)));
      next = nextPageUrl(response.headers.link);
    }

    let newest = Option.none<GitHubReleaseOffer>();
    for (const raw of releases) {
      const release = Option.getOrUndefined(decodeRelease(raw));
      if (release === undefined || release.draft || release.prerelease) continue;
      if (!release.tag_name.startsWith(forkBranding.releaseTagPrefix)) continue;
      const version = release.tag_name.slice(forkBranding.releaseTagPrefix.length);
      if (!CALVER.test(version) || compareSemverVersions(version, currentVersion) <= 0) continue;
      if (Option.isSome(newest) && compareSemverVersions(version, newest.value.version) <= 0) {
        continue;
      }
      const file = dmgFileName(version);
      const asset = release.assets.find(
        (candidate) =>
          candidate.name === file && candidate.state === "uploaded" && candidate.size > 0,
      );
      const sha256 = asset?.digest ? SHA256_DIGEST.exec(asset.digest)?.[1] : undefined;
      if (asset === undefined || sha256 === undefined) continue;
      newest = Option.some({
        version,
        tag: release.tag_name,
        // Pinned to the repository, whatever URL the API supplies.
        downloadUrl: `${forkBranding.repositoryUrl}/releases/download/${release.tag_name}/${file}`,
        sha256: sha256.toLowerCase(),
        size: asset.size,
        notes: releaseNotesOf(release.body),
        releaseDate: release.published_at ?? undefined,
      });
    }
    return newest;
  },
  Effect.timeout("15 seconds"),
);
