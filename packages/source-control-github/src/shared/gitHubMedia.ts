import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";

/**
 * Only hosts where a credential is what decides the answer belong here. `objects.githubusercontent.com`
 * and the `private-user-images` links GitHub's own HTML carries are already signed and load on their
 * own, and a token does nothing for them once that signature expires.
 */
const WEB_HOSTS = new Set(["github.com", "www.github.com"]);
const RAW_HOST = "raw.githubusercontent.com";
const LFS_HOST = "media.githubusercontent.com";
export const GITHUB_CREDENTIALED_MEDIA_HOSTS: ReadonlySet<string> = new Set([
  ...WEB_HOSTS,
  RAW_HOST,
  LFS_HOST,
]);

const ATTACHMENT_PATH_PATTERN = /^\/user-attachments\/assets\/[\w-]+$/u;
const LEGACY_ATTACHMENT_PATH_PATTERN = /^\/[^/]+\/[^/]+\/assets\/\d+\/[\w-]+$/u;
const RELEASE_DOWNLOAD_PATH_PATTERN = /^\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/u;
/** `blob` and `raw` both address file bytes; `raw` is the one the token is honoured on. */
const REPOSITORY_FILE_PATTERN = /^\/([^/]+)\/([^/]+)\/(?:raw|blob)\/(.*[^/])$/u;
/** GitHub rejects 40-hex branch and tag names, and serves no SHA-256 repositories. */
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

export {
  COMMIT_SHA_PATTERN as GITHUB_COMMIT_SHA_PATTERN,
  LFS_HOST as GITHUB_LFS_MEDIA_HOST,
  RAW_HOST as GITHUB_RAW_MEDIA_HOST,
};

function fileName(fetchUrl: string): string {
  const segment = new URL(fetchUrl).pathname.split("/").pop() ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  const name = decoded.replace(/[\p{Cc}\\/]/gu, "");
  return name.length > 0 ? name : "github-media";
}

function media(
  fetchUrl: string,
  extra: Pick<SourceControlMediaUrl, "kind" | "immutable"> = {},
): SourceControlMediaUrl {
  return { fetchUrl, fileName: fileName(fetchUrl), ...extra };
}

/** A branch or tag can move; a raw file is fixed only when read at a full commit SHA. */
function rawFile(fetchUrl: string): SourceControlMediaUrl {
  const ref = new URL(fetchUrl).pathname.split("/")[3] ?? "";
  return media(fetchUrl, COMMIT_SHA_PATTERN.test(ref) ? { immutable: true } : {});
}

/** Where GitHub serves a Git LFS object; a raw read of an LFS-tracked file returns its pointer. */
export function gitHubLfsMediaUrl(rawUrl: string): string | null {
  const url = URL.parse(rawUrl);
  return url?.protocol === "https:" && url.hostname.toLowerCase() === RAW_HOST
    ? `https://${LFS_HOST}/media${url.pathname}${url.search}`
    : null;
}

export function gitHubEnterpriseMediaHost(url: URL, knownHost?: string): string | undefined {
  const host = knownHost?.trim().toLowerCase();
  if (!host || GITHUB_CREDENTIALED_MEDIA_HOSTS.has(host) || host.endsWith(".ghe.com")) return;
  return url.host === host || url.host === `raw.${host}` ? host : undefined;
}

export function gitHubMediaUrl(url: URL, knownHost?: string): SourceControlMediaUrl | null {
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  const enterprise = gitHubEnterpriseMediaHost(url, knownHost);
  const rawHost = enterprise ? `raw.${enterprise}` : RAW_HOST;
  if (enterprise ? url.host === rawHost : host === RAW_HOST) {
    return rawFile(`https://${rawHost}${url.pathname}${url.search}`);
  }
  if (host === LFS_HOST) return media(`https://${host}${url.pathname}${url.search}`);
  if (!enterprise && !WEB_HOSTS.has(host)) return null;
  if (
    ATTACHMENT_PATH_PATTERN.test(url.pathname) ||
    LEGACY_ATTACHMENT_PATH_PATTERN.test(url.pathname)
  ) {
    return media(`https://${enterprise ?? "github.com"}${url.pathname}`, {
      kind: "unknown",
      immutable: true,
    });
  }
  if (gitHubReleaseAsset(url) !== null) return media(`https://github.com${url.pathname}`);
  const repositoryFile = REPOSITORY_FILE_PATTERN.exec(url.pathname);
  return repositoryFile
    ? rawFile(`https://${rawHost}/${repositoryFile[1]}/${repositoryFile[2]}/${repositoryFile[3]}`)
    : null;
}

export interface GitHubReleaseAsset {
  readonly owner: string;
  readonly repo: string;
  readonly tag: string;
  readonly name: string;
}

/** A release download on github.com, which a private repository serves only through the API. */
export function gitHubReleaseAsset(url: URL): GitHubReleaseAsset | null {
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "")
    return null;
  if (!WEB_HOSTS.has(url.hostname.toLowerCase())) return null;
  const match = RELEASE_DOWNLOAD_PATH_PATTERN.exec(url.pathname);
  if (match === null) return null;
  try {
    const owner = decodeURIComponent(match[1]!);
    const repo = decodeURIComponent(match[2]!);
    const tag = decodeURIComponent(match[3]!);
    const name = decodeURIComponent(match[4]!);
    if (
      [owner, repo, tag, name].some((part) => part === "." || part === "..") ||
      !/^[\w.-]+$/u.test(owner) ||
      !/^[\w.-]+$/u.test(repo) ||
      // Tags may contain "/" (git allows refs/tags/release/v1); the API lookup re-encodes it.
      /[\p{Cc}\p{Cf}\\]/u.test(tag) ||
      /[\p{Cc}\p{Cf}\\/]/u.test(name)
    )
      return null;
    return { owner, repo, tag, name };
  } catch {
    return null;
  }
}

export function gitHubRawFileUrl(input: {
  readonly repositoryUrl: string;
  readonly sha: string;
  readonly path: string;
}): string | null {
  if (!COMMIT_SHA_PATTERN.test(input.sha)) return null;
  const path = input.path.split("/").map(encodeURIComponent).join("/");
  let url: URL;
  try {
    url = new URL(`${input.repositoryUrl}/raw/${input.sha}/${path}`);
  } catch {
    return null;
  }
  return gitHubMediaUrl(url) === null ? null : url.toString();
}
