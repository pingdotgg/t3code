import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { repositoryGroupingKeyOf, type RepositoryIdentity } from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";

/** A web or Git address for what a person typed: they may leave out `https://`. */
function remoteOf(written: string): string {
  const text = written.trim();
  const named = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[^/\s]+:(?!\d+\/)/.test(text);
  return named ? text : `https://${text}`;
}

/** Azure DevOps and Bitbucket answer on more than one host, so a key is compared in one spelling. */
function oneSpelling(key: string): string {
  return sourceControlClients.canonicalRepositoryKey(key.toLowerCase());
}

/**
 * `github.com/owner/name` for any way of writing a repository (https, ssh, `.git`, capitals), the
 * same key T3 Code's server gives a checkout. Null for text that names no repository.
 */
export function repositoryKey(written: string): string | null {
  const remote = remoteOf(written);
  return parseGitRemoteRepository(remote) === null
    ? null
    : oneSpelling(sourceControlClients.repositoryKeyFromRemote(remote));
}

/** A typed repository as the settings show it: `github.com/Owner/name`. */
export function repositoryLabel(written: string): string {
  return written
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
}

interface Folder {
  readonly isScratch?: boolean | undefined;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

/**
 * Whether a folder T3 Code knows is a checkout of `key`. This is the only place that decides it.
 * A fork's checkout belongs to the fork (`origin`), where its branches are pushed, and not to the
 * repository it was forked from (`upstream`). T3 Code groups its thread list by the same key.
 */
export function isCheckoutOf(key: string | null, folder: Folder): boolean {
  const identity = folder.repositoryIdentity;
  return (
    key !== null &&
    !folder.isScratch &&
    identity != null &&
    oneSpelling(repositoryGroupingKeyOf(identity)) === key
  );
}

/** Whether T3 Code reads this checkout's pull requests from `key`: a fork's come from `upstream`. */
export function listsPullRequestsOf(key: string | null, folder: Folder): boolean {
  const identity = folder.repositoryIdentity;
  return key !== null && identity != null && oneSpelling(identity.canonicalKey) === key;
}

/** Whether a pull request or issue on `host` in `repository` belongs to `key`. */
export function isInRepository(
  key: string | null,
  item: { readonly host?: string | undefined; readonly repository: string },
): boolean {
  if (key === null) return false;
  const path = item.repository.toLowerCase();
  return item.host === undefined
    ? key.slice(key.indexOf("/") + 1) === path
    : oneSpelling(`${item.host}/${path}`) === key;
}
