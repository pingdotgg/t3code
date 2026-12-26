const ACP_STDERR_TAIL_MAX_CHARS = 16_384;
const ACP_STDERR_EXCERPT_MAX_CHARS = 4_096;

// A value stops at the next label, so that credential keeps its label and is matched by its own pattern.
const NO_LABEL = String.raw`(?!\b(?:x-api-key:|Authorization:|Bearer\s))`;
const VALUE = String.raw`(?:${NO_LABEL}\S)+`;

const PAIRING_URL_PATTERN = new RegExp(String.raw`https?://\S*/pair#(?:${VALUE})?`, "gi");
const SIGN_IN_URL_PATTERN = new RegExp(
  String.raw`https?://accounts\.google\.com(?:${VALUE})?`,
  "gi",
);
const BEARER_TOKEN_PATTERN = new RegExp(
  String.raw`\bBearer\s+(?:${NO_LABEL}[A-Za-z0-9._\-+=/])+`,
  "gi",
);
const BASIC_OR_BEARER_AUTH_PATTERN = new RegExp(
  String.raw`\bAuthorization:\s*(Basic|Bearer)\s+${VALUE}`,
  "gi",
);
// An optional scheme, a value, and any `, name=value` parameters behind it (Digest, AWS4-HMAC-SHA256).
const OTHER_AUTH_PATTERN = new RegExp(
  String.raw`\bAuthorization:(?![ \t]*(?:Basic|Bearer)(?:\s|$))[ \t]*(?:[^\s=,]+[ \t]+)?` +
    String.raw`(?:[\w-]+="[^"\r\n]*"(?:${VALUE})?|${VALUE})(?:(?<=,)[ \t]*[\w-]+=(?:"[^"\r\n]*"(?:${VALUE})?|${VALUE}))*`,
  "gi",
);
const API_KEY_HEADER_PATTERN = new RegExp(String.raw`\bx-api-key:\s*${VALUE}`, "gi");
const SECRET_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|ghp_[A-Za-z0-9]+|xox[a-zA-Z]-[A-Za-z0-9-]+)\b/g;

const CUT_OFF_START_PATTERN = new RegExp(
  String.raw`^\s*(?:\S[^\n]{0,${ACP_STDERR_TAIL_MAX_CHARS - ACP_STDERR_EXCERPT_MAX_CHARS - 2}}\n|\S+)`,
);

export function appendAcpStderrTail(current: string, chunk: string): string {
  const next = `${current}${chunk}`;
  return next.length <= ACP_STDERR_TAIL_MAX_CHARS ? next : next.slice(-ACP_STDERR_TAIL_MAX_CHARS);
}

export function sanitizeAcpStderrExcerpt(
  text: string,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  let result = text.replaceAll("\0", "");
  const homes = [environment.HOME, environment.USERPROFILE, homeDirectory].filter(
    (value): value is string => typeof value === "string" && value.length > 1,
  );
  for (const home of new Set(homes)) {
    result = result.split(home).join("~");
  }
  // Shortened last: a credential cut off from its label would not be recognized.
  result = result
    .replace(PAIRING_URL_PATTERN, "[pairing-url]")
    .replace(SIGN_IN_URL_PATTERN, "[sign-in-url]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(BASIC_OR_BEARER_AUTH_PATTERN, "Authorization: $1 [redacted]")
    .replace(OTHER_AUTH_PATTERN, "Authorization: [redacted]")
    .replace(API_KEY_HEADER_PATTERN, "x-api-key: [redacted]")
    .replace(SECRET_TOKEN_PATTERN, "[redacted]");
  // A full tail can start inside a credential or its label, so its first line goes, or only the first
  // word when that line is long enough to reach into the excerpt.
  if (text.length >= ACP_STDERR_TAIL_MAX_CHARS) {
    result = result.replace(CUT_OFF_START_PATTERN, "");
  }
  return result.slice(-ACP_STDERR_EXCERPT_MAX_CHARS).trim();
}
