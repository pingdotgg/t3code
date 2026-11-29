import { BOT_HANDLE_PATTERN } from "@t3tools/contracts";

const HANDLE_CHAR = /^[a-z0-9-_]$/i;
const PRECEDING_IDENTIFIER_CHAR = /^[a-z0-9_.+-]$/i;

/**
 * Strips fenced code blocks (``` / ~~~) and inline code spans (`...`) while
 * preserving line structure, so `@handle` tokens inside code snippets are never
 * mistaken for live bot mentions.
 */
function stripCodeRegions(text: string): string {
  const out: Array<string> = [];
  let index = 0;
  let atLineStart = true;

  while (index < text.length) {
    const ch = text[index]!;

    // Fenced code block at start of line (up to 3 leading spaces)
    if (atLineStart) {
      let probe = index;
      let leadingSpaces = 0;
      while (probe < text.length && text[probe] === " " && leadingSpaces < 3) {
        probe += 1;
        leadingSpaces += 1;
      }
      const fenceChar = text[probe];
      if (fenceChar === "`" || fenceChar === "~") {
        let fenceLen = 0;
        while (probe + fenceLen < text.length && text[probe + fenceLen] === fenceChar) {
          fenceLen += 1;
        }
        if (fenceLen >= 3) {
          // Advance past opening fence line
          let cursor = probe + fenceLen;
          while (cursor < text.length && text[cursor] !== "\n") cursor += 1;
          if (cursor < text.length) cursor += 1;

          // Consume until matching closing fence or EOF
          while (cursor < text.length) {
            let lineProbe = cursor;
            let spaces = 0;
            while (lineProbe < text.length && text[lineProbe] === " " && spaces < 3) {
              lineProbe += 1;
              spaces += 1;
            }
            let closeLen = 0;
            while (lineProbe + closeLen < text.length && text[lineProbe + closeLen] === fenceChar) {
              closeLen += 1;
            }
            let lineEnd = lineProbe + closeLen;
            let trailingOnlyWs = true;
            while (lineEnd < text.length && text[lineEnd] !== "\n") {
              if (text[lineEnd] !== " " && text[lineEnd] !== "\t" && text[lineEnd] !== "\r") {
                trailingOnlyWs = false;
              }
              lineEnd += 1;
            }
            const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
            if (closeLen >= fenceLen && trailingOnlyWs) {
              cursor = nextLineStart;
              break;
            }
            cursor = nextLineStart;
          }
          out.push("\n");
          index = cursor;
          atLineStart = true;
          continue;
        }
      }
    }

    // Inline code span (`...`)
    if (ch === "`") {
      let tickLen = 0;
      while (index + tickLen < text.length && text[index + tickLen] === "`") {
        tickLen += 1;
      }
      const closing = text.indexOf("`".repeat(tickLen), index + tickLen);
      if (closing !== -1) {
        out.push(" ");
        index = closing + tickLen;
        atLineStart = false;
        continue;
      }
    }

    out.push(ch);
    atLineStart = ch === "\n";
    index += 1;
  }

  return out.join("");
}

/**
 * Extracts unique lowercase `@handle` bot mentions in first-use order.
 * Ignores email addresses (`user@domain.com`), fenced/inline code blocks,
 * doubled `@@handle`, and handles exceeding 32 characters.
 */
export function extractBotMentions(text: string): ReadonlyArray<string> {
  if (text.length === 0 || !text.includes("@")) return [];
  const cleaned = stripCodeRegions(text);
  const seen = new Set<string>();
  const mentions: Array<string> = [];

  for (let index = 0; index < cleaned.length; index += 1) {
    if (cleaned[index] !== "@") continue;

    // Reject preceding identifier/email/mention character (e.g. `foo@bar`, `@@bot`, `a.b@c`)
    if (index > 0) {
      const prev = cleaned[index - 1]!;
      if (prev === "@" || PRECEDING_IDENTIFIER_CHAR.test(prev)) {
        continue;
      }
    }

    const start = index + 1;
    let end = start;
    while (end < cleaned.length && HANDLE_CHAR.test(cleaned[end]!)) {
      end += 1;
    }

    // Reject if immediately followed by `.` + identifier (domain-like `@example.com`)
    if (
      end < cleaned.length &&
      cleaned[end] === "." &&
      end + 1 < cleaned.length &&
      /[a-z0-9]/i.test(cleaned[end + 1]!)
    ) {
      continue;
    }

    const candidate = cleaned.slice(start, end).toLowerCase();
    if (candidate.length === 0 || candidate.length > 32) continue;
    if (!BOT_HANDLE_PATTERN.test(candidate)) continue;

    if (!seen.has(candidate)) {
      seen.add(candidate);
      mentions.push(candidate);
    }
  }

  return mentions;
}

/** Normalizes any display name or raw handle into a valid lowercase bot handle, or empty string if impossible. */
export function normalizeBotHandle(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 32)
    .replace(/[-_]+$/, "");
  return BOT_HANDLE_PATTERN.test(normalized) ? normalized : "";
}
