import {
  knownValuePatterns,
  REDACTED,
  redactAll,
  redactRandomRuns,
  SECRET_PATTERNS,
} from "./secretText.ts";

const FEEDBACK_TEXT_MAX_CHARS = 300;

const EMAIL = /[A-Za-z0-9.!#$%&'*+=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu;
// A URL's query and fragment can name a project, a user or a token, so only the address stays.
const URL_QUERY_OR_HASH = /(\bhttps?:\/\/[^\s?#]+)[?#][^\s"\x60<>]*/giu;
// The same for an address that a known value already replaced.
const REDACTED_URL_QUERY_OR_HASH = /(\[redacted\])[?#][^\s"\x60<>]+/gu;
// Where an absolute path starts: `/a/`, `~/` or `~\`, `file://`, a drive, UNC, or a redacted known
// prefix.
const pathStart = (outside: string) =>
  String.raw`(?:/[^${outside}/]*/|~[\\/]|file://|[A-Za-z]:[\\/]|\\\\|\[redacted\][\\/])`;
// A path inside quotes, spaces included, up to the quote that opened it.
const QUOTED_PATH = new RegExp(
  ['"', "'", "\\x60"]
    .map((quote) => String.raw`${quote}${pathStart(`${quote}\n`)}[^${quote}\n]*${quote}`)
    .join("|"),
  "gu",
);
// Where an unquoted path starts: `/a/b`, `~/` or `~\`, `file://`, a drive, `\\host\`, or a
// redacted known prefix followed by a separator. URLs, `3/10`, `and/or` and one-segment `/compact`
// do not start one. The first segment cannot hold a space, or `/mcp /compact` would read as a path.
const PATH_START = [
  String.raw`\[redacted\](?=://|[\\/])(?:://)?`,
  String.raw`(?<![\w.:/~-])/[^\s/\\"'\x60<>(){},;:|]+/(?=\S)`,
  String.raw`(?<![\w~-])~[\\/]`,
  String.raw`\bfile://`,
  String.raw`\b[A-Za-z]:[\\/]`,
  String.raw`(?<![\w\\])\\\\[^\s\\/]+\\`,
].join("|");
// Where a path ends is unknowable (names hold spaces and `. `), so the rest of its line goes too.
const PATH = new RegExp(String.raw`(?:${PATH_START})[^\n]*`, "gu");

/**
 * Removes anything shaped like a secret, email address, or URL with credentials,
 * values the server knows are private to this caller, then file paths, and caps
 * the result at `maxChars` characters. `cut` says whether any text was dropped
 * to fit, by the scan window or the cap.
 */
export function scrubFeedbackText(
  text: string,
  sensitive: ReadonlyArray<string>,
  maxChars = FEEDBACK_TEXT_MAX_CHARS,
): { readonly text: string; readonly cut: boolean } {
  // Bounds the scrubbing cost; the margin keeps a secret that crosses the cap whole.
  const window = maxChars * 4;
  let scrubbed = "";
  let next: string | undefined;
  let count = 0;
  for (const char of text) {
    if (count++ === window) {
      next = char;
      break;
    }
    scrubbed += char;
  }
  // Every pattern below stays within one line, so only a match in the line the window cut can
  // reach past it. No pattern saw that line's rest, so none of the line is kept.
  if (next !== undefined && next !== "\n") {
    scrubbed = `${scrubbed.slice(0, scrubbed.lastIndexOf("\n") + 1)}${REDACTED}`;
  }
  // Secrets and known values on the original text, before either can break the other's match.
  // Random runs last: one that already holds a redaction goes whole, whatever is left of it.
  scrubbed = redactRandomRuns(
    redactAll(scrubbed, [...SECRET_PATTERNS, EMAIL, ...knownValuePatterns(sensitive)])
      .replaceAll(URL_QUERY_OR_HASH, `$1?${REDACTED}`)
      .replaceAll(REDACTED_URL_QUERY_OR_HASH, "$1")
      .replaceAll(QUOTED_PATH, (quoted) => `${quoted[0]}${REDACTED}${quoted[0]}`)
      .replaceAll(PATH, REDACTED),
  );
  const chars = Array.from(scrubbed);
  return {
    text: chars.slice(0, maxChars).join(""),
    cut: next !== undefined || chars.length > maxChars,
  };
}

export const scrubFeedback = (
  text: string,
  sensitive: ReadonlyArray<string>,
  maxChars = FEEDBACK_TEXT_MAX_CHARS,
): string => scrubFeedbackText(text, sensitive, maxChars).text;

const LOCAL_MODEL_PATH = /^(?:file:\/\/|~[\\/]|\.\.?[\\/]|\/|[A-Za-z]:[\\/]|\\\\)/u;
const MODEL_FILE = /[\\/][^\\/]+\.(?:gguf|ggml|safetensors|onnx|pt|pth|ckpt|bin)$/iu;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//iu;
// The shape ingest keeps for a raw model: one identifier, so no sentence fits.
const MODEL_ID = /^[A-Za-z0-9_$][A-Za-z0-9_.:/+@-]{0,127}$/u;

/**
 * A custom model name for Full telemetry, or undefined when it cannot be sent. Routed IDs such as
 * `openrouter/qwen/qwen3-coder` pass. A local path keeps only its file name. URLs and names
 * with spaces, unusual characters or a secret-shaped part are dropped whole.
 */
export function scrubModelId(model: string): string | undefined {
  let id = model.trim();
  if (URL_SCHEME.test(id) && !id.startsWith("file://")) return undefined;
  if (LOCAL_MODEL_PATH.test(id) || MODEL_FILE.test(id)) {
    id = id.replaceAll("\\", "/").replace(/\/+$/u, "");
    id = id.slice(id.lastIndexOf("/") + 1);
  }
  if (!MODEL_ID.test(id) || id.includes("..") || id.includes("://")) return undefined;
  return redactAll(id, [TOKEN_PREFIX, JWT, EMAIL]) === id ? id : undefined;
}

/** Error names and tags can be set by libraries and can contain arbitrary text. */
export function scrubErrorTag(name: unknown): string {
  if (typeof name !== "string" || !/^[A-Za-z_$][\w$.]{0,63}$/u.test(name)) return "Error";
  return redactAll(name, [TOKEN_PREFIX, JWT]) === name ? name : "Error";
}

// A stack location: V8 writes `at fn (location)` or `at location`, and Safari and Firefox write
// `fn@location`.
const STACK_LOCATION = /^(?:at (?:.*\()?|[^\s@]*@)(\S+?):(\d{1,7})(?::\d+)?\)?$/u;
// The shapes ingest keeps: a workspace source file or a bundle chunk.
const APP_FILE =
  /(?:^|\/)((?:apps|packages)\/[a-z0-9-]{1,40}\/src\/[A-Za-z0-9_./-]{1,160}|(?:dist|assets)\/[A-Za-z0-9._-]{1,120})$/u;

/**
 * The T3 Code frames of an error's stack as `file:line`, never its message. A message can hold
 * lines shaped like frames, such as a stack a tool printed, so it is cut out by its own text
 * first. Only the frame lines at the end of what is left are read.
 */
export function extractAppStackFrames(error: unknown, maxFrames = 8): Array<string> {
  if (!(error instanceof Error) || typeof error.stack !== "string") return [];
  let stack = error.stack;
  const message = typeof error.message === "string" ? error.message : "";
  const messageAt = message === "" ? -1 : stack.indexOf(message);
  if (messageAt !== -1) {
    stack = stack.slice(messageAt + message.length);
  } else if (message !== "" && !STACK_LOCATION.test(stack.split("\n", 1)[0]!.trim())) {
    // A V8 header whose message we cannot find: its lines cannot be told from frames.
    return [];
  }
  const lines = stack.split("\n").map((line) => line.trim().replaceAll("\\", "/"));
  while (lines.at(-1) === "") lines.pop();
  const first = lines.findLastIndex((line) => !STACK_LOCATION.test(line)) + 1;
  const frames: Array<string> = [];
  for (const line of lines.slice(first)) {
    if (frames.length >= maxFrames) break;
    const [, location = "", row] = STACK_LOCATION.exec(line) ?? [];
    // Dependency frames are not ours. A global install keeps our own bundle under node_modules.
    if (location.includes("/node_modules/") && !location.includes("/node_modules/t3/dist/")) {
      continue;
    }
    const file = APP_FILE.exec(location.replace(/[?#].*$/u, ""))?.[1];
    if (file === undefined || file.includes("..")) continue;
    const frame = `${file}:${row}`;
    if (frames.at(-1) !== frame) frames.push(frame);
  }
  return frames;
}
