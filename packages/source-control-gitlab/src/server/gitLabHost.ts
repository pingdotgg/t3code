import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";

export function gitLabRemoteHost(remoteUrl: string): string | null {
  const remote = parseGitRemoteHost(remoteUrl);
  if (remote === null) return null;
  const authority =
    /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/iu.exec(remote.remoteUrl)?.[1] ??
    remote.remoteUrl.split(":", 1)[0]!;
  const hostname = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d+$/u, "");
  // Keep the glab key's casing, but take the normalized port (if any) from the parsed host.
  return hostname.toLowerCase() === remote.hostname
    ? hostname + remote.host.slice(remote.hostname.length)
    : remote.host;
}

export function gitLabApiHost(value: string, protocol: "http" | "https" = "https"): string | null {
  const raw = value.trim();
  if (!raw || /\s/u.test(raw)) return null;
  const url = URL.parse(/^https?:\/\//iu.test(raw) ? raw : `${protocol}://${raw}`);
  return url && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash
    ? url.host
    : null;
}
