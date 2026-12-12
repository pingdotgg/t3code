import { expect, it } from "vite-plus/test";
import { parseXml } from "./documentPreviewXml";
import { mediaFragment, ttmlCaptions } from "./epubMedia";

it.each([
  ["a later valid time", "clip.wav#t=1&t=2", "#t=2"],
  ["a valid time before an invalid one", "clip.wav#t=2&t=bad", "#t=2"],
])("media fragments use the last valid temporal value: %s", (_, href, fragment) => {
  expect(mediaFragment(href)).toBe(fragment);
});

it("TTML captions show only caption text, not metadata or foreign elements", () => {
  const captions = parseXml(`
    <tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
      <body><div><p begin="1s" end="2s"><ttm:title>Editor note</ttm:title
        ><x:note xmlns:x="urn:example">Cue 7</x:note><span>Door closes</span></p></div></body>
    </tt>
  `);
  expect(ttmlCaptions(captions)).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nDoor closes\n");
});
