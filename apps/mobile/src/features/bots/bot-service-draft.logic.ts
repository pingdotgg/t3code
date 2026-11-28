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

/** Shared services must be remote HTTPS endpoints; the server checks the rest. */
export function botServiceDraft(name: string, url: string): BotServiceDraft {
  const trimmedName = name.trim();
  const trimmedUrl = url.trim();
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
  if (parsed.protocol !== "https:") return { kind: "insecure" };
  return {
    kind: "ready",
    input: { serviceKey, name: trimmedName, serverUrl: trimmedUrl },
  };
}
