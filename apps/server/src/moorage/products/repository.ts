import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";

// The same steps as `repositoryKey` in client-runtime's moorageRepositories.ts, which the server
// can't import: the app checks with that one while you type, and this one decides.

/** A web or Git address for what a person typed: they may leave out `https://`. */
function remoteOf(written: string): string {
  const text = written.trim();
  const named = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[^/\s]+:(?!\d+\/)/.test(text);
  return named ? text : `https://${text}`;
}

/** `github.com/owner/name` for any way of writing a repository; null for text that names none. */
export function repositoryKey(written: string): string | null {
  const remote = remoteOf(written);
  if (parseGitRemoteRepository(remote) === null) return null;
  const key = builtInSourceControlDefinitions.repositoryKeyFromRemote(remote);
  return builtInSourceControlDefinitions.canonicalRepositoryKey(key.toLowerCase());
}

/** How the settings show it: `github.com/Owner/name`, as `repositoryLabel` on the web does. */
export function repositoryLabel(written: string): string {
  return written
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
}
