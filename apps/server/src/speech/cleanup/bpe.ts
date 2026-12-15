import * as Schema from "effect/Schema";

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

const TokenizerFile = Schema.fromJsonString(
  Schema.Struct({
    added_tokens: Schema.optional(
      Schema.Array(Schema.Struct({ id: Schema.Int, content: Schema.String })),
    ),
    normalizer: Schema.optional(
      Schema.NullOr(Schema.Struct({ type: Schema.optional(Schema.String) })),
    ),
    pre_tokenizer: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          add_prefix_space: Schema.optional(Schema.Boolean),
          use_regex: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    model: Schema.optional(
      Schema.Struct({
        type: Schema.optional(Schema.String),
        vocab: Schema.optional(Schema.Record(Schema.String, Schema.Int)),
        merges: Schema.optional(
          Schema.Array(Schema.Union([Schema.String, Schema.Tuple([Schema.String, Schema.String])])),
        ),
      }),
    ),
  }),
);
const decodeTokenizerFile = Schema.decodeUnknownSync(TokenizerFile);

const pairKey = (left: number, right: number) => left * 0x100000 + right;

/**
 * Hugging Face byte-level BPE read from `tokenizer.json`. Each word is encoded alone (the model
 * was trained with `is_split_into_words`): NFC, added tokens cut out, GPT-2 pieces, then ranked
 * merges. Throws on a tokenizer the model was not trained with.
 */
export function loadBpe(json: string): Bpe {
  const file = decodeTokenizerFile(json);
  const model = file.model;
  if (model?.type !== "BPE" || !model.vocab || !model.merges)
    throw new Error("unsupported cleanup tokenizer model");
  if (file.normalizer && file.normalizer.type !== "NFC")
    throw new Error("unsupported cleanup tokenizer normalizer");
  const pre = file.pre_tokenizer;
  if (pre?.type !== "ByteLevel" || pre.add_prefix_space === true || pre.use_regex === false)
    throw new Error("unsupported cleanup tokenizer pre-tokenizer");
  const vocab = new Map(Object.entries(model.vocab));
  const bytes = byteChars().map((ch) => vocab.get(ch));
  if (bytes.slice(0, 0x80).some((id) => id === undefined))
    throw new Error("cleanup tokenizer is missing a byte");
  const merges = new Map<number, { rank: number; merged: number }>();
  model.merges.forEach((merge, rank) => {
    let left: string;
    let right: string;
    if (typeof merge === "string") {
      const space = merge.indexOf(" ");
      if (space < 0) return;
      left = merge.slice(0, space);
      right = merge.slice(space + 1);
    } else {
      [left, right] = merge;
    }
    const l = vocab.get(left);
    const r = vocab.get(right);
    const merged = vocab.get(left + right);
    if (l === undefined || r === undefined || merged === undefined) return;
    const key = pairKey(l, r);
    if (!merges.has(key)) merges.set(key, { rank, merged });
  });
  const addedTokens = file.added_tokens ?? [];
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
        const found = merges.get(pairKey(symbols[at]!, symbols[at + 1]!));
        if (found && (!best || found.rank < best.rank)) best = { ...found, at };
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
