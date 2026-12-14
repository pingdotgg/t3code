import { oneRepositorySpelling, repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import { repositoryGroupingKeyOf, type RepositoryIdentity } from "@t3tools/contracts";

export { repositoryKey };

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

/** The same for a list, where the host most repositories share would push out what tells them apart. */
export function shortRepository(written: string): string {
  return repositoryLabel(written).replace(/^github\.com\//i, "");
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
    oneRepositorySpelling(repositoryGroupingKeyOf(identity)) === key
  );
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
    : oneRepositorySpelling(`${item.host}/${path}`) === key;
}
