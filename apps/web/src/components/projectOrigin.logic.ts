import { normalizePastedCloneUrl } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId, ScopedProjectRef, VcsRemoteTestFailure } from "@t3tools/contracts";
import { isHostedGitRemote } from "@t3tools/shared/git";
import { msg } from "gt-react";

/**
 * The address a typed value is saved as: `owner/repo` and a repository's web page become its
 * clone address on the default host. Null when the value names no repository on a host.
 */
export function resolveOriginInput(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const url = normalizePastedCloneUrl(trimmed);
  return isHostedGitRemote(url) ? url : null;
}

export const REMOTE_TEST_FAILURE_MESSAGES: Record<VcsRemoteTestFailure, string> = {
  "invalid-address": msg(
    "Enter owner/repo, or an address such as https://github.com/owner/repo.git.",
  ),
  authentication: msg("This machine is not signed in to an account that can read this repository."),
  "host-key": msg(
    "This machine does not trust the host's SSH key yet. Connect to it once from a terminal.",
  ),
  "not-found": msg("No repository there, or this machine's account cannot see it."),
  unreachable: msg("Could not reach the host. Check the address and the network."),
};

export interface OriginMember {
  readonly environmentId: EnvironmentId;
  readonly id: ScopedProjectRef["projectId"];
  readonly isScratch?: boolean | undefined;
}

/**
 * The checkout of a project whose remote the dialog sets: the one on this machine when there is
 * one. Null for "No project" and when no checkout's server can set it.
 */
export function pickProjectOriginTarget(
  members: ReadonlyArray<OriginMember>,
  supports: (environmentId: EnvironmentId) => boolean,
  primaryEnvironmentId: EnvironmentId | null,
): ScopedProjectRef | null {
  const candidates = members.filter(
    (member) => member.isScratch !== true && supports(member.environmentId),
  );
  const member =
    candidates.find((candidate) => candidate.environmentId === primaryEnvironmentId) ??
    candidates[0];
  return member ? { environmentId: member.environmentId, projectId: member.id } : null;
}
