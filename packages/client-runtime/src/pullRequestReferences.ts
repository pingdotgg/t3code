import { sourceControlClients, type ReferenceAutolink } from "./sourceControlClients.ts";

/**
 * Finds the references the change request's host links in plain text, resolved against the change
 * request's repository. Null when the host links none.
 */
export function changeRequestReferenceAutolinker(
  changeRequest: { readonly provider: string; readonly url: string } | null | undefined,
): ((text: string) => ReadonlyArray<ReferenceAutolink>) | null {
  if (!changeRequest) return null;
  const find = sourceControlClients.get(changeRequest.provider).referenceAutolinks;
  const repositoryUrl = sourceControlClients.parseChangeRequestUrl(changeRequest.url)?.link
    .repositoryUrl;
  return find === undefined || repositoryUrl === undefined
    ? null
    : (text) => find(text, repositoryUrl);
}

/**
 * GitLab writes project uploads with a leading slash even though they belong to the project.
 * Other root-relative paths, such as GitCafe's `/api/attachments/<id>`, belong to the origin.
 */
export function resolveChangeRequestMediaUrl(url: string, changeRequestUrl: string): string {
  if (!/^\/(?![/\\])/u.test(url)) return url;
  try {
    if (url.startsWith("/uploads/")) {
      const request = sourceControlClients.parseChangeRequestUrl(changeRequestUrl);
      if (request?.definition.kind === "gitlab") {
        return new URL(url.slice(1), `${request.link.repositoryUrl}/`).href;
      }
    }
    return new URL(url, changeRequestUrl).href;
  } catch {
    return url;
  }
}
