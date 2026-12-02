import { parseY3ConnectPath } from "@t3tools/contracts/y3Connect";
import { getPairingTokenFromUrl, stripPairingTokenFromUrl } from "@t3tools/shared/remote";

export const isY3ConnectGatewayApp = import.meta.env.MODE === "y3-connect-gateway";

export function resolveY3ConnectEntry(origin: string, pathname: string) {
  const path = parseY3ConnectPath(pathname);
  if (path.kind === "root") return { kind: "unscoped" } as const;
  if (path.kind !== "scoped" || !origin.startsWith("https://")) {
    return { kind: "invalid" } as const;
  }

  const baseUrl = `${origin}${path.basePath}`;
  switch (path.relativePath) {
    case "/":
      return { kind: "home", baseUrl } as const;
    case "/pair":
      return { kind: "pair", baseUrl } as const;
    case "/connect-agent":
      return { kind: "connect-agent", baseUrl } as const;
    default:
      return { kind: "invalid" } as const;
  }
}

export function scopedPairingCode(url: URL): string {
  return getPairingTokenFromUrl(url) ?? url.searchParams.get("code")?.trim() ?? "";
}

export function stripScopedPairingCode(url: URL): URL {
  const next = stripPairingTokenFromUrl(url);
  next.searchParams.delete("code");
  return next;
}
