import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";

// GitLab names every project upload by a 32 hex digit secret, which keeps other hosts' paths out.
const RENDERED_PROJECT_UPLOAD_PATH = /^\/-\/project\/(\d+)\/uploads\/([0-9a-f]{32})\/([^/]+)$/u;
const PROJECT_UPLOAD_PATH = /^\/([^/]+(?:\/[^/]+)+)\/uploads\/([0-9a-f]{32})\/([^/]+)$/u;
const PROJECT_UPLOAD_RELATIVE_PATH = /^\/uploads\/[0-9a-f]{32}\/[^/]+(?:[?#].*)?$/u;

interface GitLabMediaTarget {
  /** Keeps the query: clients load this URL directly when the server cannot serve it. */
  readonly fetchUrl: string;
  readonly fileName: string;
  readonly apiUrl: string;
}

function filePartName(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  const name = decoded.replace(/[\p{Cc}\\/]/gu, "");
  return name.length > 0 ? name : "gitlab-media";
}

function parseGitLabMediaTarget(url: URL): GitLabMediaTarget | null {
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return null;
  }

  const rendered = RENDERED_PROJECT_UPLOAD_PATH.exec(url.pathname);
  if (rendered !== null) {
    const [, projectId, secret, file] = rendered;
    if (
      projectId === undefined ||
      secret === undefined ||
      file === undefined ||
      !/^[1-9]\d*$/u.test(projectId)
    ) {
      return null;
    }
    return {
      fetchUrl: `${url.origin}${url.pathname}${url.search}`,
      fileName: filePartName(file),
      apiUrl: `${url.origin}/api/v4/projects/${projectId}/uploads/${secret}/${file}`,
    };
  }

  const project = PROJECT_UPLOAD_PATH.exec(url.pathname);
  if (project === null) return null;
  const [, scopePath, secret, file] = project;
  if (scopePath === undefined || secret === undefined || file === undefined) return null;
  let scope: string;
  try {
    scope = scopePath
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    return null;
  }
  if (
    scope.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
    scope.split("/").includes("-")
  ) {
    return null;
  }
  return {
    fetchUrl: `${url.origin}${url.pathname}${url.search}`,
    fileName: filePartName(file),
    apiUrl: `${url.origin}/api/v4/projects/${encodeURIComponent(scope)}/uploads/${secret}/${file}`,
  };
}

function repositoryMediaUrl(url: string, repositoryUrl: string): string | null {
  if (!PROJECT_UPLOAD_RELATIVE_PATH.test(url)) return null;
  try {
    return new URL(url.slice(1), `${repositoryUrl.replace(/\/+$/u, "")}/`).href;
  } catch {
    return null;
  }
}

/**
 * GitLab renders project uploads as `/-/project/<id>/uploads/...` and raw Markdown can use the
 * project-relative `/uploads/<secret>/<filename>` spelling. Both need the project token to read
 * uploads in private projects, so clients proxy them through the server.
 */
export function gitLabMediaUrl(url: URL): SourceControlMediaUrl | null {
  const target = parseGitLabMediaTarget(url);
  return target === null
    ? null
    : { fetchUrl: target.fetchUrl, fileName: target.fileName, kind: "unknown" };
}

export function gitLabMediaApiUrl(url: URL): string | null {
  return parseGitLabMediaTarget(url)?.apiUrl ?? null;
}

export function gitLabRepositoryMediaUrl(url: string, repositoryUrl: string): string | null {
  return repositoryMediaUrl(url, repositoryUrl);
}
