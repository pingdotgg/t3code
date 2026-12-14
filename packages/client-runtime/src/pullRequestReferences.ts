import { sourceControlClients, type ReferenceAutolink } from "./sourceControlClients.ts";

/**
 * Resolves the repository's browser URL from a change request or issue on `provider`.
 */
export function changeRequestRepositoryUrl(
  target: { readonly provider: string; readonly url: string } | null | undefined,
): string | undefined {
  if (!target) return undefined;
  const fromChangeRequest = sourceControlClients.parseChangeRequestUrl(target.url)?.link
    .repositoryUrl;
  if (fromChangeRequest !== undefined) return fromChangeRequest;
  const provider = sourceControlClients.find(target.provider)?.kind;
  const parsedIssue = sourceControlClients.parseIssueUrl(target.url, provider);
  if (parsedIssue === null) return undefined;
  return `${new URL(target.url).origin}/${parsedIssue.link.scope}`;
}

/**
 * Finds the references the change request's host links in plain text, resolved against the change
 * request's repository. Null when the host links none.
 */
export function changeRequestReferenceAutolinker(
  changeRequest: { readonly provider: string; readonly url: string } | null | undefined,
): ((text: string) => ReadonlyArray<ReferenceAutolink>) | null {
  if (!changeRequest) return null;
  const find = sourceControlClients.get(changeRequest.provider).referenceAutolinks;
  const repositoryUrl = changeRequestRepositoryUrl(changeRequest);
  return find === undefined || repositoryUrl === undefined
    ? null
    : (text) => find(text, repositoryUrl);
}

/**
 * Forges link uploads root-relative, as GitCafe's `/api/attachments/<id>`. In a change request
 * body that always means the forge's origin, never a path on the machine rendering it.
 */
export function resolveChangeRequestMediaUrl(url: string, changeRequestUrl: string): string {
  if (!/^\/(?![/\\])/u.test(url)) return url;
  try {
    return new URL(url, changeRequestUrl).href;
  } catch {
    return url;
  }
}

/** Native image loaders have no document scheme to inherit, so `//host/path` needs one spelled out. */
export function withHttpsScheme(url: string): string {
  return /^\/\/(?![/\\])/u.test(url) ? `https:${url}` : url;
}
