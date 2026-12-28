import { expect, it, vi } from "vite-plus/test";

import { createLiveTranscript } from "./liveTranscript.ts";

const FRAME = 512;
const SECOND = 16_000;

type Spoken = { text: string; seconds: number; pause?: number; soft?: boolean };

/** Each sample holds the number of the word being said, plus a half when soft; 0 is silence. */
const speak = (words: readonly Spoken[]) => {
  const samples = words.flatMap((word, i) => [
    ...Array.from({ length: Math.round(word.seconds * SECOND) }, () => i + (word.soft ? 1.5 : 1)),
    ...Array.from({ length: Math.round((word.pause ?? 0) * SECOND) }, () => 0),
  ]);
  return Float32Array.from(samples);
};

const harness = (
  texts: readonly string[],
  hear: (word: number, pcm: Float32Array) => string = (i) => texts[i]!,
) => {
  const decoded: Float32Array[] = [];
  const live = createLiveTranscript(async (pcm) => {
    decoded.push(pcm);
    // Like the real decoder, silence on its own comes back as an invented word.
    if (pcm.every((sample) => sample === 0)) return [{ text: "Uh", t0Ms: 0, t1Ms: 100 }];
    return [...new Set(pcm)]
      .filter((sample) => sample > 0)
      .map((sample) => ({
        text: hear(Math.floor(sample) - 1, pcm),
        t0Ms: pcm.indexOf(sample) / 16,
        t1Ms: (pcm.lastIndexOf(sample) + 1) / 16,
      }));
  });
  const feed = async (pcm: Float32Array) => {
    const shown: string[] = [];
    let scored = 0;
    for (let at = 0; at < pcm.length; at += 1600) {
      const chunk = pcm.subarray(at, at + 1600);
      live.append(chunk);
      const scores: number[] = [];
      while ((scored + 1) * FRAME <= Math.min(pcm.length, at + 1600)) {
        const sample = pcm[scored++ * FRAME]!;
        scores.push(sample === 0 ? 0 : sample % 1 ? 0.2 : 0.9);
      }
      live.score(scores);
      const text = await live.preview();
      if (text) shown.push(text.committed + text.tentative);
    }
    return shown;
  };
  return { live, feed, decoded };
};

it("keeps every word once across settled phrases and never decodes unbounded audio", async () => {
  const texts = Array.from({ length: 90 }, (_, i) => (i % 9 === 8 ? `w${i}.` : `w${i}`));
  const { live, feed, decoded } = harness(texts);
  const shown = await feed(
    speak(texts.map((text, i) => ({ text, seconds: 0.4, pause: i % 9 === 8 ? 0.6 : 0 }))),
  );
  const final = await live.finish();
  expect(final.toLowerCase()).toBe(texts.join(" "));
  expect(shown.at(-1)!.toLowerCase()).toBe(texts.join(" "));
  expect(Math.max(...decoded.map((pcm) => pcm.length))).toBeLessThan(20 * SECOND);
});

it("settles speech without pauses and audio that arrives faster than it is decoded", async () => {
  const texts = Array.from({ length: 150 }, (_, i) => `w${i}`);
  const pcm = speak(texts.map((text) => ({ text, seconds: 0.4 })));
  const spoken = harness(texts);
  await spoken.feed(pcm);
  expect(await spoken.live.finish()).toBe(texts.join(" "));
  const burst = harness(texts);
  burst.live.append(pcm);
  burst.live.score(Array.from({ length: Math.floor(pcm.length / FRAME) }, () => 0.9));
  expect(await burst.live.finish()).toBe(texts.join(" "));
  expect(Math.max(...burst.decoded.map((audio) => audio.length))).toBeLessThan(22 * SECOND);
});

it("corrects an earlier word once later words give it context", async () => {
  const { live, feed } = harness(["cache", "the", "list"], (word, pcm) =>
    word === 0 ? (pcm.includes(3) ? "cache" : "cachet") : ["", "the", "list"][word]!,
  );
  const shown = await feed(speak(["cache", "the", "list"].map((text) => ({ text, seconds: 0.6 }))));
  expect(shown[0]).toBe("cachet");
  expect(shown.at(-1)).toBe("cache the list");
  expect(await live.finish()).toBe("cache the list");
});

it("does not invent words from silence", async () => {
  const quiet = harness([]);
  await quiet.feed(new Float32Array(30 * SECOND));
  expect(await quiet.live.finish()).toBe("");
  expect(quiet.decoded).toHaveLength(0);

  const { live, feed, decoded } = harness(["done"]);
  await feed(speak([{ text: "done", seconds: 0.6, pause: 20 }]));
  const passes = decoded.length;
  expect(await live.finish()).toBe("done");
  expect(decoded).toHaveLength(passes);
});

it("keeps going after a long pause and keeps a soft word said before it", async () => {
  const words: Spoken[] = [
    { text: "send", seconds: 0.4 },
    { text: "it", seconds: 0.4 },
    { text: "please", seconds: 0.4, soft: true, pause: 14 },
    { text: "my", seconds: 0.4, soft: true },
    { text: "new", seconds: 0.4, soft: true },
    { text: "iPhone", seconds: 0.4 },
    { text: "works", seconds: 0.4 },
  ];
  const texts = words.map((word) => word.text);
  const { live, feed } = harness(texts);
  const shown = await feed(speak(words));
  expect(shown.at(-1)).toBe(texts.join(" "));
  expect(await live.finish()).toBe(texts.join(" "));

  // The pause settles the phrase long before Stop, so both soft words must be heard by then.
  const settled = harness(texts);
  await settled.feed(
    speak(
      words
        .slice(0, 3)
        .map(({ text }, i) => ({ text, seconds: 0.6, soft: i > 0, pause: i === 2 ? 14 : 0 })),
    ),
  );
  expect(await settled.live.finish()).toBe("send it please");

  const early = harness(texts);
  await early.feed(speak(words.slice(0, 3)));
  expect(await early.live.finish()).toBe("send it please");

  const trailing = harness(texts);
  await trailing.feed(
    speak(words.slice(0, 3).map(({ text }, i) => ({ text, seconds: 0.6, soft: i > 0 }))),
  );
  expect(await trailing.live.finish()).toBe("send it please");
});

it("shows text again soon after one pass stalls", async () => {
  const texts = Array.from({ length: 40 }, (_, i) => `w${i}`);
  let clock = 0;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => clock);
  const { feed } = harness(texts, (word) => {
    clock ||= 10_000;
    return texts[word]!;
  });
  // The first pass takes ten seconds. Its audio and one more second are all that follows.
  const shown = await feed(
    speak(texts.map((text) => ({ text, seconds: 0.4 }))).subarray(0, 11.5 * SECOND),
  );
  expect(shown.length).toBeGreaterThan(1);
});
