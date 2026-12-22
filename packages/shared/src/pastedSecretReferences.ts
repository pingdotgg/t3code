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

export interface PastedSecretPart {
  readonly name: string;
  /** The full text the agent gets. */
  readonly reference: string;
  readonly start: number;
}

/** Plain text split around its saved keys, for clients to draw each key as a chip. */
export function pastedSecretParts(text: string): ReadonlyArray<string | PastedSecretPart> {
  const parts: Array<string | PastedSecretPart> = [];
  let cursor = 0;
  for (const { name, start, end } of pastedSecretReferenceFiles(text)) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push({ name, reference: text.slice(start, end), start });
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/** Display text where each saved key reads as its name. */
export function pastedSecretPartsText(parts: ReturnType<typeof pastedSecretParts>): string {
  return parts.map((part) => (typeof part === "string" ? part : part.name)).join("");
}

export function withPastedSecretNames(text: string): string {
  return pastedSecretPartsText(pastedSecretParts(text));
}
