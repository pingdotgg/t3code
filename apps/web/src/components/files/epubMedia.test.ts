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

it("DFXP captions in the October 2006 namespace convert with their frame rate", () => {
  const captions = parseXml(`
    <tt xmlns="http://www.w3.org/2006/10/ttaf1" xmlns:ttp="http://www.w3.org/2006/10/ttaf1#parameter"
      ttp:frameRate="25">
      <body><div><p begin="00:00:01:15" end="00:00:03:00">Stage lights fade in</p></div></body>
    </tt>
  `);
  expect(ttmlCaptions(captions)).toBe(
    "WEBVTT\n\n00:00:01.600 --> 00:00:03.000\nStage lights fade in\n",
  );
});

const dropNtsc =
  'ttp:timeBase="smpte" ttp:markerMode="continuous" ttp:frameRate="30" ttp:frameRateMultiplier="1000 1001" ttp:dropMode="dropNTSC"';

it.each([
  ["a begin frame past the frame rate", 'ttp:frameRate="25"', 'begin="00:00:01:25" end="2s"'],
  ["fractional seconds in SMPTE timecode", dropNtsc, 'begin="00:00:01.5" end="00:00:02:00"'],
  [
    "an end frame past the frame rate",
    'ttp:frameRate="25"',
    'begin="1s" end="00:00:01:25" dur="2s"',
  ],
  ["the clock time base", 'ttp:timeBase="clock"', 'begin="1s" end="2s"'],
  ["discontinuous SMPTE ticks", 'ttp:timeBase="smpte"', 'begin="10t" end="20t"'],
])("TTML captions skip cues with %s", (_, parameters, timing) => {
  const captions = parseXml(`
    <tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ${parameters}>
      <body><div><p ${timing}>Door closes</p></div></body>
    </tt>
  `);
  expect(ttmlCaptions(captions)).toBe("");
});
