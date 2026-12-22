export const REDACTED = "[redacted]";

const TOKEN_PREFIX =
  /\b(?:sk-|sk_live_|pk_live_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|xapp-|npm_|hf_|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}/gu;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu;
const CREDENTIAL_URL = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/@]+@\S+/giu;

/** Shapes that are always a secret. Each stays within one line. */
export const SECRET_PATTERNS: ReadonlyArray<RegExp> = [CREDENTIAL_URL, TOKEN_PREFIX, JWT];

const PRIVATE_KEY =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/giu;
// A placeholder such as `<key>` or `$KEY` is not a value.
const ENV_ASSIGNMENT =
  /\b(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*|(?:[A-Z0-9_]*_)?PASS)=["']?(?![<$[{])[^\s"']{8,}/gu;

const SECRET_NAME =
  "(?:password|passwd|[_-]pass|passphrase|secret|token|credentials?|(?:api|access|private|secret)[_-]?key)";
const NOT_PLACEHOLDER = String.raw`(?!["']?[<$[{(])`;
// Prose and code follow a name with a plain word, a call or a member: `token: string`.
const UNQUOTED_VALUE = String.raw`(?=[A-Za-z]*[^A-Za-z\s"'\x60,;.()\\])[^\s"'\x60,;\\]{8,}`;
/** Config files, JSON (escaped too) and options: `password: x`, `"client_secret":"x"`, `--token x`. */
const NAMED_VALUE = new RegExp(
  [
    String.raw`${SECRET_NAME}\\*["']?[ \t]*[:=][ \t]*${NOT_PLACEHOLDER}(?:\\*(["'])(?!\[redacted)(?:(?!\1)[^\n\\]){8,}|${UNQUOTED_VALUE})`,
    String.raw`${SECRET_NAME}=${NOT_PLACEHOLDER}[^\s"'\x60,;()\\]{8,}`,
    String.raw`--[\w-]{0,40}${SECRET_NAME}[ \t]+["']?${NOT_PLACEHOLDER}(?!-)${UNQUOTED_VALUE}`,
  ].join("|"),
  "giu",
);
const AUTHORIZATION =
  /\bAuthorization\\*["']?[ \t]*[:=][ \t]*\\*["']?(?:Basic|Bearer|Token)[ \t]+(?![<$[{])[^\s"'\\]{8,}/giu;
const CURL_USER =
  /(?<=\bcurl\b[^\n]{0,300}[ \t](?:-u[ \t]*|--user[ \t=]))["']?(?![<$[{])[^\s:"']+:(?![<$[{"'])[^\s"']+/gu;

const LEARNING_SECRET_PATTERNS = [
  ...SECRET_PATTERNS,
  PRIVATE_KEY,
  BEARER,
  ENV_ASSIGNMENT,
  NAMED_VALUE,
  AUTHORIZATION,
  CURL_USER,
];

const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Values under three characters would redact ordinary words. A value that holds line breaks is
 * matched line by line, every line however short, so no known value can match across lines.
 */
export const knownValuePatterns = (values: ReadonlyArray<string>): ReadonlyArray<RegExp> =>
  [
    ...new Set(
      values
        .map((value) => value.trim())
        .filter((value) => value.length >= 3)
        .flatMap((value) => value.split("\n").map((line) => line.trim()))
        .filter((line) => line.length > 0),
    ),
  ].map((value) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`, "gu"));

/** Replaces the union of what the patterns match, so overlaps redact whole. */
export const redactAll = (text: string, patterns: ReadonlyArray<RegExp>) => {
  const spans = patterns
    .flatMap((pattern) =>
      Array.from(text.matchAll(pattern), (match) => [match.index, match.index + match[0].length]),
    )
    .sort(([a = 0], [b = 0]) => a - b);
  let result = "";
  let at = 0;
  for (const [start = 0, end = 0] of spans) {
    if (start < at) {
      at = Math.max(at, end);
      continue;
    }
    result += `${text.slice(at, start)}${REDACTED}`;
    at = end;
  }
  return result + text.slice(at);
};

const LONG_RUN = /(?:[A-Za-z0-9_+=-]|\[redacted\])+/gu;

const entropy = (value: string) => {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    bits -= probability * Math.log2(probability);
  }
  return bits;
};

// Long identifiers such as tool names have few digits; keys, hashes and ids have many.
const looksRandom = (value: string) =>
  (value.match(/\d/gu)?.length ?? 0) >= 2 && /[A-Za-z]/u.test(value) && entropy(value) >= 3.5;

/** Redacts long runs that look random or already hold a redaction. */
export const redactRandomRuns = (text: string) =>
  text.replaceAll(LONG_RUN, (run) =>
    run.length >= 32 && (run.includes(REDACTED) || looksRandom(run)) ? REDACTED : run,
  );

/** Masks secrets, and `known` values the server holds, but keeps paths, emails and length. */
export const maskSecrets = (text: string, known: ReadonlyArray<string>): string =>
  redactRandomRuns(redactAll(text, [...LEARNING_SECRET_PATTERNS, ...knownValuePatterns(known)]));

/** Stricter than masking: a long random run may be a commit hash, so it alone is no secret. */
export const containsSecret = (text: string): boolean =>
  LEARNING_SECRET_PATTERNS.some((pattern) => text.search(pattern) !== -1);
