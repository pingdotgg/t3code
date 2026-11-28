/**
 * Fork builds carry `-gils.<n>` in their version (gils-studio/t3code#110). Upstream's update paths
 * would replace them with an upstream release that lacks the fork's migrations; fork hosts move
 * through `tools/server-runtime/ship.sh` instead.
 */
const FORK_VERSION_MARKER = "-gils.";

export const isForkVersion = (version: string): boolean => version.includes(FORK_VERSION_MARKER);

/** Why a fork server refuses to update to `targetVersion`, or undefined when it may. */
export function forkUpdateRefusal(input: {
  readonly currentVersion: string;
  readonly targetVersion: string;
}): string | undefined {
  if (!isForkVersion(input.currentVersion) || isForkVersion(input.targetVersion.trim())) {
    return undefined;
  }
  return `This is the Gils fork of t3 (${input.currentVersion}); t3@${input.targetVersion.trim()} is an upstream release and would replace it. Fork hosts update with tools/server-runtime/ship.sh from gils-studio/t3code.`;
}
