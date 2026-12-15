const REDACTED = "[REDACTED]";

const SAFE_MIS_PATTERN = /^[a-zA-Z0-9._-]{2,64}$/;

const MTSSO_TOKEN_PATTERN = /AT_[A-Za-z0-9_+/=-]+\*\*[^*\s]+\*\*[^*\s]+(?:\*\*[^\s"'`,;}\]]+)?/g;
const REFRESH_TOKEN_PATTERN = /\bRT_[A-Za-z0-9_+/=-]{16,}/g;
const GATEWAY_TOKEN_PATTERN = /\bAT_FOR_GW_BASE64_[A-Za-z0-9_+/=-]+/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g;
const BEARER_PATTERN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SSOID_COOKIE_PATTERN = /\b(_?ssoid)\s*=\s*([^;\s&"',}\]]+)/gi;
const HTTP_HEADER_PATTERN =
  /\b(authorization-(?:refresh|attestation)|authorization|x-sso-id|set-cookie|cookie)\b(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\r\n]+)/gi;
const SENSITIVE_KV_KEY_PATTERN = [
  "access[_-]?token",
  "refresh[_-]?token",
  "id[_-]?token",
  "token[_-]?exchange[_-]?attestation",
  "agent[_-]?sso[_-]?client[_-]?secret",
  "authorization[_-]?(?:refresh|attestation)",
  "sso[_-]?token",
  "_?sso[_-]?id",
  "mep[_-]?access[_-]?token",
  "mep[_-]?sso[_-]?token",
  "token",
  "cookies?",
  "client[_-]?secret",
  "secret",
  "password",
  "authorization",
  "x[_-]?sso[_-]?id",
  "subject[_-]?token",
  "session[_-]?id",
].join("|");
const SENSITIVE_KV_PATTERN = new RegExp(
  `(["']?)(?<![A-Za-z0-9_])(${SENSITIVE_KV_KEY_PATTERN})(?![A-Za-z0-9_])\\1(\\s*[:=]\\s*)((?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*'|\\[REDACTED(?:_TOKEN|_JWT)?\\]|[^\\s,;}\\]&]+))`,
  "gi",
);

const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "tokenexchangeattestation",
  "ssoid",
  "mepaccesstoken",
  "mepssotoken",
  "ssotoken",
  "token",
  "cookie",
  "cookies",
  "setcookie",
  "secret",
  "clientsecret",
  "agentssoclientsecret",
  "password",
  "authorization",
  "authorizationrefresh",
  "authorizationattestation",
  "xssoid",
  "subjecttoken",
  "sessionid",
]);

function isAlreadyRedacted(value: string): boolean {
  const unquoted = value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1) : value;
  return /^\[REDACTED(?:_TOKEN|_JWT)?\]$/.test(unquoted);
}

export function redactSensitiveText(text: string, maxChars = 1000): string {
  let sanitized = text
    .replace(MTSSO_TOKEN_PATTERN, "[REDACTED_TOKEN]")
    .replace(REFRESH_TOKEN_PATTERN, "[REDACTED_TOKEN]")
    .replace(GATEWAY_TOKEN_PATTERN, "[REDACTED_TOKEN]")
    .replace(JWT_PATTERN, "[REDACTED_JWT]")
    .replace(BEARER_PATTERN, "$1 [REDACTED]")
    .replace(SSOID_COOKIE_PATTERN, (match, key: string, value: string) =>
      value.startsWith("[REDACTED") ? match : `${key}=${REDACTED}`,
    )
    .replace(
      HTTP_HEADER_PATTERN,
      (_match, key: string, separator: string) => `${key}${separator}${REDACTED}`,
    )
    .replace(
      SENSITIVE_KV_PATTERN,
      (match, quote: string, key: string, separator: string, value: string): string =>
        isAlreadyRedacted(value) ? match : `${quote}${key}${quote}${separator}${REDACTED}`,
    );
  if (sanitized.length <= maxChars) return sanitized;
  let end = Math.max(0, maxChars);
  if (end > 0 && /[\uD800-\uDBFF]/.test(sanitized[end - 1] ?? "")) end -= 1;
  sanitized = sanitized.slice(0, end);
  return `${sanitized}...[truncated]`;
}

const normalizeKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

export function sanitizeStructuredValue<T>(value: T): unknown {
  const seen = new WeakSet<object>();
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return redactSensitiveText(input);
    if (
      input === null ||
      typeof input === "number" ||
      typeof input === "boolean" ||
      input === undefined
    ) {
      return input;
    }
    if (typeof input !== "object") return redactSensitiveText(String(input));
    if (seen.has(input)) return REDACTED;
    seen.add(input);
    try {
      if (Array.isArray(input)) return input.map(walk);
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(input)) {
        if (entry === undefined) continue;
        output[key] = SENSITIVE_KEYS.has(normalizeKey(key)) ? REDACTED : walk(entry);
      }
      return output;
    } finally {
      seen.delete(input);
    }
  };
  return walk(value);
}

function decodeBase64Text(encoded: string): string | null {
  try {
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return null;
  }
}

export function safeMis(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_MIS_PATTERN.test(trimmed) ? trimmed : null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  const encoded = parts[1];
  if (encoded === undefined || encoded.length < 6) return null;
  const decoded = decodeBase64Text(encoded);
  if (decoded === null) return null;
  try {
    const parsed: unknown = JSON.parse(decoded);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractMisFromToken(token: string): string | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("AT_") && trimmed.includes("**")) {
    const parts = trimmed.split("**");
    const encoded = parts[3];
    if (encoded !== undefined) {
      const decoded = decodeBase64Text(encoded);
      const mis = decoded?.split(",")[1];
      const validated = safeMis(mis);
      if (validated !== null) return validated;
    }
  }
  const payload = decodeJwtPayload(trimmed);
  if (payload === null) return null;
  for (const key of ["mis", "login", "sub"] as const) {
    const candidate = safeMis(payload[key]);
    if (candidate !== null) return candidate;
  }
  return null;
}

export function decodeJwtExpirySeconds(token: string): {
  readonly exp: number | null;
  readonly sub: string | null;
} {
  const payload = decodeJwtPayload(token);
  if (payload === null) return { exp: null, sub: null };
  const rawExp = payload.exp;
  const exp = typeof rawExp === "number" && Number.isFinite(rawExp) && rawExp > 0 ? rawExp : null;
  return { exp, sub: safeMis(payload.sub) };
}
