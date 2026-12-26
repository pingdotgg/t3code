/** What the message carries in place of a stored key; the file path is all the agent needs. */
export const pastedSecretReference = (name: string, file: string) =>
  `${name} (saved in \`${file}\`; read it inside commands and never print it)`;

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

/** Plain display text, where a saved key reads as its name. */
export function withPastedSecretNames(text: string): string {
  return text.includes("never print it)") ? text.replace(PASTED_SECRET_REFERENCE_FILE, "$1") : text;
}

/** Text split around its saved keys, for surfaces that draw each key as a chip. */
export function splitPastedSecrets(text: string): Array<string | { readonly secret: string }> {
  const parts: Array<string | { readonly secret: string }> = [];
  let cursor = 0;
  for (const { name, start, end } of pastedSecretReferenceFiles(text)) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push({ secret: name });
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}
