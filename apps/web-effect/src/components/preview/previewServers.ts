import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { isLoopbackHost } from "@t3tools/shared/preview";

// apps/web's useDiscoveredLocalServers: live servers on a port a project script's `previewUrl`
// names come first, then the rest by port.

const canonicalKey = (host: string, port: number) => {
  const normalized = host.toLowerCase();
  return `${isLoopbackHost(normalized) ? "loopback" : normalized}:${port}`;
};

function parseLocalUrl(raw: string): { readonly host: string; readonly port: number } | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname)) return null;
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "http:"
        ? 80
        : 443;
    if (!Number.isFinite(port) || port <= 0) return null;
    return { host: parsed.hostname, port };
  } catch {
    return null;
  }
}

export function sortPreviewServers(
  servers: ReadonlyArray<DiscoveredLocalServer>,
  configuredUrls: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredLocalServer> {
  const configured = new Set<string>();
  for (const url of configuredUrls) {
    const parsed = parseLocalUrl(url);
    if (parsed !== null) configured.add(canonicalKey(parsed.host, parsed.port));
  }
  const rank = (server: DiscoveredLocalServer) =>
    configured.has(canonicalKey(server.host, server.port)) ? 0 : 1;
  return servers.toSorted((a, b) => rank(a) - rank(b) || a.port - b.port);
}
