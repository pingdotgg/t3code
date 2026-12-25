const ACP_STDERR_TAIL_MAX_CHARS = 16_384;
const ACP_STDERR_EXCERPT_MAX_CHARS = 4_096;

const NO_LABEL = String.raw`(?!\b(?:x-api-key:|Authorization:|Bearer\s))`;
// A value ends at a blank, at the next label, or at a quote with a blank, punctuation or the end behind it.
// This keeps an error or another credential later in the same line apart from it.
const VALUE = String.raw`(?:${NO_LABEL}(?:[^\s"']|["'](?![\s,;)\]}]|$)))`;

const PAIRING_URL_PATTERN = new RegExp(
  String.raw`https?://(?:(?!https?://)${VALUE})*/pair#${VALUE}*`,
  "gi",
);
const SIGN_IN_URL_PATTERN = new RegExp(String.raw`https?://accounts\.google\.com${VALUE}*`, "gi");
const BEARER_TOKEN_PATTERN = new RegExp(
  String.raw`\bBearer\s+${NO_LABEL}[A-Za-z0-9._\-+=/]+`,
  "gi",
);
// A closing quote right behind the label is skipped: the value may stand in the next string.
const BASIC_AUTH_PATTERN = new RegExp(
  String.raw`\bAuthorization:\s*Basic\s+(?:\\*["'])?${VALUE}+`,
  "gi",
);
const API_KEY_HEADER_PATTERN = new RegExp(String.raw`\bx-api-key:\s*(?:\\*["'])?${VALUE}+`, "gi");
// Any other scheme with its value, or a value without a scheme.
const BARE_AUTH_PATTERN = new RegExp(
  String.raw`\bAuthorization:(?![ \t]*(?:Basic|Bearer)(?:\s|$))[ \t]*${VALUE}+[ \t]*${VALUE}*`,
  "gi",
);
const SECRET_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|ghp_[A-Za-z0-9]+|xox[a-zA-Z]-[A-Za-z0-9-]+)\b/g;

export function appendAcpStderrTail(current: string, chunk: string): string {
  const next = `${current}${chunk}`;
  return next.length <= ACP_STDERR_TAIL_MAX_CHARS ? next : next.slice(-ACP_STDERR_TAIL_MAX_CHARS);
}

export function sanitizeAcpStderrExcerpt(
  text: string,
  homeDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const homes = [environment.HOME, environment.USERPROFILE, homeDirectory].filter(
    (value): value is string => typeof value === "string" && value.length > 1,
  );
  // Cut off from its label a secret is not recognized, so all of the text is redacted first and the
  // cut moves along with it. A cut inside a match moves to the start of its replacement.
  let result = text;
  let cut = Math.max(0, text.length - ACP_STDERR_EXCERPT_MAX_CHARS);
  const redact = (pattern: string | RegExp, replacement: string) => {
    let moved = cut;
    result = result.replaceAll(pattern, (match, offset: number) => {
      if (offset + match.length <= cut) moved += replacement.length - match.length;
      else if (offset < cut) moved += offset - cut;
      return replacement;
    });
    cut = moved;
  };
  redact("\0", "");
  for (const home of new Set(homes)) redact(home, "~");
  redact(PAIRING_URL_PATTERN, "[pairing-url]");
  redact(SIGN_IN_URL_PATTERN, "[sign-in-url]");
  redact(BEARER_TOKEN_PATTERN, "Bearer [redacted]");
  redact(BASIC_AUTH_PATTERN, "Authorization: Basic [redacted]");
  redact(API_KEY_HEADER_PATTERN, "x-api-key: [redacted]");
  redact(BARE_AUTH_PATTERN, "Authorization: [redacted]");
  redact(SECRET_TOKEN_PATTERN, "[redacted]");
  return result.slice(cut).trim();
}
