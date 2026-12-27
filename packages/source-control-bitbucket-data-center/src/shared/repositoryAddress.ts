import { canonicalRepositoryPath } from "@t3tools/shared/git";

/** A repository as the REST API addresses it. A personal project's key is `~` and the user's slug. */
export interface RepositoryAddress {
  /** The path Bitbucket is mounted below, such as `/bitbucket`, or empty. */
  readonly mount: string;
  readonly project: string;
  readonly slug: string;
}

// The browser's address of a repository, `/projects/KEY/repos/slug` or `/users/name/repos/slug`.
const WEB_PATH = /^((?:\/[^/]+)*?)\/(projects|users)\/([^/]+)\/repos\/([^/]+)(\/.*)?$/iu;
const HTTP_CLONE_PATH = /^((?:\/[^/]+)*?)\/scm\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/iu;
const TWO_SEGMENTS = /^\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/u;
const PROJECT_KEY = /^~?[\w.-]+$/u;
const REPOSITORY_SLUG = /^[\w.-]+$/u;

function address(
  mount: string,
  project: string | undefined,
  slug: string | undefined,
): RepositoryAddress | null {
  try {
    const key = decodeURIComponent(project ?? "");
    const name = decodeURIComponent(slug ?? "");
    return PROJECT_KEY.test(key) && REPOSITORY_SLUG.test(name) && !/^\.+$/u.test(name)
      ? // Bitbucket writes project keys in upper case, but clone URLs in lower case.
        { mount, project: key.startsWith("~") ? key : key.toUpperCase(), slug: name }
      : null;
  } catch {
    return null;
  }
}

/** Reads the path of a browser page, with what follows the repository in `rest`. */
export function parseWebPath(
  path: string,
): (RepositoryAddress & { readonly rest: string; readonly webPath: string }) | null {
  const match = WEB_PATH.exec(path);
  if (match === null) return null;
  const [, mount = "", section, owner = "", slug = "", rest = ""] = match;
  const parsed = address(mount, section?.toLowerCase() === "users" ? `~${owner}` : owner, slug);
  return parsed && { ...parsed, rest, webPath: path.slice(0, path.length - rest.length) };
}

/** Reads the path of an HTTP clone URL, `/scm/KEY/slug.git`. */
export const parseHttpClonePath = (path: string): RepositoryAddress | null => {
  const match = HTTP_CLONE_PATH.exec(path);
  return match && address(match[1] ?? "", match[2], match[3]);
};

/** Reads `KEY/slug`, as SSH clone URLs and people write it. */
export const parseTwoSegmentPath = (path: string): RepositoryAddress | null => {
  const match = TWO_SEGMENTS.exec(path);
  return match && address("", match[1], match[2]);
};

/** Reads any of the ways to write a repository's path. */
export function parseRepositoryPath(path: string): RepositoryAddress | null {
  const rooted = path.startsWith("/") ? path : `/${path}`;
  return parseWebPath(rooted) ?? parseHttpClonePath(rooted) ?? parseTwoSegmentPath(rooted);
}

export const repositoryName = ({ project, slug }: RepositoryAddress): string =>
  `${project}/${slug}`;

export const canonicalRepositoryName = (repository: RepositoryAddress): string =>
  canonicalRepositoryPath(repositoryName(repository));

export const repositoryWebPath = ({ mount, project, slug }: RepositoryAddress): string =>
  project.startsWith("~")
    ? `${mount}/users/${project.slice(1)}/repos/${slug}`
    : `${mount}/projects/${project}/repos/${slug}`;

/** The HTTP clone URL of the repository a browser URL names. */
export function httpCloneUrl(webUrl: URL): string | null {
  const parsed = parseWebPath(webUrl.pathname);
  if (parsed === null) return null;
  // Keeps the credentials and port a private clone relies on.
  const url = new URL(webUrl);
  url.pathname = `${parsed.mount}/scm/${repositoryName(parsed)}.git`;
  url.search = "";
  url.hash = "";
  return url.href;
}
