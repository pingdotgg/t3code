import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";
import { type M, getMessages, mSource, msg } from "gt-react-native";

const FORK_RELEASES_URL = "https://api.github.com/repos/kargnas/t3code/releases?per_page=100";
const FORK_APK_TAG_PREFIX = "android-dev-";
const FORK_BUILD_VERSION = /^\d+\.\d+\.\d+-fork\.\d{8}\.\d+$/;

const GitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.Boolean,
  assets: Schema.Array(Schema.Struct({ name: Schema.String, browser_download_url: Schema.String })),
});
const decodeGitHubReleases = Schema.decodeUnknownSync(Schema.Array(GitHubRelease));

export interface ForkApk {
  readonly version: string;
  readonly downloadUrl: string;
}

export function newestForkApk(
  releases: ReadonlyArray<typeof GitHubRelease.Type>,
  runningVersion: string,
  m: M = mSource,
): ForkApk | null {
  if (!FORK_BUILD_VERSION.test(runningVersion)) {
    throw new Error(
      m(
        msg`Version ${{ version: runningVersion }} is not a fork build, so it cannot check for updates.`,
      ),
    );
  }
  let newest: ForkApk | null = null;
  for (const release of releases) {
    const version = release.tag_name.slice(FORK_APK_TAG_PREFIX.length);
    const apk = release.assets.find((asset) => asset.name.endsWith(".apk"));
    if (
      release.draft ||
      !release.tag_name.startsWith(FORK_APK_TAG_PREFIX) ||
      !FORK_BUILD_VERSION.test(version) ||
      !apk
    ) {
      continue;
    }
    if (compareSemverVersions(version, newest?.version ?? runningVersion) > 0) {
      newest = { version, downloadUrl: apk.browser_download_url };
    }
  }
  return newest;
}

export async function findNewerForkApk(runningVersion: string): Promise<ForkApk | null> {
  const m = await getMessages();
  const response = await fetch(FORK_RELEASES_URL, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) {
    throw new Error(m(msg`Could not check releases (${{ status: response.status }}). Try again.`));
  }
  return newestForkApk(decodeGitHubReleases(await response.json()), runningVersion, m);
}
