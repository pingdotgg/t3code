import { parseUrl } from "@t3tools/shared/url";
import { videoMimeType } from "@t3tools/shared/video";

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

/** The web URL of the repository a change request or issue belongs to. */
function pageRepositoryUrl(page: {
  readonly provider: string;
  readonly url: string;
}): string | null {
  const link = sourceControlClients.parseChangeRequestUrl(page.url)?.link;
  if (link) return link.repositoryUrl;
  const url = parseUrl(page.url);
  return (
    url && (sourceControlClients.find(page.provider)?.repositoryUrlFromPage?.(url, true) ?? null)
  );
}

/**
 * Forges link uploads root-relative, as GitCafe's `/api/attachments/<id>`. In a change request or
 * issue body that always means the forge, never a path on the machine rendering it: the repository for
 * a host that says so, as GitLab's `/uploads/<secret>/<name>`, otherwise its origin.
 * An absolute link loses the host's `referenceFormat`.
 */
export function resolveChangeRequestMediaUrl(
  url: string,
  page: { readonly provider: string; readonly url: string },
): string {
  const host = sourceControlClients.find(page.provider);
  const pageRelative = host?.pageRelativeLinks === true && url.startsWith("../");
  if (!pageRelative && !/^\/(?![/\\])/u.test(url)) {
    return host?.referenceFormat ? url.replace(host.referenceFormat, "$1") : url;
  }
  const repositoryUrl = host?.isRepositoryRelativePath?.(url) ? pageRepositoryUrl(page) : null;
  try {
    return repositoryUrl === null
      ? new URL(url, page.url).href
      : `${repositoryUrl.replace(/\/+$/u, "")}${url}`;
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

/** Whether an image in a pull request or issue body is a page of its gallery: web media, not a video. */
export function isPullRequestGalleryImage(url: string): boolean {
  return (
    /^https?:\/\//i.test(withHttpsScheme(url)) &&
    videoMimeType({ name: url.split(/[?#]/)[0] ?? url, mimeType: "" }) === null
  );
}
