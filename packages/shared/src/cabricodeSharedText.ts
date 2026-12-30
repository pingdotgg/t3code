import { TOKEN_PREFIX } from "./telemetryScrub.ts";

const REDACTED = "[redacted]";

// Prose has no unbroken runs this long, and the patterns take quadratic time on them. Only these
// characters do that, so a paragraph of Japanese, which has no spaces either, is left alone.
// The lookbehind keeps a run that is just too short from being tried again at each character.
const LONG_RUN = /(?<![\w.+-])[\w.+-]{513,}/gu;

// Not telemetry's copies of these two, which take quadratic time on text made to slow them down.
// The scheme is optional, so one longer than its bound still leaves no credentials behind.
const CREDENTIAL_URL = /(?:\b[a-z][a-z0-9+.-]{0,30})?:\/\/[^\s/@]+@\S+/giu;
// Tried once for each part between dots, and only where two more parts follow.
const JWT = /(?<![\w-])(?=[\w-]+\.[\w-]+\.[\w-])([\w-]*?)eyJ[\w-]+\.[\w-]+\.[\w-]+/gu;

// A block that was cut short is redacted to the end of the text.
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu;
const CABRICODE_TOKEN =
  /\b(?:cabshare_|cabri_adm_|cabri_scim_|t3env_|whsec_|cops_|sbxsec_)[A-Za-z0-9_-]{8,}/gu;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/giu;

/**
 * `NAME=value`, or a quoted value after any `=` or `:`. Names match by their end alone. A value
 * that opens with `=`, `>` or `{` is a comparison, an arrow or JSX, not a secret.
 */
const assignment = (names: string, flags: string) => {
  const value = ['"', "'"].flatMap((quote) => [
    // Quoted inside a JSON string, so the escaped quote closes it too.
    String.raw`\\+${quote}[^${quote}\n]*${quote}?`,
    String.raw`${quote}(?:\\.|[^${quote}\\\n])*${quote}?`,
  ]);
  return new RegExp(
    String.raw`((?:${names})(?:=(?![=>{])|["']?\s*[:=]\s*(?=\\*["'])))` +
      String.raw`(?:${value.join("|")}|[^\s"'\x60]+)`,
    flags,
  );
};
const SECRET_ASSIGNMENT = assignment(
  "password|passwd|secret|token|(?:api|access|private|secret)[_-]?key",
  "giu",
);
// Only as environment variables: `primary_key=` and `sort_key=` are code.
const ENV_ASSIGNMENT = assignment("_(?:KEY|PASS|PWD|PAT|DSN|CREDENTIALS?)|DATABASE_URL", "gu");

// Unix homes, also as WSL, Git Bash and Fedora Silverblue spell them. `example.com/home/` is a URL.
const UNIX_HOME =
  /(?<![\w.~-])(?:(?:\/mnt)?\/[a-z]|\/var)?\/(?:home|Users)\/[^\s/\\:"'\x60<>()[\]{},;*?|]+/gu;
// Windows names can hold spaces, which only a following separator tells from the next word.
const WINDOWS_HOME =
  /\b[A-Za-z]:[\\/]+Users[\\/]+(?:[^\\/:"'\x60*?<>|\r\n]{1,64}(?=[\\/])|[^\s\\/:"'\x60*?<>|]+)/gu;

/**
 * Text of a conversation as it may leave the machine: well-formed for Postgres JSON, without
 * anything shaped like a credential, and with home folders as `~`. Best effort: a secret that
 * looks like prose stays, so people still review what they share.
 */
export const sanitizeSharedText = (input: string): string =>
  input
    // First, or a NUL inside a token would hide it from the patterns.
    .replaceAll("\0", "")
    .toWellFormed()
    .replaceAll(LONG_RUN, REDACTED)
    .replaceAll(PRIVATE_KEY, REDACTED)
    .replaceAll(CREDENTIAL_URL, REDACTED)
    .replaceAll(TOKEN_PREFIX, REDACTED)
    .replaceAll(CABRICODE_TOKEN, REDACTED)
    .replaceAll(JWT, `$1${REDACTED}`)
    .replaceAll(BEARER, `$1${REDACTED}`)
    .replaceAll(ENV_ASSIGNMENT, `$1${REDACTED}`)
    .replaceAll(SECRET_ASSIGNMENT, `$1${REDACTED}`)
    .replaceAll(WINDOWS_HOME, "~")
    .replaceAll(UNIX_HOME, "~");
