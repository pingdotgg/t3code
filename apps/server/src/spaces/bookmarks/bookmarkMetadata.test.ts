import { expect, it } from "@effect/vitest";

import { isHtmlContentType, parseBookmarkMetadata } from "./bookmarkMetadata.ts";

const utf8 = (html: string) => new TextEncoder().encode(html);
const parse = (html: string, contentType = "text/html; charset=utf-8") =>
  parseBookmarkMetadata(utf8(html), contentType);

it("prefers Open Graph over Twitter over the title element", () => {
  expect(
    parse(`<head><title>Plain</title>
      <meta name="twitter:title" content="Tweet">
      <meta property="og:title" content="Graph">
      <meta name="description" content="Plain description">
      <meta property="og:description" content="Graph description">
      <meta property="og:site_name" content="Example"></head>`),
  ).toEqual({ title: "Graph", description: "Graph description", siteName: "Example" });
  expect(
    parse(`<head><title>Plain</title><meta name="twitter:title" content="Tweet"></head>`),
  ).toEqual({ title: "Tweet" });
  expect(parse(`<head><TITLE>Plain</TITLE></head>`)).toEqual({ title: "Plain" });
});

it("decodes entities once, strips control characters and collapses whitespace", () => {
  expect(
    parse(
      `<title>  Tom &amp; Jerry\n\t&lt;3 &#128512; &#x41;&amp;lt; \u0007bell &#0; &#55357; &#9999999;</title>`,
    ),
  ).toEqual({ title: "Tom & Jerry <3 \u{1F600} A&lt; bell" });
});

it("omits fields that are missing or empty, and ignores markup that is not the head", () => {
  expect(parse("<html><body>nothing</body></html>")).toEqual({});
  expect(parse(`<title>   </title><meta property="og:title" content="">`)).toEqual({});
  expect(
    parse(`<!-- <title>Hidden</title> --><script>var a = "<title>Script</title>";</script>
      <style>/* <title>Style</title> */</style><title>Shown</title></head>
      <body><meta property="og:title" content="Late"></body>`),
  ).toEqual({ title: "Shown" });
  expect(parse(`<title>Open`)).toEqual({ title: "Open" });
  expect(parse(`<meta name="description" content="unterminated`)).toEqual({});
});

it("reads Latin-1 pages from the header or the meta charset", () => {
  const body = (head: string) => Uint8Array.from(Buffer.from(`<head>${head}</head>`, "latin1"));
  expect(
    parseBookmarkMetadata(body("<title>café</title>"), "text/html; charset=ISO-8859-1"),
  ).toEqual({ title: "café" });
  expect(
    parseBookmarkMetadata(body(`<meta charset="iso-8859-1"><title>naïve</title>`), "text/html"),
  ).toEqual({ title: "naïve" });
  expect(parseBookmarkMetadata(body("<title>x</title>"), "text/html; charset=bogus-9")).toEqual({
    title: "x",
  });
});

it("clips long values without splitting a surrogate pair", () => {
  const long = `${"a".repeat(299)}\u{1F600}tail`;
  const { title } = parse(`<title>${long}</title>`);
  expect(title).toBe("a".repeat(299));
  const description = parse(`<meta name="description" content="${"b".repeat(900)}">`).description;
  expect(description?.length).toBe(500);
});

it("accepts only HTML content types", () => {
  expect(isHtmlContentType("text/html; charset=utf-8")).toBe(true);
  expect(isHtmlContentType("Application/XHTML+xml")).toBe(true);
  expect(isHtmlContentType("application/json")).toBe(false);
  expect(isHtmlContentType(undefined)).toBe(false);
});

it("gives up on unterminated tags without rescanning them", () => {
  const junk = "<a".repeat(250_000);
  expect(parse(`${junk}</head>`)).toEqual({});
  expect(parse(`${junk}"</head>`)).toEqual({});
  expect(parse(`<title>Before</title>${junk}`)).toEqual({ title: "Before" });
});
