import type { RepositoryIdentity } from "@t3tools/contracts/environment";

import { isWindowsDrivePath } from "./path.ts";

export type CloneProtocol = "ssh" | "https";

const SCP_LIKE_URL = /^(?:[^@/\s]+@)?(\[[^\]@/\s]+\]|[^:/\s[\]]+):(?!\/\/)(.+)$/;
// Userinfo may contain `@`; the last one before the first slash separates the host.
const SSH_URL = /^ssh:\/\/(?:[^/\s]*@)?(\[[^\]@/\s]+\]|[^@:/\s]+)(:\d+)?\/(.+)$/;
const HTTPS_URL = /^https?:\/\/(?:[^/\s]*@)?(\[[^\]@/\s]+\]|[^@:/\s]+)(:\d+)?\/(.+)$/;

// GitHub.com and GitLab.com serve SSH on port 443 from these hosts, so HTTPS fails there.
const SSH_ONLY_HOSTS = new Map([
  ["ssh.github.com", "github.com"],
  ["altssh.gitlab.com", "gitlab.com"],
]);

function parseCloneUrl(url: string): {
  protocol: CloneProtocol;
  host: string;
  path: string;
  customPort: boolean;
  scp: boolean;
} | null {
  const trimmed = url.trim();
  if (isWindowsDrivePath(trimmed)) return null;
  const ssh = SSH_URL.exec(trimmed);
  if (ssh)
    return { protocol: "ssh", host: ssh[1]!, path: ssh[3]!, customPort: !!ssh[2], scp: false };
  const https = HTTPS_URL.exec(trimmed);
  if (https)
    return {
      protocol: "https",
      host: https[1]!,
      path: https[3]!,
      customPort: !!https[2],
      scp: false,
    };
  const scp = SCP_LIKE_URL.exec(trimmed);
  if (scp) return { protocol: "ssh", host: scp[1]!, path: scp[2]!, customPort: false, scp: true };
  return null;
}

/**
 * Drops what a remote can carry as a login: an HTTP(S) URL's userinfo, any other URL's
 * password, and the query of URLs git does not reach over SSH. SSH URLs keep their user and
 * query, which git sends as part of the address and repository path; other URLs drop the user
 * too. Git's `<helper>::<address>` form is cleaned inside its address.
 */
export function withoutRemoteUrlCredentials(url: string): string {
  const trimmed = url.trimStart();
  const helper = /^([a-z][a-z0-9+.-]*::)([\s\S]*)$/i.exec(trimmed);
  if (helper) return helper[1]! + withoutRemoteUrlCredentials(helper[2]!);
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)([\s\S]*)$/i.exec(trimmed);
  if (!parts) return trimmed;
  const [, scheme = "", authority = "", path = ""] = parts;
  // Userinfo may contain `@`, `#` and `?`; the last `@` before the first slash separates the host.
  const at = authority.lastIndexOf("@");
  const login = at === -1 ? undefined : authority.slice(0, at);
  const address = authority.slice(at + 1) + path;
  // Git reaches these schemes over SSH (`get_protocol` in connect.c compares them exactly).
  const ssh = scheme === "ssh://" || scheme === "git+ssh://" || scheme === "ssh+git://";
  if (!ssh) return `${scheme}${address.replace(/\?[^#]*/, "")}`;
  const user = login?.split(":", 1)[0] ?? "";
  return `${scheme}${user ? `${user}@` : ""}${address}`;
}

/**
 * Where another machine clones a project's repository from: its `origin` fork when it has one.
 * `resolvedRemoteUrl` is set when `remoteUrl` goes through an SSH host alias; the target picks.
 */
export function repositoryCloneUrls(identity: RepositoryIdentity | null | undefined): {
  readonly remoteUrl: string;
  readonly resolvedRemoteUrl?: string;
} {
  const remote = identity?.origin?.remoteUrl ? identity.origin : identity?.locator;
  // An environment on an older version reports the remote URL as configured, login included.
  const remoteUrl = withoutRemoteUrlCredentials(remote?.remoteUrl ?? "");
  const resolvedRemoteUrl = withoutRemoteUrlCredentials(remote?.cloneUrl ?? remoteUrl);
  return resolvedRemoteUrl === remoteUrl ? { remoteUrl } : { remoteUrl, resolvedRemoteUrl };
}

/** A converted URL may need the configured one: an alias's custom SSH port has no HTTPS form. */
export function repositoryCloneUrlForProtocol(
  urls: ReturnType<typeof repositoryCloneUrls>,
  protocol: CloneProtocol,
): string | null {
  return (
    cloneUrlForProtocol(urls.resolvedRemoteUrl ?? urls.remoteUrl, protocol) ??
    cloneUrlForProtocol(urls.remoteUrl, protocol)
  );
}

export function isScpLikeCloneUrl(url: string): boolean {
  const trimmed = url.trim();
  return !isWindowsDrivePath(trimmed) && SCP_LIKE_URL.test(trimmed);
}

export function cloneUrlProtocol(url: string): CloneProtocol | null {
  return parseCloneUrl(url)?.protocol ?? null;
}

/**
 * Rewrites a clone URL to the other protocol, because the target machine may
 * only have SSH keys or only an HTTPS credential helper. Returns null when the
 * URL cannot be rewritten safely, such as a custom port.
 */
export function cloneUrlForProtocol(url: string, protocol: CloneProtocol): string | null {
  const parsed = parseCloneUrl(url);
  if (!parsed) return null;
  if (parsed.protocol === protocol) return url.trim();
  if (parsed.customPort || (parsed.scp && parsed.path.startsWith("/"))) return null;
  // SCP paths start in the login's home, so HTTPS would resolve `..` to another repository.
  if (parsed.scp && /(^|\/)\.\.?(\/|$)/.test(parsed.path)) return null;
  // `~/repo` and `~user/repo.git` are in a home folder on the SSH host. SourceHut and Launchpad
  // use `~owner/repo` on both transports, without `.git`. Only ssh:// paths decode `%7E`.
  const home = parsed.scp ? parsed.path : parsed.path.replace(/^%7e/i, "~");
  if (parsed.protocol === "ssh" && /^~(\/|.*\.git\/*$)/.test(home)) return null;
  // SCP treats a raw URL query or fragment as part of the host or repository path.
  if (parsed.protocol === "https" && /[?#]/.test(url)) return null;
  // Azure's transports use different hosts and put the repository marker in
  // different positions; changing only the scheme produces an invalid clone URL.
  if (parsed.protocol === "ssh" && parsed.host.toLowerCase() === "ssh.dev.azure.com") {
    const azure = /^v3\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/*$/.exec(parsed.path);
    return azure ? `https://dev.azure.com/${azure[1]}/${azure[2]}/_git/${azure[3]}` : null;
  }
  if (parsed.protocol === "https" && parsed.host.toLowerCase() === "dev.azure.com") {
    const azure = /^([^/?#]+)\/(?:([^/?#]+)\/)?_git\/([^/?#]+)\/*$/.exec(parsed.path);
    return azure
      ? `git@ssh.dev.azure.com:v3/${azure[1]}/${azure[2] ?? azure[3]}/${azure[3]}`
      : null;
  }
  // Legacy organizations: `{org}@vs-ssh.visualstudio.com:v3/{org}/{project}/{repo}` over SSH,
  // `https://{org}.visualstudio.com/[DefaultCollection/][{project}/]_git/{repo}` over HTTPS.
  if (parsed.protocol === "ssh" && parsed.host.toLowerCase() === "vs-ssh.visualstudio.com") {
    const azure = /^v3\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/*$/.exec(parsed.path);
    return azure ? `https://${azure[1]}.visualstudio.com/${azure[2]}/_git/${azure[3]}` : null;
  }
  const legacyAzure = /^([^.]+)\.visualstudio\.com$/i.exec(parsed.host);
  if (parsed.protocol === "https" && legacyAzure) {
    const azure = /^(?:([^/?#]+)\/)?_git\/([^/?#]+)\/*$/i.exec(
      parsed.path.replace(/^DefaultCollection\//i, ""),
    );
    const org = legacyAzure[1];
    return azure
      ? `${org}@vs-ssh.visualstudio.com:v3/${org}/${azure[1] ?? azure[2]}/${azure[2]}`
      : null;
  }
  // Bitbucket Cloud serves SSH only from `ssh.bitbucket.org` and HTTPS only from `bitbucket.org`.
  const host = /^(?:(?:alt)?ssh\.)?bitbucket\.org$/i.test(parsed.host)
    ? protocol === "ssh"
      ? "ssh.bitbucket.org"
      : "bitbucket.org"
    : protocol === "https"
      ? (SSH_ONLY_HOSTS.get(parsed.host.toLowerCase()) ?? parsed.host)
      : parsed.host;
  // SCP paths are literal; URI paths use percent escapes.
  try {
    if (protocol === "ssh") return `git@${host}:${decodeURIComponent(parsed.path)}`;
    const path = parsed.scp
      ? parsed.path.split("/").map(encodeURIComponent).join("/")
      : // Git sends an ssh:// path's space, `#`, `?` and lone `%` as typed.
        parsed.path.replace(/%(?![\da-f]{2})|[#? ]/gi, encodeURIComponent);
    return `https://${host}/${path}`;
  } catch {
    return null;
  }
}

/**
 * Git sends SCP paths verbatim. For folder suggestions, a `?key=` after a slash, after the
 * first `.git` leaf, or as the first repository-page key (`ref`, `branch`, or `view`) starts
 * a pasted query, whose value may itself end in `.git`.
 */
export function withoutScpQuery(path: string): string {
  const withoutSeparatedQuery = path.replace(/(?<=\/)\?[^/?=]+=.*$/, "");
  if (withoutSeparatedQuery !== path) return withoutSeparatedQuery;

  const query =
    /^(.*?\.git\/*)\?[^/?=]+=/i.exec(path) ?? /^(.*?[^/?])\?(?:ref|branch|view)=/.exec(path);
  return query ? query[1]! : path.replace(/\?[^/]*\/*$/, "");
}

const UNSAFE_SEGMENT = /^\.{1,2}$|[\\:*?"<>|\p{Cc}]|[ .]$/u;
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?: *\.| *$)/i;

/**
 * The `<host>/<owner>/<repo>` folders ghq clones a URL into, or null for local paths and
 * anything with a folder that could leave the root.
 */
export function cloneUrlRepositoryPath(url: string): string | null {
  const parsed = parseCloneUrl(url);
  if (!parsed) return null;
  let repositoryPath = parsed.scp
    ? withoutScpQuery(parsed.path)
    : parsed.protocol === "ssh"
      ? // Git sends `#` in an ssh:// path and keeps a `%` that starts no escape as typed.
        parsed.path.split("?", 1)[0]!.replace(/%(?![\da-f]{2})/gi, "%25")
      : parsed.path.split(/[?#]/, 1)[0]!;
  try {
    if (!parsed.scp) repositoryPath = decodeURIComponent(repositoryPath);
  } catch {
    return null;
  }
  const segments = [parsed.host, ...repositoryPath.split("/").filter(Boolean)];
  // `~/.git` is the home folder itself, so it keeps the `.git` that is rejected below.
  if (segments.length > 1 && segments.at(-1) === ".git" && segments.at(-2) !== "~") segments.pop();
  const last = segments.at(-1)!;
  if (last.endsWith(".git")) segments[segments.length - 1] = last.slice(0, -".git".length);
  if (
    segments.length < 2 ||
    segments.some((s) => s === "" || UNSAFE_SEGMENT.test(s) || WINDOWS_DEVICE_NAME.test(s))
  )
    return null;
  return segments.join("/");
}
