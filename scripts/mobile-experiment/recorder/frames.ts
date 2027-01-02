/** What one RPC message carried. Its content never reaches the recording. */
export interface FrameSummary {
  readonly tag: string;
  readonly id?: string;
  readonly chars: number;
  /** Stream item kinds or event types, with how many the message held. */
  readonly kinds?: Readonly<Record<string, number>>;
}

const ITEMS =
  /\{"(?:kind|version":1,"type)":"(synchronized|snapshot-required|cursor|snapshot|event|(?:project|thread)\.[a-z]+|compactSnapshot|snapshotUnchanged|[a-zA-Z]+Updated|settingsPatched|provider[a-zA-Z]+)"/gu;

export const PART_PREFIX = "\u001e";

/** `parts` are one message, which large ones arrive in several of. */
export function summarizeFrame(parts: ReadonlyArray<string>): FrameSummary {
  const text =
    parts.length === 1 ? parts[0]! : parts.map((part) => part.replace(PART_PREFIX, "")).join("");
  // Tags lead a message, and payloads hold `_tag`s of their own.
  const head = text.slice(0, 120);
  const kinds: Record<string, number> = {};
  for (const [, kind] of text.matchAll(ITEMS)) kinds[kind!] = (kinds[kind!] ?? 0) + 1;
  const id = /"requestId":"?(\d+)/u.exec(head)?.[1];
  return {
    tag: /"_tag":"(\w+)"/u.exec(head)?.[1] ?? "unknown",
    chars: text.length,
    ...(id === undefined ? {} : { id }),
    ...(Object.keys(kinds).length === 0 ? {} : { kinds }),
  };
}
