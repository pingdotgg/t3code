function isPrivateOrLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return true;
  }
  if (
    (host.endsWith(".local") && host.length > ".local".length) ||
    (host.endsWith(".internal") && host.length > ".internal".length)
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (!ipv4Match) {
    return false;
  }
  const octets = ipv4Match.slice(1).map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }
  const [a, b] = octets;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b !== undefined && b >= 16 && b <= 31);
}

export function normalizeSecureRelayUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    const allowedProtocol =
      url.protocol === "https:" ||
      (url.protocol === "http:" && isPrivateOrLoopbackHostname(url.hostname));
    if (
      !allowedProtocol ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      !/^\/+$/u.test(url.pathname)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function isSecureRelayUrl(value: string): boolean {
  return normalizeSecureRelayUrl(value) !== null;
}
