import * as NodeOS from "node:os";
import { expect, it } from "vite-plus/test";

import { loadNativeSpeechModel } from "./native.ts";

const fixture = (transcribe: string, maxAudioMs = 0, supportsVocabulary = false) =>
  `data:text/javascript,${encodeURIComponent(`export const TranscribeModel = { load: async () => ({ capabilities: { supportsStreaming: false, maxAudioMs: ${maxAudioMs}, languages: ["en-US", "de-DE"] }, supports: (feature) => feature === "vocabulary" && ${supportsVocabulary}, createSession: () => ({ dispose() {}, run: ${transcribe} }) }) };`)}`;

const streamingFixture = (feed: string, supportsVocabulary = false) =>
  `data:text/javascript,${encodeURIComponent(`
  export const TranscribeModel = { load: async () => ({
    capabilities: { supportsStreaming: true },
    supports: (feature) => feature === "vocabulary" && ${supportsVocabulary},
    createSession: () => ({
      dispose() {},
      stream: async (opts) => ({
        feed: ${feed},
        finalize: async () => {},
        text: { full: opts.vocabulary?.join(" / ") ?? opts.language ?? "hello world", committed: "hello ", tentative: "world" },
        reset() {},
      }),
    }),
  }) };
`)}`;

it("returns transcription from an isolated process and disposes it", async () => {
  const model = await loadNativeSpeechModel(
    "unused.gguf",
    new AbortController().signal,
    fixture("async (pcm) => ({ text: String(pcm[0]) })"),
  );
  try {
    expect(model.languages).toEqual(["en-US", "de-DE"]);
    expect(
      await model.transcribe(
        new Float32Array([0.25]),
        { timestamps: "none", language: "en" },
        false,
      ),
    ).toEqual({ text: "0.25" });
  } finally {
    await model.dispose();
  }
});

it("decodes on half the cores instead of the library's thread per core", async () => {
  const model = await loadNativeSpeechModel(
    "unused.gguf",
    new AbortController().signal,
    `data:text/javascript,${encodeURIComponent(`
      const createSession = ({ nThreads } = {}) => ({
        dispose() {},
        run: async () => ({ text: String(nThreads) }),
        stream: async () => ({
          feed: async () => ({ committedChanged: true }), finalize: async () => {}, reset() {},
          text: { full: String(nThreads), committed: "", tentative: "" },
        }),
      });
      export const TranscribeModel = { load: async () => ({
        capabilities: { supportsStreaming: true }, supports: () => false, createSession,
      }) };
    `)}`,
  );
  const cores = NodeOS.availableParallelism();
  const threads = String(Math.min(cores, Math.max(2, Math.floor(cores / 2))));
  try {
    expect(await model.transcribe(new Float32Array(512), { timestamps: "none" }, false)).toEqual({
      text: threads,
    });
    await model.begin({ timestamps: "none" }, false);
    await model.feed(new Float32Array(512));
    expect(await model.finish()).toBe(threads);
  } finally {
    await model.dispose();
  }
});

it("terminates hung native inference when the service shuts down", async () => {
  const controller = new AbortController();
  const model = await loadNativeSpeechModel(
    "unused.gguf",
    controller.signal,
    fixture("async () => { while (true) {} }"),
  );
  const pending = model.transcribe(
    new Float32Array([0.25]),
    {
      timestamps: "none",
      language: "en",
    },
    false,
  );
  const rejected = expect(pending).rejects.toThrow();
  controller.abort();
  await model.dispose();
  await rejected;
});

it("returns streaming previews and final text from an isolated process", async () => {
  const model = await loadNativeSpeechModel(
    "unused.gguf",
    new AbortController().signal,
    streamingFixture(
      "async () => ({ revision: 1, committedChanged: true, tentativeChanged: true })",
      true,
    ),
  );
  try {
    expect(model.supportsStreaming).toBe(true);
    await model.begin({ timestamps: "none" }, false);
    expect(await model.feed(new Float32Array(512).fill(0.25))).toEqual({
      revision: 1,
      text: { committed: "hello ", tentative: "world" },
    });
    expect(await model.finish()).toBe("hello world");
    await model.begin({ timestamps: "none", language: "fr" }, false);
    await model.reset();
    await model.begin({ timestamps: "none", language: "fr" }, false);
    await model.feed(new Float32Array(512));
    expect(await model.finish()).toBe("fr");
    await model.begin(
      { timestamps: "none", language: "fr", vocabulary: ["T3 Code", "GitHub"] },
      false,
    );
    await model.feed(new Float32Array(512).fill(0.25));
    expect(await model.finish()).toBe("T3 Code / GitHub");
  } finally {
    await model.dispose();
  }
});

const vadFixture = ({
  streaming = false,
  failVad = false,
  failVadLoad = false,
  failAsr = false,
  maxAudioMs = 4000,
} = {}) =>
  `data:text/javascript,${encodeURIComponent(`
    const summarize = pcm => String(pcm.length) + ":" + pcm[0].toFixed(2) + ":" + pcm[pcm.length - 1].toFixed(2);
    export const TranscribeModel = { load: async (path, options) => {
      if (path === "vad.gguf") {
        if (${failVadLoad}) throw new Error("VAD unavailable");
        if (options.backend !== "cpu") throw new Error("VAD must use CPU");
        return { vadInfo: { sampleRate: 16000, frameSamples: 512 }, dispose() {},
          createVadSession: ({ nThreads }) => {
            if (nThreads !== 1) throw new Error("VAD thread count");
            let pending = []; let at = 0;
            const score = final => {
              const firstFrame = at;
              const probs = [];
              while (pending.length >= 512 || final && pending.length) {
                probs.push(pending[0] > 0.5 ? 0.9 : 0);
                pending.splice(0, 512); at++;
              }
              return { firstFrame, probs };
            };
            return { dispose() {}, streamReset: async () => { pending = []; at = 0; },
              streamFeed: async pcm => {
                if (${failVad} && pcm[0] < 0) throw new Error("VAD fixture failed");
                pending.push(...pcm); return score(false);
              },
              streamFlush: async () => score(true),
            };
          },
        };
      }
      return { backend: "CPU", supports: () => false,
        capabilities: { supportsStreaming: ${streaming}, maxAudioMs: ${maxAudioMs} },
        createSession: () => {
          let all = [];
          return { dispose() {},
            run: async pcm => { if (${failAsr}) throw new Error("ASR fixture failed"); return { text: summarize(pcm) }; },
            stream: async () => ({
            feed: async pcm => { all.push(...pcm); return { committedChanged: true }; },
            finalize: async () => {}, reset() { all = []; },
            get text() { const full = summarize(all); return { committed: full, tentative: "", full }; },
          }) };
        },
      };
    }};
  `)}`;

it("filters silence and preserves partial speech through the production worker and resets between recordings", async () => {
  for (const streaming of [false, true]) {
    const model = await loadNativeSpeechModel(
      "asr.gguf",
      new AbortController().signal,
      vadFixture({ streaming }),
      "cpu",
    );
    try {
      expect(
        await model.transcribe(new Float32Array(2000), { timestamps: "none" }, true, "vad.gguf"),
      ).toEqual({ text: "" });
      expect(
        await model.transcribe(
          new Float32Array([0.8, 0.6]),
          { timestamps: "none" },
          true,
          "vad.gguf",
        ),
      ).toEqual({ text: "2:0.80:0.60" });
      expect(
        await model.transcribe(new Float32Array(2000), { timestamps: "none" }, false, "vad.gguf"),
      ).toEqual({ text: "2000:0.00:0.00" });
      for (const cancel of [true, false]) {
        await model.begin({ timestamps: "none" }, true, "vad.gguf");
        await model.feed(new Float32Array(600));
        expect(await model.finish()).toBe("");
        await model.begin({ timestamps: "none" }, true, "vad.gguf");
        await model.feed(new Float32Array(511).fill(0.8));
        if (cancel) await model.reset();
        else expect(await model.finish()).toBe("511:0.80:0.80");
      }
    } finally {
      await model.dispose();
    }
  }
});

it("decodes complete stable chunks before Stop and returns the ordered final tail", async () => {
  const model = await loadNativeSpeechModel(
    "asr.gguf",
    new AbortController().signal,
    vadFixture(),
    "cpu",
  );
  try {
    await model.begin({ timestamps: "none" }, false, "vad.gguf");
    await model.feed(new Float32Array(16000).fill(0.1));
    await model.feed(new Float32Array(16000).fill(0.2));
    const update = await model.feed(new Float32Array(16000).fill(0.3));
    expect(update.text).toEqual({ committed: "32000:0.10:0.20", tentative: "" });
    await model.feed(new Float32Array([0.4, 0.5]));
    expect(await model.finish()).toBe("32000:0.10:0.20 16002:0.30:0.50");
  } finally {
    await model.dispose();
  }
});

it("uses bounded offline chunks for a native streaming model without opening a stream", async () => {
  const moduleUrl = `data:text/javascript,${encodeURIComponent(`
    export const TranscribeModel = { load: async () => ({
      capabilities: { supportsStreaming: true, maxAudioMs: 4000 },
      supports: () => false,
      createSession: () => ({
        dispose() {},
        stream: () => { throw new Error("Offline inference must not open a stream"); },
        run: async pcm => {
          if (pcm.length > 32000) throw new Error("Model input limit exceeded");
          return { text: String(pcm.length) };
        },
      }),
    }) };
  `)}`;
  const model = await loadNativeSpeechModel("asr.gguf", new AbortController().signal, moduleUrl);
  try {
    expect(
      await model.transcribe(new Float32Array(48002).fill(0.8), { timestamps: "none" }, false),
    ).toEqual({ text: "32000 16002" });
  } finally {
    await model.dispose();
  }
});

it.each([
  { deviceType: "gpu", live: true },
  { deviceType: "cpu", live: false },
])(
  "hears Cohere live by repeating the phrase only on a $deviceType",
  async ({ deviceType, live }) => {
    const moduleUrl = `data:text/javascript,${encodeURIComponent(`
    export const TranscribeModel = { load: async () => ({
      arch: "cohere_v2", device: { deviceType: "${deviceType}" },
      capabilities: { supportsStreaming: false, maxAudioMs: 0 },
      supports: () => false,
      createSession: () => ({
        dispose() {},
        run: async (pcm, { timestamps }) => timestamps === "word"
          ? { text: "hello world", words: [{ text: "hello", t0Ms: 0, t1Ms: 400 }, { text: "world", t0Ms: 400, t1Ms: 900 }] }
          : { text: "whole recording" },
      }),
    }) };
  `)}`;
    const model = await loadNativeSpeechModel("asr.gguf", new AbortController().signal, moduleUrl);
    try {
      expect(model.supportsStreaming).toBe(live);
      expect(model.rehears).toBe(live);
      await model.begin({ timestamps: "none" }, false);
      const { text } = await model.feed(new Float32Array(16_000).fill(0.5));
      expect(text).toEqual(live ? { committed: "", tentative: "hello world" } : null);
      expect(await model.finish()).toBe(live ? "hello world" : "whole recording");
    } finally {
      await model.dispose();
    }
  },
);

it("leaves live rehearing for text without spaces and keeps words from a cut-off pass", async () => {
  const load = (run: string) =>
    loadNativeSpeechModel(
      "asr.gguf",
      new AbortController().signal,
      `data:text/javascript,${encodeURIComponent(`
        export const TranscribeModel = { load: async () => ({
          arch: "cohere_v2", device: { deviceType: "gpu" },
          capabilities: { supportsStreaming: false, maxAudioMs: 0 },
          supports: () => false,
          createSession: () => ({ dispose() {}, run: ${run} }),
        }) };
      `)}`,
    );
  // As Cohere returns it: every character in the text, but not in the word list.
  const chinese = await load(`async (pcm, { timestamps }) => timestamps === "word"
    ? { text: "请打开设置", words: [{ text: "请", t0Ms: 0, t1Ms: 400 }, { text: "开", t0Ms: 400, t1Ms: 900 }] }
    : { text: "请打开设置" }`);
  const second = new Float32Array(16_000).fill(0.5);
  try {
    for (const feeds of [0, 1, 3]) {
      await chinese.begin({ timestamps: "none" }, false);
      for (let i = 0; i < feeds; i++) expect((await chinese.feed(second)).text).toBeNull();
      if (feeds === 0) await chinese.feed(new Float32Array(1_600).fill(0.5));
      expect(await chinese.finish()).toBe("请打开设置");
    }
  } finally {
    await chinese.dispose();
  }
  const cutOff = await load(`async () => { throw Object.assign(new Error("run output truncated"), {
    partialResult: { text: "hello", words: [{ text: "hello", t0Ms: 0, t1Ms: 900 }] } }) }`);
  try {
    await cutOff.begin({ timestamps: "none" }, false);
    expect((await cutOff.feed(second)).text?.tentative).toBe("hello");
    expect(await cutOff.finish()).toBe("hello");
  } finally {
    await cutOff.dispose();
  }
});
