/* oxlint-disable t3code/no-untranslated-copy -- the fork's words, in English until it translates them (FORK.md) */
import type { ServerProvider } from "@t3tools/contracts";

/** An installed agent whose update a check could find: one it can run, or a command it names. */
export function canCheckForUpdates(provider: ServerProvider | undefined): boolean {
  const advisory = provider?.versionAdvisory;
  return (
    provider !== undefined &&
    provider.enabled &&
    provider.installed &&
    advisory !== undefined &&
    (advisory.canUpdate || advisory.updateCommand !== null)
  );
}

/** What a finished check says; a newer version shows its own Update instead. */
export function providerUpdateCheckNote(
  provider: ServerProvider | undefined,
  outcome: "done" | "failed",
): string | null {
  if (outcome === "failed") {
    return "Couldn't check. If this machine's server is older than this app, update it first.";
  }
  const advisory = provider?.versionAdvisory;
  if (advisory?.status === "current") {
    return `Up to date (${advisory.currentVersion ?? advisory.latestVersion}).`;
  }
  if (!advisory?.latestVersion) return "Couldn't find the newest version. Try again later.";
  return null;
}
