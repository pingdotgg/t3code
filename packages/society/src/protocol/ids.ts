/**
 * Browser-safe, lexicographically sortable entity ids: `<prefix>_<base36 time>_<counter>_<rand>`.
 */

export const ID_PREFIXES = {
  agent: "agt",
  message: "msg",
  notification: "ntf",
  watch: "wch",
  todo: "tdo",
  memoryLeaf: "mlf",
  memoryNode: "mnd",
  promptChange: "pch",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdKind];

/**
 * Id types are plain string aliases on purpose: ids travel through JSON, SQLite and URLs, and
 * plain strings deserialize without casts.
 */
export type AgentId = string;
export type MessageId = string;
export type NotificationId = string;
export type WatchId = string;
export type TodoId = string;
export type PromptChangeId = string;

/** Fixed widths keep the time and counter components lexicographically sortable. */
const TIME_WIDTH = 9;
const COUNTER_WIDTH = 4;
const RANDOM_BYTES = 6;

const ID_BODY = /^[0-9a-zA-Z_-]+$/;

let lastTime = -1;
let counter = 0;

interface CryptoLike {
  getRandomValues?: (array: Uint8Array) => Uint8Array;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  const source = (globalThis as { crypto?: CryptoLike }).crypto;
  if (source && typeof source.getRandomValues === "function") {
    source.getRandomValues(buf);
  } else {
    // Fallback for exotic runtimes without WebCrypto; ids stay unique in practice.
    for (let i = 0; i < bytes; i++) buf[i] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (let i = 0; i < bytes; i++) out += (buf[i] ?? 0).toString(16).padStart(2, "0");
  return out;
}

/**
 * Mint a new time-sortable id for the given entity kind, for example `makeId("agent")` gives
 * `agt_...`. Ids minted in the same millisecond still sort in creation order.
 */
export function makeId(kind: IdKind): string {
  const raw = Date.now();
  // A clock stepping backwards must not break ordering.
  const now = raw < lastTime ? lastTime : raw;
  if (now === lastTime) {
    counter += 1;
  } else {
    lastTime = now;
    counter = 0;
  }
  const time = now.toString(36).padStart(TIME_WIDTH, "0");
  const seq = counter.toString(36).padStart(COUNTER_WIDTH, "0");
  return `${ID_PREFIXES[kind]}_${time}_${seq}_${randomHex(RANDOM_BYTES)}`;
}

/** Which entity kind an id belongs to, or null when it is not one of ours. */
export function idKind(value: string): IdKind | null {
  for (const [kind, prefix] of Object.entries(ID_PREFIXES) as Array<[IdKind, string]>) {
    if (value.startsWith(`${prefix}_`)) {
      const body = value.slice(prefix.length + 1);
      if (body.length > 0 && ID_BODY.test(body)) return kind;
    }
  }
  return null;
}

/** Whether `value` is an id of the given kind. */
export function isId(kind: IdKind, value: unknown): value is string {
  if (typeof value !== "string") return false;
  return idKind(value) === kind;
}
