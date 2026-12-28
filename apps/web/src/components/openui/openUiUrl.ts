const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

// Whitespace, control and invisible format characters. The WHATWG parser silently drops tabs and
// newlines inside a scheme, so `java\tscript:` must be refused before it is parsed.
const FORBIDDEN_CHARACTERS = /[\s\p{Cc}\p{Cf}]/u;

/**
 * The link a model-written button may open, or null. Only http, https and mailto pass, and the
 * result is the parsed `href`, never the model's string.
 */
export function sanitizeOpenUiUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw.length === 0 || FORBIDDEN_CHARACTERS.test(raw)) return null;
  const url = parseAbsoluteUrl(raw);
  if (url === null || !ALLOWED_PROTOCOLS.has(url.protocol)) return null;
  return url.href;
}

// No base: a protocol-relative `//host` or a path throws instead of inheriting the page's scheme.
// `URL.parse` would do, but Safari 16.4 lacks it.
function parseAbsoluteUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}
