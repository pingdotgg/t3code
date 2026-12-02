import { decodeGitCafePath } from "../shared/definition.ts";

export const GITCAFE_HOSTS = ["git.cafe", "staging.git.cafe"] as const;
export type GitCafeHost = (typeof GITCAFE_HOSTS)[number];

export function gitCafeHost(host: string): GitCafeHost | null {
  const normalized = host.trim().toLowerCase();
  return GITCAFE_HOSTS.find((candidate) => candidate === normalized) ?? null;
}

export function isGitCafeHost(host: string): boolean {
  return gitCafeHost(host) !== null;
}

const REPOSITORY_SEGMENT = /^[A-Za-z0-9_.-]+$/u;
const REMOTE_PATTERNS = [
  /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/iu,
  /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/iu,
  /^(?:[^@/:]+@)?([^/:]+):\/?(.+)$/u,
];

export function isGitCafeRepositoryPath(repository: string): boolean {
  const [owner, name, ...rest] = repository.split("/");
  return (
    rest.length === 0 &&
    owner !== undefined &&
    name !== undefined &&
    [owner, name].every(
      (segment) => REPOSITORY_SEGMENT.test(segment) && segment !== "." && segment !== "..",
    )
  );
}

export function gitCafeRepositoryPath(path: string): string | null {
  const repository = path
    .trim()
    .replace(/\/+$/u, "")
    .replace(/\.git$/u, "");
  return isGitCafeRepositoryPath(repository) ? repository : null;
}

export function parseGitCafeRemote(
  url: string,
): { readonly host: GitCafeHost; readonly repository: string } | null {
  for (const [index, pattern] of REMOTE_PATTERNS.entries()) {
    const match = pattern.exec(url.trim());
    if (!match?.[1] || !match[2]) continue;
    const host = gitCafeHost(match[1]);
    // Only the HTTP(S) pattern is a URL path; SSH and SCP paths reach the server literally.
    const path = index === 0 ? decodeGitCafePath(match[2]) : match[2];
    const repository = path === null ? null : gitCafeRepositoryPath(path);
    return host && repository ? { host, repository } : null;
  }
  return null;
}
