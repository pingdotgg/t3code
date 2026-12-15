import { isAbsolutePath, isExplicitRelativePath, isWindowsDrivePath } from "./path.ts";

export type CloneProtocol = "ssh" | "https";

const SCP_LIKE_URL = /^(?:[^@/\s]+@)?(\[[^\]@/\s]+\]|[^:/\s[\]]+):(?!\/\/)(.+)$/;
// Userinfo may contain `@`; the last one before the first slash separates the host.
// Schemes are case-insensitive (RFC 3986), as `isSafeAutoCloneUrl` reads them.
const SSH_URL = /^ssh:\/\/(?:[^/\s]*@)?(\[[^\]@/\s]+\]|[^@:/\s]+)(:\d+)?\/(.+)$/i;
const HTTPS_URL = /^https?:\/\/(?:[^/\s]*@)?(\[[^\]@/\s]+\]|[^@:/\s]+)(:\d+)?\/(.+)$/i;

function parseCloneUrl(url: string): {
  protocol: CloneProtocol;
  host: string;
  path: string;
  port: string | null;
  customPort: boolean;
  scp: boolean;
} | null {
  const trimmed = url.trim();
  if (isWindowsDrivePath(trimmed)) return null;
  const ssh = SSH_URL.exec(trimmed);
  if (ssh) {
    const port = ssh[2]?.slice(1) ?? null;
    return {
      protocol: "ssh",
      host: ssh[1]!,
      path: ssh[3]!,
      port,
      customPort: !!ssh[2],
      scp: false,
    };
  }
  const https = HTTPS_URL.exec(trimmed);
  if (https)
    return {
      protocol: "https",
      host: https[1]!,
      path: https[3]!,
      port: https[2]?.slice(1) ?? null,
      customPort: !!https[2],
      scp: false,
    };
  const scp = SCP_LIKE_URL.exec(trimmed);
  if (scp)
    return {
      protocol: "ssh",
      host: scp[1]!,
      path: scp[2]!,
      port: null,
      customPort: false,
      scp: true,
    };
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
 * The port a remote's address names, or null for its protocol's default and for SCP-style
 * addresses, which have none. Repository keys leave ports out, so matching compares this too.
 */
export function remoteUrlPort(url: string): string | null {
  const parsed = parseCloneUrl(url);
  if (parsed?.port == null) return null;
  const port = String(Number(parsed.port));
  const fallback = parsed.protocol === "ssh" ? "22" : /^http:/i.test(url.trim()) ? "80" : "443";
  return port === fallback ? null : port;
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
  // SCP treats a raw URL query or fragment as part of the host or repository path.
  if (parsed.protocol === "https" && /[?#]/.test(url)) return null;
  // Azure's transports use different hosts and put the repository marker in
  // different positions; changing only the scheme produces an invalid clone URL.
  if (parsed.protocol === "ssh" && parsed.host.toLowerCase() === "ssh.dev.azure.com") {
    const azure = /^v3\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)$/.exec(parsed.path);
    return azure ? `https://dev.azure.com/${azure[1]}/${azure[2]}/_git/${azure[3]}` : null;
  }
  if (parsed.protocol === "https" && parsed.host.toLowerCase() === "dev.azure.com") {
    const azure = /^([^/?#]+)\/([^/?#]+)\/_git\/([^/?#]+)$/.exec(parsed.path);
    return azure ? `git@ssh.dev.azure.com:v3/${azure[1]}/${azure[2]}/${azure[3]}` : null;
  }
  // Bitbucket Cloud serves SSH only from `ssh.bitbucket.org` and HTTPS only from `bitbucket.org`.
  const host = /^(?:(?:alt)?ssh\.)?bitbucket\.org$/i.test(parsed.host)
    ? protocol === "ssh"
      ? "ssh.bitbucket.org"
      : "bitbucket.org"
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
  const last = segments.at(-1)!;
  if (last.endsWith(".git")) segments[segments.length - 1] = last.slice(0, -".git".length);
  if (
    segments.length < 2 ||
    segments.some((s) => s === "" || UNSAFE_SEGMENT.test(s) || WINDOWS_DEVICE_NAME.test(s))
  )
    return null;
  return segments.join("/");
}

// A DNS name or a bracketed IP literal; neither may start with `-`, which ssh reads as an option.
const SAFE_HOST =
  /^(?:\[[\da-f:.]+\]|[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*)$/i;
const SAFE_USER = /^[a-z\d_][\w.~-]*$/i;
const SAFE_PORT = /^[1-9]\d{0,4}$/;
// Raw SSH and SCP path segments: git sends them as typed, so escapes and queries stay out.
const SAFE_RAW_SEGMENT = /^[^\s\p{Cc}%?#\\]+$/u;
const HELPER_PREFIX = /^[a-z][a-z\d+.-]*::/i;

interface SafeCloneUrl {
  readonly protocol: CloneProtocol;
  readonly host: string;
  readonly port: string | null;
}

function safeAuthority(authority: string): { host: string; port: string | null } | null {
  const match = /^(\[[^\]]+\]|[^:]+)(?::([^:]*))?$/.exec(authority);
  if (!match || !SAFE_HOST.test(match[1]!)) return null;
  const port = match[2];
  if (port !== undefined && !(SAFE_PORT.test(port) && Number(port) <= 65_535)) return null;
  return { host: match[1]!.toLowerCase(), port: port ?? null };
}

function safeSegments(segments: ReadonlyArray<string>, isSafe: (segment: string) => boolean) {
  // A trailing slash is harmless; any other empty segment is not a plain repository path.
  const trimmed = segments.at(-1) === "" ? segments.slice(0, -1) : segments;
  return (
    trimmed.length > 0 &&
    !trimmed[0]!.startsWith("-") &&
    trimmed.every(
      (segment) => segment !== "" && segment !== "." && segment !== ".." && isSafe(segment),
    )
  );
}

function parseSafeCloneUrl(url: string): SafeCloneUrl | null {
  const https = /^https:\/\/([^/?#@\\]+)\/([^?#]*)$/i.exec(url);
  if (https) {
    const authority = safeAuthority(https[1]!);
    if (!authority) return null;
    const decodesSafely = (segment: string) => {
      try {
        const decoded = decodeURIComponent(segment);
        return decoded !== "." && decoded !== ".." && !/[\p{Cc}/\\]/u.test(decoded);
      } catch {
        return false;
      }
    };
    return safeSegments(https[2]!.split("/"), decodesSafely)
      ? { protocol: "https", ...authority }
      : null;
  }
  const ssh = /^ssh:\/\/(?:([^@/]+)@)?([^/?#@\\]+)\/([^?#]*)$/i.exec(url);
  if (ssh) {
    const authority = safeAuthority(ssh[2]!);
    if (!authority || (ssh[1] !== undefined && !SAFE_USER.test(ssh[1]))) return null;
    return safeSegments(ssh[3]!.split("/"), (segment) => SAFE_RAW_SEGMENT.test(segment))
      ? { protocol: "ssh", ...authority }
      : null;
  }
  // Git reads `user@host:path` as SCP only while no slash comes before the colon.
  const scp = /^([^@/:]+)@(\[[^\]/]+\]|[^:/[\]]+):(?!\/\/)([^]*)$/.exec(url);
  if (scp) {
    if (!SAFE_USER.test(scp[1]!) || !SAFE_HOST.test(scp[2]!)) return null;
    const path = scp[3]!;
    const segments = path.startsWith("/") ? path.slice(1).split("/") : path.split("/");
    return !path.startsWith("-") &&
      safeSegments(segments, (segment) => SAFE_RAW_SEGMENT.test(segment))
      ? { protocol: "ssh", host: scp[2]!.toLowerCase(), port: null }
      : null;
  }
  return null;
}

/**
 * Whether a server may clone `url` without a person choosing it there: only `https://`,
 * `ssh://` and `user@host:path` addresses of plain repository paths, with no credentials,
 * queries, fragments, transport helpers (`ext::`), or parts git or ssh could read as options.
 */
export function isSafeAutoCloneUrl(url: string): boolean {
  if (url.length === 0 || url.length > 2048 || /[\s\p{Cc}]/u.test(url)) return false;
  if (HELPER_PREFIX.test(url) || withoutRemoteUrlCredentials(url) !== url) return false;
  return parseSafeCloneUrl(url) !== null;
}

/**
 * The host and explicit port a safe clone URL reaches, so two addresses of one path on
 * different ports are never taken for the same repository. Null for an unsafe URL.
 */
export function cloneUrlEndpoint(url: string): SafeCloneUrl | null {
  return isSafeAutoCloneUrl(url) ? parseSafeCloneUrl(url) : null;
}

/**
 * The `/`-separated folder a clone of `url` gets below its base directory: the repository's
 * own name, or `<host>/<owner>/<repo>` with the ghq layout. Never empty; null when the URL
 * names no portable folder.
 */
export function cloneUrlDestinationPath(url: string, ghqCloneLayout: boolean): string | null {
  const repositoryPath = cloneUrlRepositoryPath(url);
  if (repositoryPath === null) return null;
  return ghqCloneLayout ? repositoryPath : repositoryPath.split("/").at(-1)!;
}

/** `/`, `\`, `C:\` or a bare `\\server\share`: a clone base that would scatter folders over a whole disk. */
function isFilesystemRoot(path: string): boolean {
  return (
    /^[\\/]+$/.test(path) ||
    /^[a-z]:[\\/]*$/i.test(path) ||
    /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]*$/.test(path)
  );
}

/**
 * Where clones go for the `addProjectBaseDirectory` setting, before `~` is expanded: blank is
 * home and a bare relative folder is under home, as Add Project reads it. Null for a folder
 * relative to an unknown directory or a filesystem root.
 */
export function cloneBaseDirectory(setting: string | null | undefined): string | null {
  const trimmed = setting?.trim() ?? "";
  if (trimmed.length === 0) return "~";
  if (/\p{Cc}/u.test(trimmed) || isExplicitRelativePath(trimmed)) return null;
  const anchored =
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    isAbsolutePath(trimmed)
      ? trimmed
      : `~/${trimmed}`;
  return isFilesystemRoot(anchored) ? null : anchored;
}

/**
 * A project's folder below its repository root as `/`-separated segments, either separator
 * accepted: "" for the root itself, null for anything that could leave the root (`..`,
 * absolute or drive paths) or is not portable (Windows device names, control characters).
 */
export function normalizeRepositorySubdirectory(value: string): string | null {
  if (/\p{Cc}/u.test(value) || /^[\\/]/.test(value) || /^[a-z]:/i.test(value)) return null;
  const segments = value.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.some((segment) => UNSAFE_SEGMENT.test(segment) || WINDOWS_DEVICE_NAME.test(segment)))
    return null;
  return segments.join("/");
}

/**
 * The `/`-separated folder `workspaceRoot` is below `repositoryRoot`, either separator accepted
 * on either side: "" at the root, null outside it.
 */
export function repositorySubdirectory(
  repositoryRoot: string,
  workspaceRoot: string,
): string | null {
  const root = repositoryRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const target = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  if (target === root) return "";
  if (!target.startsWith(`${root}/`)) return null;
  return normalizeRepositorySubdirectory(target.slice(root.length + 1));
}

/**
 * Whether a project at `workspaceRoot` is the `subdirectory` folder of the repository at
 * `repositoryRoot`, as listed by another machine. Git reports that root with symlinks
 * resolved while the project keeps the path it was added by, so when one is not below the
 * other, the project's path must end in the root's folder name and then `subdirectory`.
 */
export function isRepositoryFolder(
  repositoryRoot: string,
  workspaceRoot: string,
  subdirectory: string,
): boolean {
  const direct = repositorySubdirectory(repositoryRoot, workspaceRoot);
  if (direct !== null) return direct === subdirectory;
  const segments = (path: string) => path.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const rootName = segments(repositoryRoot).at(-1);
  if (rootName === undefined) return false;
  const expected = [rootName, ...segments(subdirectory)];
  const actual = segments(workspaceRoot).slice(-expected.length);
  return actual.length === expected.length && actual.every((part, i) => part === expected[i]);
}
