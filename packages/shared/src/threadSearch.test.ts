import { expect, it } from "vite-plus/test";
import { findThreadSearchOccurrences } from "./threadSearch.ts";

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
  // A plain "i" finds a capital İ stored as I and a combining dot, as it finds the single character.
  const plainILengths: number[] = [];
  expect(findThreadSearchOccurrences("I\u0307stanbul İstanbul", "istanbul", plainILengths)).toEqual(
    [0, 10],
  );
  expect(plainILengths).toEqual([9, 8]);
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

it("matches both Greek sigma forms without changing source offsets", () => {
  expect(findThreadSearchOccurrences("ΟΣ ος οσ", "Σ")).toEqual([1, 4, 7]);
  expect(findThreadSearchOccurrences("ΟΣ ος οσ", "ς")).toEqual([1, 4, 7]);
  expect(findThreadSearchOccurrences("İ ΟΣ", "Σ")).toEqual([3]);
});

it("matches straight and curly apostrophes without changing source offsets", () => {
  expect(findThreadSearchOccurrences("don't don’t", "don’t")).toEqual([0, 6]);
  expect(findThreadSearchOccurrences("İ don‘t", "don't")).toEqual([2]);
});

it("matches dotted capital I without changing source offsets", () => {
  expect(findThreadSearchOccurrences("📍 İstanbul ıstanbul i\u0307stanbul", "istanbul")).toEqual([
    3, 21,
  ]);
  expect(findThreadSearchOccurrences("Istanbul istanbul", "İSTANBUL")).toEqual([0, 9]);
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
