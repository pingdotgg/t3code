import { sourceControlClients, type ReferenceAutolink } from "./sourceControlClients.ts";

export interface ReferenceAutolinker {
  (text: string): ReadonlyArray<ReferenceAutolink>;
  readonly candidate?: RegExp | undefined;
}

/**
 * Finds the references the change request's host links in plain text, resolved against the change
 * request's repository. Null when the host links none.
 */
export function changeRequestReferenceAutolinker(
  changeRequest: { readonly provider: string; readonly url: string } | null | undefined,
): ReferenceAutolinker | null {
  if (!changeRequest) return null;
  const find = sourceControlClients.get(changeRequest.provider).referenceAutolinks;
  const repositoryUrl = sourceControlClients.parseChangeRequestUrl(changeRequest.url)?.link
    .repositoryUrl;
  if (find === undefined || repositoryUrl === undefined) return null;
  const autolinks = (text: string) => find(text, repositoryUrl);
  autolinks.candidate = find.candidate;
  return autolinks;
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

export function resolveRelativeArtifactLink(href: string, artifactUrl: string | undefined) {
  if (!artifactUrl || !href || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return null;
  try {
    const base = new URL(artifactUrl);
    const link = new URL(href, base);
    return link.origin === base.origin ? link.href : null;
  } catch {
    return null;
  }
}

/** Native image loaders have no document scheme to inherit, so `//host/path` needs one spelled out. */
export function withHttpsScheme(url: string): string {
  return /^\/\/(?![/\\])/u.test(url) ? `https:${url}` : url;
}
