/** A host allowed to call gils-voice, as the secret HOST_TOKEN_HASHES lists it. */
export interface HostToken {
  readonly hash: string;
  readonly host: string;
  readonly role: string;
}

const HASH = /^[0-9a-f]{64}$/;

/**
 * Reads HOST_TOKEN_HASHES: JSON `[{ hash, host, role }]`, hash = SHA-256 hex of a host's
 * gils-hosts bearer token, set by `tools/hosts/token.mjs sync-voice` in the home repo. Entries
 * that do not fit are dropped and a missing or broken secret admits nobody (fails closed).
 */
export function parseHostTokens(raw: string | undefined): ReadonlyMap<string, HostToken> {
  const tokens = new Map<string, HostToken>();
  let list: unknown;
  try {
    list = JSON.parse(raw ?? "");
  } catch {
    return tokens;
  }
  if (!Array.isArray(list)) return tokens;
  for (const entry of list as Array<Record<string, unknown>>) {
    if (!entry || typeof entry !== "object") continue;
    const { hash, host, role } = entry;
    if (typeof hash !== "string" || !HASH.test(hash)) continue;
    if (typeof host !== "string" || !host || typeof role !== "string") continue;
    tokens.set(hash, { hash, host, role });
  }
  return tokens;
}

/** The bearer token of an Authorization header, or "" when there is none. */
export const bearerToken = (header: string | null | undefined): string =>
  header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
