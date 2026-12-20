import { expect, it } from "vite-plus/test";

import { loadBpe } from "./bpe.ts";
import { formatWithContext } from "./itn.ts";

const byteVocab = () => {
  const vocab: Record<string, number> = {};
  let next = 256;
  for (let byte = 0; byte < 256; byte += 1) {
    const printable =
      (byte >= 0x21 && byte <= 0x7e) || (byte >= 0xa1 && byte <= 0xac) || byte >= 0xae;
    vocab[String.fromCodePoint(printable ? byte : next++)] = byte;
  }
  return vocab;
};
// Printable ASCII maps to its own byte value as its id.
const byte = (ch: string) => ch.charCodeAt(0);

const tokenizer = (overrides: Record<string, unknown>) =>
  JSON.stringify({
    added_tokens: [
      { id: 900, content: "[CLS]" },
      { id: 901, content: "[SEP]" },
    ],
    normalizer: { type: "NFC" },
    pre_tokenizer: { type: "ByteLevel", add_prefix_space: false, use_regex: true },
    model: { type: "BPE", vocab: byteVocab(), merges: [] },
    ...overrides,
  });

it("applies ranked merges and skips merges whose result is not in a dense vocab", () => {
  const vocab = { ...byteVocab(), xy: 256, xyz: 257, yz: 258 };
  const bpe = loadBpe(
    tokenizer({
      model: { type: "BPE", vocab, merges: ["a b", "x y", ["xy", "z"], ["y", "z"]] },
    }),
  );
  expect(bpe.word("xyz")).toEqual([257]);
  expect(bpe.word("ab")).toEqual([byte("a"), byte("b")]);
  expect(bpe.word("ayz")).toEqual([byte("a"), 258]);
  expect(bpe.word("x[CLS]")).toEqual([byte("x"), 900]);
});

it("resolves merges eagerly when vocab ids are not dense", () => {
  const vocab = { ...byteVocab(), xy: -1, dup: 0 };
  const bpe = loadBpe(
    tokenizer({
      model: {
        type: "BPE",
        vocab,
        merges: [
          ["a", "b"],
          ["x", "y"],
        ],
      },
    }),
  );
  expect(bpe.word("xy")).toEqual([-1]);
  expect(bpe.word("ab")).toEqual([byte("a"), byte("b")]);
});

it("rejects tokenizers the cleanup model was not trained with", () => {
  const bad = [
    { normalizer: { type: "NFD" } },
    { pre_tokenizer: { type: "ByteLevel", add_prefix_space: true } },
    { pre_tokenizer: { type: "ByteLevel", use_regex: false } },
    { model: { type: "BPE", vocab: { ...byteVocab(), a: 1.5 }, merges: [] } },
    { model: { type: "BPE", vocab: byteVocab(), merges: [["a"]] } },
    { added_tokens: [{ id: 900, content: "[CLS]" }] },
  ];
  for (const overrides of bad) expect(() => loadBpe(tokenizer(overrides))).toThrow();
});

const formatUrl = (tokens: ReadonlyArray<string>) =>
  formatWithContext("url", tokens, undefined, undefined);

it("formats dictated bare URLs with query or fragment suffixes", () => {
  expect(formatUrl(["example", "dot", "com", "hash", "pricing"])).toBe("example.com#pricing");
  expect(formatUrl(["Example", "dot", "COM", "hash", "Pricing"])).toBe("example.com#Pricing");
  expect(
    formatUrl(["docs", "dot", "github", "dot", "com", "question", "tab", "equals", "Settings"]),
  ).toBe("docs.github.com?tab=Settings");
  expect(
    formatUrl([
      "example",
      "dot",
      "com",
      "question",
      "a",
      "equals",
      "1",
      "ampersand",
      "b",
      "equals",
      "2",
    ]),
  ).toBe("example.com?a=1&b=2");
  expect(formatUrl(["example", "dot", "com", "slash", "docs", "hash", "install"])).toBe(
    "example.com/docs#install",
  );
});

it("keeps non-URL phrases with query or fragment words unformatted", () => {
  expect(formatUrl(["foo", "hash", "bar"])).toBeUndefined();
  expect(formatUrl(["foo", "dot", "unknown", "hash", "bar"])).toBeUndefined();
  expect(formatUrl(["foo.com", "hash", "bar"])).toBeUndefined();
  expect(formatUrl(["example", "dot", "com", "colon", "8080"])).toBeUndefined();
});
