import { it } from "@effect/vitest";
import { EMPTY_SPEECH_SYNTHESIS_CATALOG } from "@t3tools/contracts/readAloud";
import { describe, expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import { speechSentenceSpans } from "./synthesisAudio.ts";

const RATE = 24_000;
const ENCODER_DELAY = 1105 / RATE;
const silence = (seconds: number) => new Int16Array(Math.round(seconds * RATE));

const setup = (options: {
  readonly installed: boolean;
  readonly aligned?: ReadonlyArray<ReadonlyArray<readonly [string, number, number]> | Error>;
}) => {
  const responses = [...(options.aligned ?? [])];
  const align = vi.fn(
    (_request: Parameters<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]["align"]>[0]) =>
      Effect.suspend(() => {
        const response = responses.shift() ?? [];
        if (response instanceof Error) return Effect.die(response);
        return Effect.succeed(
          response.map(([word, startSeconds, endSeconds]) => ({ word, startSeconds, endSeconds })),
        );
      }),
  );
  const layer = SpeechAligner.layer.pipe(
    Layer.provide(
      Layer.succeed(
        LocalSpeechSynthesis.LocalSpeechSynthesis,
        LocalSpeechSynthesis.LocalSpeechSynthesis.of({
          catalog: Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          download: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          cancel: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          prepare: () => Effect.void,
          link: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          remove: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
          stream: () => Stream.empty,
          wordTiming: Effect.succeed({
            state: options.installed ? "installed" : "downloadable",
            size: 205_171_744,
          }),
          align,
        }),
      ),
    ),
  );
  return { align, layer };
};

const collect = (batches: SpeechAligner.AlignmentSession["finish"]) =>
  Stream.runCollect(batches).pipe(Effect.map((all) => all.flat()));

const spoken = (text: string, words: ReadonlyArray<{ start: number; end: number }>) =>
  words.map((word) => text.slice(word.start, word.end));

describe("alignerSpelling", () => {
  it("spells words in the aligner's ASCII alphabet", () => {
    expect(SpeechAligner.alignerSpelling("Café,")).toBe("cafe");
    expect(SpeechAligner.alignerSpelling("Straße")).toBe("strasse");
    expect(SpeechAligner.alignerSpelling("don't")).toBe("don't");
    expect(SpeechAligner.alignerSpelling("ThreadList.tsx")).toBe("threadlisttsx");
    expect(SpeechAligner.alignerSpelling("25")).toBe("");
    expect(SpeechAligner.alignerSpelling("設定")).toBeUndefined();
    expect(SpeechAligner.alignerSpelling("привет")).toBeUndefined();
  });
});

it.effect("aligns each stretch once its audio is complete and spreads what it cannot spell", () => {
  const fake = setup({
    installed: true,
    aligned: [
      [
        ["alpha", 0.3, 0.6],
        ["beta", 0.7, 1],
        ["gamma", 1.6, 2],
      ],
      [["delta", 0.9, 1.3]],
    ],
  });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "Alpha beta 25 gamma.\n設定 delta.";
    const session = (yield* aligner.session(text, "en-US"))!;
    const first = { start: 0, end: 20 };
    const second = { start: 21, end: 30 };
    expect(
      yield* collect(session.push({ pcm: silence(1), rate: RATE, startSeconds: 0, span: first })),
    ).toEqual([]);
    expect(
      yield* collect(session.push({ pcm: silence(1.5), rate: RATE, startSeconds: 1, span: first })),
    ).toEqual([]);
    // The second stretch's audio arriving completes the first.
    const words = yield* collect(
      session.push({
        pcm: silence(2),
        rate: RATE,
        startSeconds: 3,
        span: second,
      }),
    );
    expect(fake.align).toHaveBeenCalledTimes(1);
    const request = fake.align.mock.calls[0]![0];
    expect(request.text).toBe("alpha beta gamma");
    expect(request.language).toBe("en");
    expect(request.options).toEqual({
      text_normalization: "pre_romanized",
      star_frequency: "segment",
    });
    expect(request.audio.samples.length).toBe(2.5 * RATE);
    expect(spoken(text, words)).toEqual(["Alpha", "beta", "25", "gamma."]);
    expect(words[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 0.3, 6);
    expect(words[3]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 1.6, 6);
    // "25" carries no letters to align, so it fills the gap between its neighbors.
    expect(words[2]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 1, 6);
    expect(words[2]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 1.6, 6);

    const rest = yield* collect(session.finish);
    expect(fake.align.mock.calls[1]![0].text).toBe("delta");
    expect(spoken(text, rest)).toEqual(["設定", "delta."]);
    expect(rest[0]!.startSeconds).toBeCloseTo(3 + ENCODER_DELAY, 6);
    expect(rest[1]!.startSeconds).toBeCloseTo(3 + ENCODER_DELAY + 0.9, 6);
  }).pipe(Effect.provide(fake.layer));
});

it.effect("times a long stretch's first words while its audio is still arriving", () => {
  const heard = (count: number) =>
    Array.from({ length: count }, (_, index) => ["word", index * 0.5, index * 0.5 + 0.4] as const);
  const fake = setup({ installed: true, aligned: [heard(13), heard(11)] });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = Array.from({ length: 20 }, () => "word").join(" ");
    const span = { start: 0, end: text.length };
    const session = (yield* aligner.session(text, "en"))!;
    expect(
      yield* collect(session.push({ pcm: silence(7), rate: RATE, startSeconds: 0, span })),
    ).toEqual([]);
    const first = yield* collect(
      session.push({ pcm: silence(3), rate: RATE, startSeconds: 7, span }),
    );
    // Nine words are timed; the four after them are aligned along as a guard and timed later.
    const window = fake.align.mock.calls[0]![0];
    expect(window.text.split(" ")).toHaveLength(13);
    expect(window.audio.samples.length).toBe(Math.ceil(64 * 0.12 * RATE));
    expect(first.map((word) => word.start)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40]);
    expect(first[8]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 4.4, 6);

    // The rest is timed from the audio after the last timed word.
    const rest = yield* collect(session.finish);
    const remaining = fake.align.mock.calls[1]![0];
    expect(remaining.text.split(" ")).toHaveLength(11);
    expect(remaining.audio.samples.length).toBe(5.6 * RATE);
    expect(rest.map((word) => word.start)).toEqual(
      Array.from({ length: 11 }, (_, index) => 45 + index * 5),
    );
    expect(rest[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 4.4, 6);
    expect(rest[1]!.startSeconds).toBeCloseTo(ENCODER_DELAY + 4.9, 6);
  }).pipe(Effect.provide(fake.layer));
});

it.effect("estimates a stretch's words when alignment fails", () => {
  const fake = setup({
    installed: true,
    aligned: [new Error("worker exited"), [["beta", 0.2, 0.5]]],
  });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "Alpha.\nBeta.";
    const session = (yield* aligner.session(text, "auto"))!;
    yield* collect(
      session.push({
        pcm: silence(2),
        rate: RATE,
        startSeconds: 0,
        span: { start: 0, end: 6 },
      }),
    );
    const estimated = yield* collect(
      session.push({
        pcm: silence(1),
        rate: RATE,
        startSeconds: 2,
        span: { start: 7, end: 12 },
      }),
    );
    expect(spoken(text, estimated)).toEqual(["Alpha."]);
    expect(estimated[0]!.startSeconds).toBeCloseTo(ENCODER_DELAY, 6);
    expect(estimated[0]!.endSeconds).toBeCloseTo(ENCODER_DELAY + 2, 6);
    const timed = yield* collect(session.finish);
    expect(timed[0]!.startSeconds).toBeCloseTo(2 + ENCODER_DELAY + 0.2, 6);
  }).pipe(Effect.provide(fake.layer));
});

it.effect("has no session until the word timing model is installed", () => {
  const fake = setup({ installed: false });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    expect(yield* aligner.session("Alpha beta.", "en")).toBeUndefined();
    expect(fake.align).not.toHaveBeenCalled();
  }).pipe(Effect.provide(fake.layer));
});

it.effect("keeps CJK sentence spans split without whitespace", () => {
  const fake = setup({ installed: true });
  return Effect.gen(function* () {
    const aligner = yield* SpeechAligner.SpeechAligner;
    const text = "こんにちは。元気ですか？";
    const [first, second] = speechSentenceSpans(text);
    const session = (yield* aligner.session(text, "ja"))!;
    yield* collect(session.push({ pcm: silence(1), rate: RATE, startSeconds: 0, span: first! }));
    const firstWords = yield* collect(
      session.push({
        pcm: silence(1),
        rate: RATE,
        startSeconds: 1,
        span: second!,
      }),
    );
    const secondWords = yield* collect(session.finish);
    expect(spoken(text, firstWords)).toEqual(["こんにちは。"]);
    expect(spoken(text, secondWords)).toEqual(["元気ですか？"]);
    expect(fake.align).not.toHaveBeenCalled();
  }).pipe(Effect.provide(fake.layer));
});
