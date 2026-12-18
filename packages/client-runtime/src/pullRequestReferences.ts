import { sourceControlClients, type ReferenceAutolink } from "./sourceControlClients.ts";

export interface ReferenceAutolinker {
  (text: string): ReadonlyArray<ReferenceAutolink>;
  candidate?: RegExp | undefined;
}

export interface ChangeRequestReference {
  readonly provider: string;
  readonly url: string;
}

/**
 * The repository browser URL for a change request or issue link. For a git-host issue whose URL
 * does not carry the repository route (such as GitHub's `/issues/<n>`), `repository` supplies the
 * scope when the link is on a known source control host.
 */
export function changeRequestRepositoryUrl(
  changeRequest: ChangeRequestReference | null | undefined,
  repository?: string | null,
): string | null {
  if (!changeRequest) return null;
  const parsed = sourceControlClients.parseChangeRequestUrl(changeRequest.url)?.link.repositoryUrl;
  if (parsed !== undefined) return parsed;
  const fromPage = sourceControlClients.repositoryUrlFromPage(changeRequest.url);
  if (fromPage !== null) return fromPage;
  if (
    repository === undefined ||
    repository === null ||
    repository.trim() === "" ||
    sourceControlClients.find(changeRequest.provider) === undefined
  ) {
    return null;
  }
  try {
    const url = new URL(changeRequest.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.pathname = `/${repository.replace(/^\/+|\/+$/gu, "")}`;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function referenceAutolinkerForRepository(
  provider: string,
  repositoryUrl: string,
): ReferenceAutolinker | null {
  const find = sourceControlClients.find(provider)?.referenceAutolinks;
  if (find === undefined) return null;
  const autolinks = (text: string) => find(text, repositoryUrl);
  autolinks.candidate = find.candidate;
  return autolinks;
}

/**
 * Finds the references the change request's host links in plain text, resolved against the change
 * request's repository. Null when the host links none.
 */
export function changeRequestReferenceAutolinker(
  changeRequest: { readonly provider: string; readonly url: string } | null | undefined,
): ReferenceAutolinker | null {
  if (!changeRequest) return null;
  const repositoryUrl = changeRequestRepositoryUrl(changeRequest);
  return repositoryUrl === null
    ? null
    : referenceAutolinkerForRepository(changeRequest.provider, repositoryUrl);
}

/**
 * Forges link uploads root-relative, as GitCafe's `/api/attachments/<id>`. In a change request
 * body that always means the forge's origin, never a path on the machine rendering it.
 */
export function resolveChangeRequestMediaUrl(
  url: string,
  repositoryUrl: string,
  provider?: string,
): string {
  if (!/^\/(?![/\\])/u.test(url)) return url;
  const fromHost =
    provider === undefined
      ? null
      : sourceControlClients.find(provider)?.resolveRootRelativeMediaUrl?.(url, repositoryUrl);
  if (fromHost !== null && fromHost !== undefined) return fromHost;
  try {
    return new URL(url, repositoryUrl).href;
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
