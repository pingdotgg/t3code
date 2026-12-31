import { utf8Length } from "./text.ts";

// GPT-2's pre-tokenizer without its whitespace branches; a word never holds whitespace.
const PIECES =
  /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\p{White_Space}\p{L}\p{N}]+|\p{White_Space}+/gu;

export type Window = {
  readonly start: number;
  readonly end: number;
  readonly inputIds: ReadonlyArray<number>;
  /** Each word's first sub-token position in `inputIds`. */
  readonly first: ReadonlyArray<number>;
};

export type Bpe = {
  readonly word: (word: string) => number[];
  readonly prefixId: (token: string) => number | undefined;
  readonly overlapping: (
    words: ReadonlyArray<string>,
    maxTokens: number,
    prefix: ReadonlyArray<number>,
    overlap: number,
  ) => Window[];
};

function byteChars(): string[] {
  const out: string[] = [];
  let next = 256;
  for (let byte = 0; byte < 256; byte += 1) {
    const printable =
      (byte >= 0x21 && byte <= 0x7e) || (byte >= 0xa1 && byte <= 0xac) || byte >= 0xae;
    out.push(String.fromCodePoint(printable ? byte : next++));
  }
  return out;
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const isOpt = (v: unknown, want: boolean) => v !== undefined && v !== want;
const isPair = (v: unknown): v is [string, string] =>
  Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string";
const isAdded = (v: unknown): v is { id: number; content: string } =>
  isRec(v) && isInt(v.id) && typeof v.content === "string";

const pairKey = (left: number, right: number) => left * 0x100000 + right;

/**
 * Hugging Face byte-level BPE read from `tokenizer.json`. Each word is encoded alone (the model
 * was trained with `is_split_into_words`): NFC, added tokens cut out, GPT-2 pieces, then ranked
 * merges. Throws on a tokenizer the model was not trained with.
 */
export function loadBpe(json: string): Bpe {
  const file: unknown = JSON.parse(json);
  const model = isRec(file) && isRec(file.model) ? file.model : undefined;
  if (!isRec(file) || model?.type !== "BPE" || !isRec(model.vocab) || !Array.isArray(model.merges))
    throw new Error("unsupported cleanup tokenizer model");
  if (file.normalizer != null && (!isRec(file.normalizer) || file.normalizer.type !== "NFC"))
    throw new Error("unsupported cleanup tokenizer normalizer");
  const pre = isRec(file.pre_tokenizer) ? file.pre_tokenizer : undefined;
  if (pre?.type !== "ByteLevel" || isOpt(pre.add_prefix_space, false) || isOpt(pre.use_regex, true))
    throw new Error("unsupported cleanup tokenizer pre-tokenizer");
  const vocab = model.vocab;
  const keys = Object.keys(vocab);
  let byId: string[] | undefined = keys.length <= 0x100000 ? new Array(keys.length) : undefined;
  for (const k of keys) {
    const id = vocab[k];
    if (!isInt(id)) throw new Error("invalid cleanup tokenizer vocab");
    if (byId && id >= 0 && id < keys.length && byId[id] === undefined) byId[id] = k;
    else byId = undefined;
  }
  const vid = (t: string) => (typeof vocab[t] === "number" ? vocab[t] : undefined);
  const bytes = byteChars().map(vid);
  if (bytes.slice(0, 0x80).some((id) => id === undefined))
    throw new Error("cleanup tokenizer is missing a byte");
  // Open-addressed merge table, three slots per entry: pair key, rank + 1 (0 = empty), merged id.
  // With dense unique ids (`byId`), merged is resolved on first use and stored as id + 1
  // (0 = unresolved, -1 = not in vocab) so loading skips building every merged string.
  const size = 1 << (32 - Math.clz32(Math.max(model.merges.length * 2 - 1, 0)));
  const table = new Float64Array(size * 3);
  const findSlot = (l: number, r: number, key = pairKey(l, r)) => {
    let s = ((Math.imul(l ^ Math.imul(r, 0x9e3779b1), 0x85ebca6b) >>> 0) & (size - 1)) * 3;
    while (table[s + 1] !== 0 && table[s] !== key) s = s + 3 === table.length ? 0 : s + 3;
    return s;
  };
  model.merges.forEach((merge: unknown, rank) => {
    let left: string;
    let right: string;
    if (typeof merge === "string") {
      const space = merge.indexOf(" ");
      if (space < 0) return;
      left = merge.slice(0, space);
      right = merge.slice(space + 1);
    } else {
      if (!isPair(merge)) throw new Error("invalid cleanup tokenizer merge");
      [left, right] = merge;
    }
    const l = vid(left);
    const r = vid(right);
    const merged = byId ? 0 : vid(left + right);
    if (l === undefined || r === undefined || merged === undefined) return;
    const key = pairKey(l, r);
    const slot = findSlot(l, r, key);
    if (table[slot + 1] !== 0) return;
    table[slot] = key;
    table[slot + 1] = rank + 1;
    if (!byId) table[slot + 2] = merged;
  });
  const addedTokens = file.added_tokens === undefined ? [] : file.added_tokens;
  if (!Array.isArray(addedTokens) || !addedTokens.every(isAdded))
    throw new Error("invalid cleanup tokenizer added tokens");
  const special = (name: string) => {
    const found = addedTokens.find((token) => token.content === name);
    if (!found) throw new Error(`cleanup tokenizer has no ${name}`);
    return found.id;
  };
  const cls = special("[CLS]");
  const sep = special("[SEP]");
  // Stable sort, longest UTF-8 first, as the reference orders them.
  const added = addedTokens
    .filter((token) => token.content.trim().length > 0)
    .map((token) => ({ content: token.content, id: token.id, bytes: utf8Length(token.content) }))
    .sort((a, b) => b.bytes - a.bytes);

  const piece = (text: string, ids: number[]) => {
    const symbols: number[] = [];
    for (const byte of Buffer.from(text, "utf8")) {
      const id = bytes[byte];
      if (id !== undefined) symbols.push(id);
    }
    for (;;) {
      let best: { rank: number; at: number; merged: number } | undefined;
      for (let at = 0; at + 1 < symbols.length; at += 1) {
        const l = symbols[at]!;
        const r = symbols[at + 1]!;
        const slot = findSlot(l, r);
        const rank = table[slot + 1]!;
        if (rank === 0 || (best && rank >= best.rank)) continue;
        let m = table[slot + 2]!;
        if (byId && m === 0) m = table[slot + 2] = (vid(byId[l]! + byId[r]!) ?? -2) + 1;
        if (!byId || m !== -1) best = { rank, at, merged: byId ? m - 1 : m };
      }
      if (!best) break;
      symbols.splice(best.at, 2, best.merged);
    }
    ids.push(...symbols);
  };

  const plain = (text: string, ids: number[]) => {
    for (const match of text.matchAll(PIECES)) piece(match[0], ids);
  };

  const WORD_CACHE_MAX = 4_096;
  const wordCache = new Map<string, number[]>();

  const word = (raw: string) => {
    const cached = wordCache.get(raw);
    if (cached) return cached;
    const ids: number[] = [];
    let rest = raw.normalize("NFC");
    while (rest.length > 0) {
      let found: { at: number; content: string; id: number; bytes: number } | undefined;
      for (const token of added) {
        const at = rest.indexOf(token.content);
        if (at >= 0 && (!found || at < found.at || (at === found.at && token.bytes > found.bytes)))
          found = { at, ...token };
      }
      if (!found) {
        plain(rest, ids);
        break;
      }
      plain(rest.slice(0, found.at), ids);
      ids.push(found.id);
      rest = rest.slice(found.at + found.content.length);
    }
    if (wordCache.size >= WORD_CACHE_MAX) wordCache.clear();
    wordCache.set(raw, ids);
    return ids;
  };

  return {
    word,
    prefixId: (token) => added.find((entry) => entry.content === token)?.id,
    overlapping: (words, maxTokens, prefix, overlap) => {
      const room = Math.max(maxTokens - 2 - prefix.length, 1);
      const encoded = words.map((w) => {
        // Bound the quadratic merge pass without scoring a truncated atom.
        if (w.length > room * 8) throw new Error("cleanup atom exceeds input limit");
        const ids = word(w);
        if (ids.length > room) throw new Error("cleanup atom exceeds token window");
        return ids;
      });
      const windows: Window[] = [];
      let start = 0;
      while (start < words.length) {
        const inputIds = [cls, ...prefix];
        const first: number[] = [];
        let end = start;
        let used = 0;
        while (end < words.length && used + encoded[end]!.length <= room) {
          first.push(inputIds.length);
          inputIds.push(...encoded[end]!);
          used += encoded[end]!.length;
          end += 1;
        }
        inputIds.push(sep);
        windows.push({ start, end, inputIds, first });
        if (end === words.length) break;
        start = Math.max(end - Math.min(overlap, Math.max(end - start - 1, 0)), start + 1);
      }
      return windows;
    },
  };
}
