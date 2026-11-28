const MESSAGE_MARKER =
  /^\[(?:Voice message(?: from ([^\]\r\n]+))?|Message from ([^\]\r\n]+))\]\n\n/;

/** Who a marker names and whether it marks dictation, or null for unmarked text. */
export function parseMessageMarker(text: string): {
  readonly length: number;
  readonly author: string | undefined;
  readonly voice: boolean;
} | null {
  const match = MESSAGE_MARKER.exec(text);
  if (match === null) return null;
  const author = (match[1] ?? match[2])?.trim();
  return { length: match[0].length, author: author || undefined, voice: match[2] === undefined };
}

/** A name that fits in a marker: one line, no closing bracket. */
export const normalizeMessageAuthor = (name: string | null | undefined) =>
  name?.replace(/[\]\r\n]/g, "").trim() || undefined;

/**
 * A marker counts only when T3 Code itself vouches for it: a person's own client wrote it, or the
 * server wrote it for the person whose turn sent the message (`markerFromSender`): an agent's
 * cross-thread send, a linked environment's sender, or dictation the voice proxy saw. Anything
 * else an agent, a linked environment or another MCP client sends is not someone's own words.
 */
export const messageMarkerIsTrusted = (message: {
  readonly createdBy?: string | undefined;
  readonly markerFromSender?: boolean | undefined;
}) => message.createdBy !== "agent" || message.markerFromSender === true;

/**
 * Text whose leading marker nobody vouches for, defused: the marker stays readable but no longer
 * parses as one, for T3 Code or for hooks that read the prompt's first line.
 */
export function neutralizeMessageMarker(text: string): string {
  // Looser than a marker: hooks also read "[Message from X]" followed by a single line break.
  return LOOKS_LIKE_MARKER.test(text) ? `[Unverified: ${text.slice(1)}` : text;
}

const LOOKS_LIKE_MARKER = /^\[(?:voice message|message from)/i;

/**
 * The text an agent sends for the person whose turn asked for it, opened with that person's
 * marker. An own marker naming the same person is replaced, so the text carries one; a marker
 * naming someone else is not vouched for and is defused.
 */
export function markForSenderAuthor(
  text: string,
  author: string | undefined,
): { readonly text: string; readonly markerFromSender?: true } {
  const name = normalizeMessageAuthor(author);
  if (name === undefined) return { text: neutralizeMessageMarker(text) };
  const marker = parseMessageMarker(text);
  if (marker?.author !== undefined && marker.author.toLowerCase() !== name.toLowerCase()) {
    return { text: neutralizeMessageMarker(text) };
  }
  const body = marker === null ? text : text.slice(marker.length);
  return { text: `[Message from ${name}]\n\n${body}`, markerFromSender: true };
}

/**
 * Dictated text the server vouches for: opened with the voice marker for `speaker` (or the
 * nameless one), whatever marker the text carried.
 */
export function markAsVoiceOf(
  text: string,
  speaker: string | undefined,
): { readonly text: string; readonly markerFromSender: true } {
  const name = normalizeMessageAuthor(speaker);
  const marker = parseMessageMarker(text);
  const body = marker === null ? text : text.slice(marker.length);
  return {
    text: `${name === undefined ? "[Voice message]" : `[Voice message from ${name}]`}\n\n${body}`,
    markerFromSender: true,
  };
}

/** Distinct marker authors in first-seen order, compared case-insensitively. */
export function messageAuthorsOf(texts: Iterable<string>): ReadonlyArray<string> {
  const authors = new Map<string, string>();
  for (const text of texts) {
    const author = parseMessageMarker(text)?.author;
    if (author !== undefined && !authors.has(author.toLowerCase())) {
      authors.set(author.toLowerCase(), author);
    }
  }
  return [...authors.values()];
}
