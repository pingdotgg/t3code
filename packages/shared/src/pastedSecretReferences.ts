// The text `pastedSecretReference` in client-runtime's secretRequest.ts writes for a saved key.
const PASTED_SECRET_REFERENCE_FILE =
  /\b([A-Za-z_][A-Za-z0-9_]{0,63}) \(saved in `([^`\r\n]+[\\/]secrets[\\/]files[\\/][0-9a-f]{32})`; read it inside commands and never print it\)/g;

export function pastedSecretReferenceFiles(text: string) {
  if (!text.includes("never print it)")) return [];
  return Array.from(text.matchAll(PASTED_SECRET_REFERENCE_FILE), (match) => ({
    name: match[1]!,
    file: match[2]!,
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/**
 * Plain text cut at its saved-key references, for display copies that draw each key themselves.
 * Null when the text holds none, so text without a key costs only the search for one.
 */
export function pastedSecretParts(text: string) {
  const secrets = pastedSecretReferenceFiles(text);
  if (secrets.length === 0) return null;
  const parts: Array<string | { readonly name: string; readonly reference: string }> = [];
  let cursor = 0;
  for (const { name, start, end } of secrets) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push({ name, reference: text.slice(start, end) });
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export type PastedSecretParts = NonNullable<ReturnType<typeof pastedSecretParts>>;

/** Those parts as one string in which each saved key reads as its name. */
export const pastedSecretPartsText = (parts: PastedSecretParts) =>
  parts.map((part) => (typeof part === "string" ? part : part.name)).join("");
