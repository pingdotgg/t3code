import { expect, it } from "vite-plus/test";
import { findThreadSearchOccurrences } from "./threadSearch.ts";

it("finds non-overlapping occurrences without invalidating Unicode offsets", () => {
  expect(findThreadSearchOccurrences("Deploy the Deployment", "deploy")).toEqual([0, 11]);
  expect(findThreadSearchOccurrences("aaaa", "aa")).toEqual([0, 2]);
  expect(findThreadSearchOccurrences("İİİ needle", "needle")).toEqual([4]);
  expect(findThreadSearchOccurrences('Add "use client" at the top', "“use client”")).toEqual([4]);
  expect(findThreadSearchOccurrences("Add “use client” at the top", '"use client"')).toEqual([4]);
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

it("finds an accent stored as its own mark the same as a composed one", () => {
  const lengths: number[] = [];
  expect(findThreadSearchOccurrences("Le café et le café", "café", lengths)).toEqual([3, 15]);
  expect(lengths).toEqual([5, 4]);
  expect(findThreadSearchOccurrences("Le café", "café")).toEqual([3]);
  expect(findThreadSearchOccurrences("Café Noir", "café noir")).toEqual([0]);
  expect(findThreadSearchOccurrences("Le café", "cafe")).toEqual([3]);
});

it("matches accented queries with regex characters, decomposed queries and exact highlight ranges", () => {
  const nfd = "café";
  const nfc = "café";
  const text = `a.b ${nfd}, aXb ${nfc}`;
  const lengths: number[] = [];
  const offsets = findThreadSearchOccurrences(text, `a.b ${nfc}`, lengths);
  expect(offsets).toEqual([0]);
  expect(text.slice(offsets[0], offsets[0]! + lengths[0]!)).toBe(`a.b ${nfd}`);
  expect(findThreadSearchOccurrences(`(${nfd}) [${nfc}]`, `(${nfc})`)).toEqual([0]);
  expect(findThreadSearchOccurrences(`x ${nfc} y`, nfd)).toEqual([2]);
  const nfdLengths: number[] = [];
  expect(findThreadSearchOccurrences(`${nfc} ${nfd}`, nfd, nfdLengths)).toEqual([0, 5]);
  expect(nfdLengths).toEqual([4, 5]);
  expect(findThreadSearchOccurrences("cafe", "cafe")).toEqual([0]);
  expect(findThreadSearchOccurrences(`${nfc} cafe`, "cafe")).toEqual([5]);
});
