// Trimmed to half only when full, so most chunks are appended without a copy.
const ACP_STDERR_TAIL_MAX_CHARS = 16_384;
const ACP_STDERR_TAIL_KEPT_CHARS = 8_192;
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

const LABEL_AT_END_PATTERN = /(?:x-api-key:|Authorization:|\bBasic|\bBearer)$/i;

export interface AcpStderrTail {
  readonly text: string;
  /** The text before it was discarded in the middle of a line, or right behind a credential label. */
  readonly startsCutOff: boolean;
}

export const EMPTY_ACP_STDERR_TAIL: AcpStderrTail = { text: "", startsCutOff: false };

export function appendAcpStderrTail(current: AcpStderrTail, chunk: string): AcpStderrTail {
  const next = `${current.text}${chunk}`;
  if (next.length <= ACP_STDERR_TAIL_MAX_CHARS) {
    return { text: next, startsCutOff: current.startsCutOff };
  }
  const discarded = next.slice(0, -ACP_STDERR_TAIL_KEPT_CHARS);
  const discardedWords = discarded.trimEnd();
  const text = next.slice(-ACP_STDERR_TAIL_KEPT_CHARS);
  const betweenLines = discarded.includes("\n", discardedWords.length) || /^[^\S\n]*\n/.test(text);
  return {
    text,
    startsCutOff:
      discardedWords === ""
        ? current.startsCutOff
        : !betweenLines || LABEL_AT_END_PATTERN.test(discardedWords.slice(-32)),
  };
}

export function sanitizeAcpStderrExcerpt(
  { text, startsCutOff }: AcpStderrTail,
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
  if (startsCutOff) {
    // The first line can be the rest of a credential or of its label. Only its start goes, up
    // to a blank or quote, when the line is long enough to reach into the excerpt.
    const lineEnd = result.indexOf("\n", result.search(/\S/));
    result =
      lineEnd !== -1 && lineEnd < text.length - ACP_STDERR_EXCERPT_MAX_CHARS
        ? result.slice(lineEnd)
        : result.replace(/^\s*[^\s"']*/, "");
  }
  return result.slice(-ACP_STDERR_EXCERPT_MAX_CHARS).trim();
}
