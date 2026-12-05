import type { BotMcpConnectionAddInput } from "@t3tools/contracts";

export type BotServiceDraft =
  | { readonly kind: "incomplete" }
  | { readonly kind: "insecure" }
  | { readonly kind: "ready"; readonly input: BotMcpConnectionAddInput };

/** A stable key from the name the person typed: "GitHub Issues" becomes "github-issues". */
export function botServiceKey(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function isLoopbackOrTailnetHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (normalized === "localhost" || normalized === "[::1]" || normalized === "::1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  const tailnetV4 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(normalized);
  if (tailnetV4 !== null) {
    const second = Number(tailnetV4[1]);
    return second >= 64 && second <= 127;
  }
  if (normalized.replace(/^\[|\]$/g, "").startsWith("fd7a:115c:a1e0:")) return true;
  if (normalized.endsWith(".ts.net")) return true;
  return normalized.length > 0 && !normalized.includes(".") && !normalized.includes(":");
}

/** Shared services use HTTPS on the public internet, or HTTP/HTTPS on loopback and Tailscale Tailnet. */
export function botServiceDraft(name: string, url: string, bearerToken?: string): BotServiceDraft {
  const trimmedName = name.trim();
  const trimmedUrl = url.trim();
  const trimmedToken = bearerToken?.trim() ?? "";
  const serviceKey = botServiceKey(trimmedName);
  if (trimmedName.length === 0 || trimmedUrl.length === 0 || serviceKey.length === 0) {
    return { kind: "incomplete" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return { kind: "incomplete" };
  }
  const allowed =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackOrTailnetHost(parsed.hostname));
  if (!allowed) return { kind: "insecure" };
  return {
    kind: "ready",
    input: {
      serviceKey,
      name: trimmedName,
      serverUrl: trimmedUrl,
      ...(trimmedToken.length > 0 ? { bearerToken: trimmedToken } : {}),
    },
  };
}
