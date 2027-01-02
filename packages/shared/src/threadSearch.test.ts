import { expect, it } from "vite-plus/test";
import { countThreadSearchOccurrences, findThreadSearchOccurrences } from "./threadSearch.ts";

it("finds non-overlapping occurrences without invalidating Unicode offsets", () => {
  expect(findThreadSearchOccurrences("Deploy the Deployment", "deploy")).toEqual([0, 11]);
  expect(findThreadSearchOccurrences("aaaa", "aa")).toEqual([0, 2]);
  expect(findThreadSearchOccurrences("İİİ needle", "needle")).toEqual([4]);
  expect(findThreadSearchOccurrences("Visit İstanbul", "istanbul")).toEqual([6]);
  expect(findThreadSearchOccurrences('Add "use client" at the top', "“use client”")).toEqual([4]);
  expect(findThreadSearchOccurrences("Add “use client” at the top", '"use client"')).toEqual([4]);
  const lengths: number[] = [];
  expect(findThreadSearchOccurrences("Le café et le café", "café", lengths)).toEqual([3, 15]);
  expect(lengths).toEqual([5, 4]);
  expect(findThreadSearchOccurrences("(café) café", "(café)")).toEqual([0]);
  expect(findThreadSearchOccurrences("한 하 ế ê".normalize("NFD"), "하")).toEqual([4]);
  expect(findThreadSearchOccurrences("한 하 ế ê".normalize("NFD"), "ê")).toEqual([11]);
  const decomposed = "café cafe cafétéria cafeteria".normalize("NFD");
  expect(findThreadSearchOccurrences(decomposed, "cafe")).toEqual([6, 23]);
  expect(findThreadSearchOccurrences("le café".normalize("NFD"), "le cafe")).toEqual([]);
  const mixedLengths: number[] = [];
  expect(findThreadSearchOccurrences("x é e\u0301 ê\u0301", "é é ế", mixedLengths)).toEqual([2]);
  expect(mixedLengths).toEqual([7]);
  const dottedILengths: number[] = [];
  expect(findThreadSearchOccurrences("I\u0307 İ", "İ", dottedILengths)).toEqual([0, 3]);
  expect(dottedILengths).toEqual([2, 1]);
  // Both lowercase spellings find the one- and two-character forms of İ.
  for (const query of ["istanbul", "İstanbul".toLowerCase()]) {
    const sizes: number[] = [];
    expect(findThreadSearchOccurrences("I\u0307stanbul İstanbul", query, sizes)).toEqual([0, 10]);
    expect(sizes).toEqual([9, 8]);
  }
  expect(findThreadSearchOccurrences("I\u0307zmir şehri", "izmir şehri")).toEqual([0]);
  expect(findThreadSearchOccurrences("I\u0307z iz", "iz")).toEqual([0, 4]);
  // A rejected hit must not swallow a valid match that overlaps it.
  expect(findThreadSearchOccurrences("ée\u0301e", "ée")).toEqual([1]);
  const marked = "กิน नमस्ते ❤\uFE0F";
  expect(["ก", "नमस", "❤"].map((query) => findThreadSearchOccurrences(marked, query))).toEqual([
    [0],
    [4],
    [11],
  ]);
  expect(findThreadSearchOccurrences("Sure, I’ll check", "i'll")).toEqual([6]);
  expect(findThreadSearchOccurrences("call fn(x) and fn+x", "fn(")).toEqual([5]);
});

it("matches a leading query space against a whole whitespace run in linear time", () => {
  expect(findThreadSearchOccurrences("a  z", " z")).toEqual([1]);
  expect(findThreadSearchOccurrences(`${" ".repeat(100_000)}x`, " z")).toEqual([]);
});

it("reuses a query across rows and recompiles when it changes", () => {
  expect(findThreadSearchOccurrences("xx use client and use  client", "use client")).toEqual([
    3, 18,
  ]);
  expect(findThreadSearchOccurrences("use client", "use client")).toEqual([0]);
  expect(findThreadSearchOccurrences("use client", "client")).toEqual([4]);
  expect(findThreadSearchOccurrences("use server", "use client")).toEqual([]);
});

it("matches precomposed and decomposed Devanagari nukta spellings symmetrically", () => {
  const fileText = "\u095e\u093e\u0907\u0932 \u092b\u093c\u093e\u0907\u0932";
  for (const query of ["\u095e\u093e\u0907\u0932", "\u092b\u093c\u093e\u0907\u0932"]) {
    const lengths: number[] = [];
    expect(countThreadSearchOccurrences(fileText, query)).toBe(2);
    expect(findThreadSearchOccurrences(fileText, query, lengths)).toEqual([0, 5]);
    expect(lengths).toEqual([4, 5]);
  }
  // A single nukta consonant still matches when followed by a vowel sign (\p{M}).
  for (const query of ["\u095e", "\u092b\u093c"]) {
    const lengths: number[] = [];
    expect(findThreadSearchOccurrences(fileText, query, lengths)).toEqual([0, 5]);
    expect(lengths).toEqual([1, 2]);
  }
  const pairs: readonly (readonly [string, string])[] = [
    ["\u0958", "\u0915\u093c"],
    ["\u0959", "\u0916\u093c"],
    ["\u095a", "\u0917\u093c"],
    ["\u095b", "\u091c\u093c"],
    ["\u095c", "\u0921\u093c"],
    ["\u095d", "\u0922\u093c"],
    ["\u095e", "\u092b\u093c"],
    ["\u095f", "\u092f\u093c"],
  ];
  for (const [precomposed, decomposed] of pairs) {
    const text = `${precomposed} ${decomposed}`;
    for (const query of [precomposed, decomposed]) {
      const lengths: number[] = [];
      expect(findThreadSearchOccurrences(text, query, lengths)).toEqual([0, 2]);
      expect(lengths).toEqual([1, 2]);
    }
    // Plain base letters must not split either the precomposed or decomposed nukta character.
    expect(findThreadSearchOccurrences(text, decomposed[0]!)).toEqual([]);
  }
  // Plain consonants still match before vowel signs and virama.
  expect(findThreadSearchOccurrences("\u092b\u093e \u092b\u094d", "\u092b")).toEqual([0, 3]);
  expect(findThreadSearchOccurrences("रा\u091c\u093c रा\u095b", "राज")).toEqual([]);
  const mixedLengths: number[] = [];
  expect(
    findThreadSearchOccurrences(
      "\u0958\u0932\u092e \u092b\u093c\u093e\u0907\u0932 cafe\u0301",
      "\u0915\u093c\u0932\u092e \u095e\u093e\u0907\u0932 café",
      mixedLengths,
    ),
  ).toEqual([0]);
  expect(mixedLengths).toEqual([15]);
  expect(findThreadSearchOccurrences("\u092b\u093c e\u0301\u0302", "\u095e é")).toEqual([]);
  // Non-canonical virama + nukta order still matches canonical precomposed and decomposed forms.
  const reorderedLengths: number[] = [];
  expect(
    findThreadSearchOccurrences(
      "\u095e\u094d \u092b\u093c\u094d",
      "\u092b\u094d\u093c",
      reorderedLengths,
    ),
  ).toEqual([0, 3]);
  expect(reorderedLengths).toEqual([2, 3]);
  // Long near-miss sequences stay linear instead of backtracking exponentially.
  const decomposedPrefix = "\u092b\u093c\u093e\u0907\u0932 ".repeat(30);
  const precomposedPrefix = "\u095e\u093e\u0907\u0932 ".repeat(30);
  for (const query of [`${decomposedPrefix}10`, `${precomposedPrefix}10`]) {
    expect(countThreadSearchOccurrences(`${decomposedPrefix}11 10`, query)).toBe(0);
  }
});
