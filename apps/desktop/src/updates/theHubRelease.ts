import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";

/**
 * TruHub was renamed The Hub with new install ids. macOS refuses an update whose bundle id
 * differs, so installs on the old id move over by installing The Hub beside themselves.
 * Literal on purpose: The Hub's own build must never find itself and offer to move.
 */
export const LEGACY_APP_ID = "com.trulyfree.trucode";
const THE_HUB_ASSET_PREFIX = "TheHub-";

export const GitHubReleaseListing = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.Boolean,
    prerelease: Schema.Boolean,
    assets: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
);
export type GitHubReleaseListing = typeof GitHubReleaseListing.Type;

export interface TheHubRelease {
  readonly version: string;
}

/** The newest published (not draft, not prerelease) release that ships The Hub's assets. */
export const selectTheHubRelease = (releases: GitHubReleaseListing): TheHubRelease | undefined => {
  let newest: string | undefined;
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    if (!release.assets.some((asset) => asset.name.startsWith(THE_HUB_ASSET_PREFIX))) continue;
    const version = release.tag_name.replace(/^v/u, "");
    if (newest === undefined || compareSemverVersions(version, newest) > 0) newest = version;
  }
  return newest === undefined ? undefined : { version: newest };
};

/**
 * The version a release's `latest-mac.yml` or `latest-linux.yml` offers, when that release is
 * The Hub's. Read when the releases API refuses (it allows 60 unsigned requests an hour per IP).
 */
export const theHubReleaseFromManifest = (manifest: string): TheHubRelease | undefined => {
  const urls = Array.from(manifest.matchAll(/^\s*-\s*url:\s*['"]?([^'"\s]+)/gmu), (match) =>
    String(match[1]),
  );
  if (!urls.some((url) => url.startsWith(THE_HUB_ASSET_PREFIX))) return undefined;
  const version = /^version:\s*['"]?([^'"\s]+)/mu.exec(manifest)?.[1];
  return version === undefined ? undefined : { version };
};
