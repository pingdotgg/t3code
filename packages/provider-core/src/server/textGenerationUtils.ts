import { TextGenerationError } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isTextGenerationError = Schema.is(TextGenerationError);
const decodeJsonThreadTitle = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String })),
);

export function toJsonSchemaObject(schema: Schema.Top): unknown {
  const document = Schema.toJsonSchemaDocument(Schema.toType(schema), {
    onExcessProperty: "error",
  });
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return { ...document.schema, $defs: document.definitions };
  }
  return document.schema;
}

export function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = value.charCodeAt(maxChars - 1);
  const truncated = value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
  return `${truncated}\n\n[truncated]`;
}

export function sanitizeCommitSubject(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const withoutTrailingPeriod = singleLine.replace(/[.]+$/g, "").trim();
  if (withoutTrailingPeriod.length === 0) {
    return "Update project files";
  }

  if (withoutTrailingPeriod.length <= 72) {
    return withoutTrailingPeriod;
  }
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
    withoutTrailingPeriod,
  );
  let subject = "";
  for (const { segment } of segments) {
    if (subject.length + segment.length > 72) break;
    subject += segment;
  }
  return subject.trimEnd() || "Update project files";
}

export function sanitizePrTitle(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  if (singleLine.length > 0) {
    return singleLine;
  }
  return "Update project changes";
}

// The sidebar shows roughly 35 characters. Prompts ask for at most 36; this cap
// is what makes the limit real, cutting at a word boundary instead of
// appending "..." (an ellipsis spends three of the few visible characters).
export const MAX_THREAD_TITLE_CHARS = 40;

/** Shorten to `max` characters at the last word boundary that keeps most of the text. */
function truncateAtWordBoundary(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const boundary = cut.lastIndexOf(" ");
  let end = max;
  const previous = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  const shortened = boundary >= Math.floor(max / 2) ? cut.slice(0, boundary) : text.slice(0, end);
  return shortened.replace(/[\s,;:\-–—/&]+$/u, "");
}

/** Normalise a raw thread title to a single line of at most 40 characters. */
export function sanitizeThreadTitle(raw: string): string {
  // Unwrap a JSON-formatted title before truncation can cut off the closing brace.
  const decoded = decodeJsonThreadTitle(raw);
  const title = Option.isSome(decoded) ? decoded.value.title : raw;
  const normalized = title
    .trim()
    .split(/\r?\n/g)[0]
    ?.trim()
    .replace(/^(['"`])((?:(?!\1).)*)\1$/, "$2")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/u, "");

  if (!normalized || normalized.trim().length === 0) {
    return "New thread";
  }
  return truncateAtWordBoundary(normalized, MAX_THREAD_TITLE_CHARS);
}

/**
 * Whether a generated title is fit to show. Rejects structural garbage the
 * model sometimes copies out of the message: slash commands, Slack mentions
 * and channel prefixes, the untrusted-content wrapper, and the placeholder.
 */
export function isUsableThreadTitle(title: string): boolean {
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed === "New thread") return false;
  if (/^[$/]/u.test(trimmed)) return false;
  if (/^(?:#[\w-]+|slack)\s*:/iu.test(trimmed)) return false;
  if (/<@[A-Z0-9]+>|<<<|>>>|&(?:lt|gt|amp);/u.test(trimmed)) return false;
  return true;
}

/**
 * The placeholder shown until a generated title lands: the opening message
 * without bridge markup (the untrusted-content wrapper, `#channel:` prefixes,
 * Slack mentions, HTML entities), shortened like a generated title.
 */
export function cleanThreadTitleSeed(raw: string): string {
  const text = raw
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&")
    .replace(/<<<[^<>]*>>>/gu, " ")
    .replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^(?:#[\w-]+|slack)\s*:\s*/iu, "");
  return truncateAtWordBoundary(text, MAX_THREAD_TITLE_CHARS) || "New thread";
}

function cliLabel(cliName: string): string {
  const capitalized = cliName.charAt(0).toUpperCase() + cliName.slice(1);
  return `${capitalized} CLI (\`${cliName}\`)`;
}

export function normalizeCliError(
  cliName: string,
  operation: string,
  error: unknown,
  fallback: string,
): TextGenerationError {
  if (isTextGenerationError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      error.message.includes(`Command not found: ${cliName}`) ||
      lower.includes(`spawn ${cliName}`) ||
      lower.includes("enoent")
    ) {
      return new TextGenerationError({
        operation,
        detail: `${cliLabel(cliName)} is required but not available on PATH.`,
        cause: error,
      });
    }
    return new TextGenerationError({
      operation,
      detail: fallback,
      cause: error,
    });
  }

  return new TextGenerationError({
    operation,
    detail: fallback,
    cause: error,
  });
}
