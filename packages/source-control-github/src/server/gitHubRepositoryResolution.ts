import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { definition } from "../shared/definition.ts";
import { isGitHubHost } from "./GitHubCredentials.ts";

export interface GitHubRepositoryLocator {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

export function parseFetchRemotes(
  remotes: string,
): ReadonlyArray<{ readonly name: string; readonly url: string }> {
  // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
  return remotes
    .split("\n")
    .map((line) => /^(\S+)\s+(\S+)\s+\(fetch\)(?:\s+\[[^\]]+\])?$/u.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ name: match[1]!, url: match[2]! }));
}

function repositoryOfRemote(url: string): GitHubRepositoryLocator | null {
  const [normalizedHost, owner, name, ...rest] = normalizeGitRemoteUrl(url).split("/");
  const host =
    normalizedHost && isSshRemoteUrl(url)
      ? (apiHostForSshAlias(normalizedHost) ?? normalizedHost)
      : normalizedHost;
  return host && owner && name && rest.length === 0 ? { host, owner, name } : null;
}

/** Git config of a remote: how its repository's fork network relates to the one gh picks. */
export const FORK_NETWORK_KEY = "t3-fork-network";

const repositoryId = ({ host, owner, name }: GitHubRepositoryLocator) =>
  `${host}/${owner}/${name}`.toLowerCase();

/** Names both repositories, so a remote pointed elsewhere is asked about again. */
export const forkNetworkRecord = (
  separate: boolean,
  head: GitHubRepositoryLocator,
  pick: GitHubRepositoryLocator,
) => `${separate ? "separate" : "shared"} ${repositoryId(head)} ${repositoryId(pick)}`;

/**
 * The repository of `headRemote` when it is another one than `pick`, which gh chose by remote
 * name alone. A head in a `separate` fork network can never open a pull request in `pick`;
 * undefined until GitHub has been asked. Null when `gh repo set-default` chose, which stands.
 */
export function headRepositoryApartFrom(input: {
  readonly remotes: ReadonlyArray<{ readonly name: string; readonly url: string }>;
  readonly resolved: string;
  readonly headRemote: string;
  readonly pick: GitHubRepositoryLocator;
}): { readonly locator: GitHubRepositoryLocator; readonly separate: boolean | undefined } | null {
  const url = input.remotes.find(({ name }) => name === input.headRemote)?.url;
  const head = url === undefined ? null : repositoryOfRemote(url);
  if (
    head === null ||
    head.host !== input.pick.host ||
    repositoryId(head) === repositoryId(input.pick)
  ) {
    return null;
  }
  // Only a head apart from gh's pick reads the config rows.
  const rows = input.resolved.split("\n").map((line) => line.trim());
  if (rows.some((row) => /^remote\..+\.gh-resolved\s/u.test(row))) return null;
  const key = `remote.${input.headRemote}.${FORK_NETWORK_KEY} `;
  const separate = [true, false].find((verdict) =>
    rows.includes(key + forkNetworkRecord(verdict, head, input.pick)),
  );
  return { locator: head, separate };
}

/** gh priority: marked default, upstream/github/origin, sole remote. Null if ambiguous. */
export function selectGitHubBaseRepository(input: {
  readonly remotes: string;
  readonly resolved: string;
  readonly host: string;
}): { readonly owner: string; readonly name: string } | null {
  const host = input.host.toLowerCase();
  const repositories = new Map<string, { readonly owner: string; readonly name: string }>();
  for (const remote of parseFetchRemotes(input.remotes)) {
    const repository = repositoryOfRemote(remote.url);
    if (repository === null || repository.host !== host) return null;
    repositories.set(remote.name, { owner: repository.owner, name: repository.name });
  }
  const marks = input.resolved
    .split("\n")
    .map((line) => /^remote\.(.+)\.gh-resolved\s+(\S+)$/u.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null && repositories.has(match[1]!));
  if (marks.length > 1) return null;
  const [mark] = marks;
  if (mark) {
    if (mark[2] === "base") return repositories.get(mark[1]!) ?? null;
    const [owner, name, ...rest] = mark[2]!.toLowerCase().split("/");
    return owner && name && rest.length === 0 ? { owner, name } : null;
  }
  // gh ranks these names case-insensitively; a top-ranked tie has no defined winner.
  const score = (remoteName: string) =>
    ["origin", "github", "upstream"].indexOf(remoteName.toLowerCase()) + 1;
  const ranked = [...repositories.entries()].toSorted(
    ([left], [right]) => score(right) - score(left),
  );
  const [top, next] = ranked;
  return top !== undefined && (next === undefined || score(top[0]) > score(next[0]))
    ? top[1]
    : null;
}

/** Check GH_REPO first; host is available even without a repository. */
export function resolveGitHubRepository(input: {
  readonly remotes: string;
  readonly resolved: string;
  readonly hostHint: string | undefined;
  readonly defaultHost: string;
}): {
  readonly host: string;
  readonly locator: GitHubRepositoryLocator | null;
  readonly remotes: ReadonlyArray<{ readonly name: string; readonly url: string }>;
} {
  const fetchRemotes = parseFetchRemotes(input.remotes).map((remote) => ({
    ...remote,
    host: gitHubApiHostForRemote(remote.url),
  }));
  const host =
    (input.hostHint === undefined ? undefined : apiHostForHint(input.hostHint, fetchRemotes)) ??
    fetchRemotes.find((remote) => remote.name === "origin" && remote.host !== null)?.host ??
    fetchRemotes.find((remote) => remote.host !== null)?.host ??
    input.defaultHost;
  const selected = selectGitHubBaseRepository({
    remotes: input.remotes,
    resolved: input.resolved,
    host,
  });
  if (selected !== null) return { host, locator: { host, ...selected }, remotes: fetchRemotes };
  // Match gh's host-filtered priority: upstream, github, origin, then the first remote.
  const rank = (name: string) => ["upstream", "github", "origin"].indexOf(name.toLowerCase());
  const candidates = fetchRemotes
    .filter(
      (remote) =>
        remote.host === host ||
        (remote.host === null && normalizeGitRemoteUrl(remote.url).split("/")[0] === host),
    )
    .toSorted((left, right) => {
      const l = rank(left.name);
      const r = rank(right.name);
      return (l === -1 ? 99 : l) - (r === -1 ? 99 : r);
    });
  for (const remote of candidates) {
    const [owner, name, ...rest] = normalizeGitRemoteUrl(remote.url).split("/").slice(1);
    if (owner && name && rest.length === 0) {
      return { host, locator: { host, owner, name }, remotes: fetchRemotes };
    }
  }
  return { host, locator: null, remotes: fetchRemotes };
}

export function parseGitHubRepositorySelector(
  selector: string,
  defaultHost: string,
): GitHubRepositoryLocator | null {
  // Like gh, a clone URL's `.git` comes off the path, before any trailing slash, query or fragment.
  const withoutGitSuffix = (path: string) => path.replace(/\.git\/*$/i, "");
  const trimmed = selector.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const [owner, name, ...rest] = withoutGitSuffix(url.pathname).split("/").filter(Boolean);
      return owner && name && rest.length === 0
        ? { host: url.host.toLowerCase(), owner, name }
        : null;
    } catch {
      return null;
    }
  }
  const scp = /^[^-@/\\:\s][^/\\:\s]*@([^@:/\s]+):(.+)$/.exec(trimmed);
  if (scp !== null) {
    const sshHost = scp[1]!.toLowerCase();
    // Hostname characters plus `_`, which SSH aliases such as `github.com-work_user` use.
    if (!/^[a-z0-9._-]+$/.test(sshHost)) return null;
    // A GitHub Enterprise host can't be recognised by name; trust it when it is the configured one.
    const host =
      gitHubApiHostForRemote(trimmed) ?? (sshHost === defaultHost.toLowerCase() ? sshHost : null);
    const [owner, name, ...rest] = withoutGitSuffix(scp[2]!).split("/").filter(Boolean);
    return host !== null && owner && name && rest.length === 0 ? { host, owner, name } : null;
  }
  const parts = withoutGitSuffix(trimmed).split("/").filter(Boolean);
  if (parts.length === 2) return { host: defaultHost, owner: parts[0]!, name: parts[1]! };
  const host = parts[0]?.toLowerCase();
  if (parts.length === 3 && host !== undefined && isGitHubHost(host))
    return { host, owner: parts[1]!, name: parts[2]! };
  return null;
}

export function parsePullRequestReference(
  reference: string,
):
  | { readonly kind: "number"; readonly number: number }
  | { readonly kind: "url"; readonly locator: GitHubRepositoryLocator; readonly number: number }
  | { readonly kind: "branch"; readonly headSelector: string } {
  const trimmed = reference.trim();
  const numbered = /^#?([1-9]\d*)$/.exec(trimmed);
  if (numbered) return { kind: "number", number: Number(numbered[1]) };
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(url.pathname);
      if (match) {
        return {
          kind: "url",
          locator: { host: url.host.toLowerCase(), owner: match[1]!, name: match[2]! },
          number: Number(match[3]),
        };
      }
    } catch {}
  }
  return { kind: "branch", headSelector: trimmed };
}

// An additional dot is a real DNS host, never a github.com SSH alias.
const GITHUB_DOT_COM_SSH_ALIAS = /^github\.com-[a-z0-9_-]+$/u;

function apiHostForSshAlias(host: string): string | null | undefined {
  if (!host.includes(".")) return host.includes("github") ? "github.com" : null;
  return GITHUB_DOT_COM_SSH_ALIAS.test(host) ? "github.com" : undefined;
}

/** Recognized GitHub SSH aliases use github.com for API requests. */
export function gitHubApiHostForRemote(remoteUrl: string): string | null {
  const remote = parseGitRemoteHost(remoteUrl);
  if (remote === null) return null;
  const parsed = URL.parse(`https://${remote.host}`);
  if (parsed === null) return null;
  const host = parsed.host.toLowerCase();
  if (isSshRemoteUrl(remoteUrl)) {
    const aliased = apiHostForSshAlias(host);
    if (aliased !== undefined) return aliased;
  }
  return definition.recognizeRemote(remote) === null ? null : host;
}

function apiHostForHint(host: string, remotes: ReadonlyArray<{ readonly url: string }>): string {
  const normalized = host.toLowerCase();
  if (GITHUB_DOT_COM_SSH_ALIAS.test(normalized)) {
    const matching = remotes.filter(
      (remote) => normalizeGitRemoteUrl(remote.url).split("/")[0] === normalized,
    );
    // A hint carries no transport; an HTTPS remote or missing evidence must not select
    // the github.com endpoint and credentials for a dotted host.
    if (matching.length === 0 || matching.some((remote) => !isSshRemoteUrl(remote.url)))
      return normalized;
  }
  return apiHostForSshAlias(normalized) ?? normalized;
}
