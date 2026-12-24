import {
  managedNightlyDeniedMessage,
  managedUpdatesMessage,
  type ManagedPolicyDocument,
} from "@t3tools/contracts/managedPolicy";
import {
  CLI_RELEASE_FEED_ORGANIZATION,
  CLI_RELEASE_FEED_URL,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";

/**
 * The update mirror the policy sends updates to, or `undefined` for the public releases. It wins
 * over the environment, which a user can set.
 */
export function managedUpdateMirror(document: ManagedPolicyDocument | undefined) {
  const feedUrl = document?.limits?.updates?.feedUrl;
  return feedUrl === undefined || document === undefined
    ? undefined
    : { organization: document.organization, feedUrl };
}

/**
 * Where updates come from: the policy's mirror, else S3 Code's own release feed. S3 Code has no
 * GitHub releases, so the feed stands in for them; T3CODE_RELEASE_BASE_URL, when set, still picks
 * another download host and leaves the GitHub release lookup to find versions.
 */
export function updateMirror(
  document: ManagedPolicyDocument | undefined,
  releaseBaseUrl: string | undefined,
) {
  return (
    managedUpdateMirror(document) ??
    (releaseBaseUrl?.trim()
      ? undefined
      : { organization: CLI_RELEASE_FEED_ORGANIZATION, feedUrl: CLI_RELEASE_FEED_URL })
  );
}

/**
 * Why the managed policy refuses an update a user or maintainer asked for, or `undefined` when it
 * allows it. Background downloads follow the same limits as explicit requests.
 * Pass `targetChannel` when the caller picks the release; the desktop app gates its own channel.
 */
export function managedUpdateRefusal(
  document: ManagedPolicyDocument | undefined,
  targetChannel?: CliReleaseChannel,
): string | undefined {
  const updates = document?.limits?.updates;
  if (document === undefined || updates === undefined) return undefined;
  if (updates.mode === "off") return managedUpdatesMessage(document.organization);
  if (updates.allowNightly === false && targetChannel !== undefined && targetChannel !== "stable") {
    return managedNightlyDeniedMessage(document.organization);
  }
  return undefined;
}
