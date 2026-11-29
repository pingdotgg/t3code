/**
 * Spec-compliant web origin & schemeful same-site validation using the modern `Origin` API
 * with a strict `URL` fallback (rejecting opaque `"null"` origins) for runtimes without `Origin`.
 */

interface PlatformOrigin {
  readonly opaque: boolean;
  isSameOrigin(other: PlatformOrigin): boolean;
  isSameSite(other: PlatformOrigin): boolean;
}

interface PlatformOriginConstructor {
  new (): PlatformOrigin;
  from(value: unknown): PlatformOrigin;
}

function getPlatformOriginConstructor(): PlatformOriginConstructor | null {
  const candidate = Reflect.get(globalThis, "Origin");
  if (typeof candidate === "function" && typeof Reflect.get(candidate, "from") === "function") {
    return candidate as PlatformOriginConstructor;
  }
  return null;
}

function extractUrlString(candidate: unknown): string {
  if (typeof candidate === "string") return candidate;
  if (typeof MessageEvent !== "undefined" && candidate instanceof MessageEvent) {
    return candidate.origin;
  }
  if (candidate === globalThis) {
    return globalThis.location?.href ?? "";
  }
  if (candidate instanceof URL) {
    return candidate.href;
  }
  if (typeof candidate === "object" && candidate !== null && "href" in candidate) {
    const href = (candidate as { readonly href?: unknown }).href;
    if (typeof href === "string") return href;
  }
  return "";
}

function extractPlatformOrigin(
  OriginCtor: PlatformOriginConstructor,
  candidate: unknown,
): PlatformOrigin {
  try {
    return OriginCtor.from(candidate);
  } catch (error) {
    if (typeof MessageEvent !== "undefined" && candidate instanceof MessageEvent) {
      return OriginCtor.from(candidate.origin);
    }
    throw error;
  }
}

export function isSameOrigin(candidate: unknown, trustedUrl: string): boolean {
  try {
    const OriginCtor = getPlatformOriginConstructor();
    if (OriginCtor !== null) {
      const left = extractPlatformOrigin(OriginCtor, candidate);
      const right = OriginCtor.from(trustedUrl);
      return !left.opaque && !right.opaque && left.isSameOrigin(right);
    }
    const rawCandidate = extractUrlString(candidate);
    if (!rawCandidate || rawCandidate === "null") return false;
    const candidateUrl = new URL(rawCandidate);
    const trusted = new URL(trustedUrl);
    return (
      candidateUrl.origin !== "null" &&
      trusted.origin !== "null" &&
      candidateUrl.origin === trusted.origin
    );
  } catch {
    return false;
  }
}

export function isAllowedOrigin(
  candidate: unknown,
  allowedOrigins: ReadonlyArray<string>,
): boolean {
  for (const allowed of allowedOrigins) {
    if (isSameOrigin(candidate, allowed)) return true;
  }
  return false;
}

/**
 * Schemeful same-site check. Uses the browser's Public Suffix List via `Origin.isSameSite()` when
 * available, and falls back to explicit suffix matching against a caller-supplied registrable domain.
 */
export function isSameSite(
  candidate: unknown,
  trustedUrl: string,
  knownRegistrableDomain?: string,
): boolean {
  try {
    const OriginCtor = getPlatformOriginConstructor();
    if (OriginCtor !== null) {
      const left = extractPlatformOrigin(OriginCtor, candidate);
      const right = OriginCtor.from(trustedUrl);
      return !left.opaque && !right.opaque && left.isSameSite(right);
    }
    const rawCandidate = extractUrlString(candidate);
    if (!rawCandidate || rawCandidate === "null") return false;
    const candidateUrl = new URL(rawCandidate);
    const trusted = new URL(trustedUrl);
    if (candidateUrl.origin === "null" || trusted.origin === "null") return false;
    if (candidateUrl.protocol !== trusted.protocol) return false;
    const domain = (knownRegistrableDomain ?? trusted.hostname).toLowerCase().replace(/^\.+/u, "");
    const host = candidateUrl.hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}
