import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { readAloudTapAtShown } from "@t3tools/shared/read-aloud";
import {
  appleSystemSpeechRate,
  createReadAloudController,
  createReadAloudWarmup,
  createTimedWords,
  isAppleWebKit,
  readAloudButtonAction,
  type SpeechPlayback,
  type SpokenWord,
} from "./readAloud.ts";

function deferred<A>() {
  let resolve: (value: A) => void = () => {};
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("stops obsolete requests before they can play and owns only the newest message", async () => {
  const old = deferred<SpeechPlayback>();
  const started = deferred<void>();
  const finished = deferred<void>();
  const stop = vi.fn();
  const obsoletePlay = vi.fn(async () => {});
  const prepare = vi.fn(async (text: string) =>
    text === "first"
      ? old.promise
      : {
          play: async () => {
            started.resolve();
          },
          pause: () => {},
          stop,
          finished: finished.promise,
        },
  );
  const controller = createReadAloudController(prepare);
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const first = controller.start("1", "first", settings);
  const second = controller.start("2", "second", settings);
  await started.promise;
  old.resolve({ play: obsoletePlay, pause: () => {}, stop, finished: Promise.resolve() });
  await first;
  expect(obsoletePlay).not.toHaveBeenCalled();
  expect(controller.getSnapshot().id).toBe("2");
  finished.resolve();
  await second;
  expect(controller.getSnapshot().status).toBe("idle");
  expect(stop).toHaveBeenCalledTimes(2);
});

it("keeps the newest reply playing when an older reply's math finishes loading", async () => {
  const math = deferred<(tex: string) => string>();
  const started = deferred<void>();
  const heard: string[] = [];
  const controller = createReadAloudController(
    async (text) => {
      const finished = deferred<void>();
      return {
        play: async () => {
          heard.push(text);
          if (text === "Second reply.") started.resolve();
          else finished.resolve();
        },
        pause: () => {},
        stop: () => finished.resolve(),
        finished: finished.promise,
      };
    },
    undefined,
    (markdown) => (markdown.includes("$x$") ? math.promise : undefined),
  );
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const first = controller.start("1", "First formula: $x$.", settings);
  const second = controller.start("2", "Second reply.", settings);
  await started.promise;
  try {
    math.resolve((tex) => tex);
    await first;
    expect(controller.getSnapshot()).toMatchObject({ id: "2", status: "playing" });
    expect(heard).toEqual(["Second reply."]);
  } finally {
    controller.stop();
    await Promise.all([first, second]);
  }
});

it("pauses without recursive audio-focus callbacks and ignores failures after cancellation", async () => {
  const started = deferred<void>();
  const finished = deferred<void>();
  let controller: ReturnType<typeof createReadAloudController>;
  const pause = vi.fn(() => controller.pause());
  controller = createReadAloudController(async () => ({
    play: async () => {
      started.resolve();
    },
    pause,
    stop: () => finished.resolve(),
    finished: finished.promise,
  }));
  const run = controller.start("1", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await started.promise;
  await controller.resume();
  controller.pause();
  expect(pause).toHaveBeenCalledTimes(1);
  expect(controller.getSnapshot().status).toBe("paused");
  controller.stop();
  await run;
  expect(controller.getSnapshot().status).toBe("idle");
});

it.each(["prepare", "play"])("keeps a pause requested during %s", async (phase) => {
  const preparing = deferred<void>();
  const playing = deferred<void>();
  const release = deferred<void>();
  const finished = deferred<void>();
  const pauseApplied = deferred<void>();
  const pause = vi.fn(() => pauseApplied.resolve());
  const play = vi.fn(async () => {
    playing.resolve();
    if (phase === "play") await release.promise;
  });
  const controller = createReadAloudController(async () => {
    preparing.resolve();
    if (phase === "prepare") await release.promise;
    return { play, pause, stop: () => finished.resolve(), finished: finished.promise };
  });
  const run = controller.start("1", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await (phase === "prepare" ? preparing.promise : playing.promise);
  controller.pause();
  expect(controller.getSnapshot().status).toBe("paused");
  release.resolve();
  if (phase === "play") await pauseApplied.promise;
  await controller.resume();
  await playing.promise;
  controller.stop();
  await run;
});

it("keeps a pause and a speed change across chunk boundaries", async () => {
  const started = deferred<void>();
  const finished = deferred<void>();
  const nextPrepared = deferred<void>();
  const speeds: number[] = [];
  const prepare = vi.fn(async (_text: string, settings: { readonly speed: number }) => {
    speeds.push(settings.speed);
    if (prepare.mock.calls.length > 1) nextPrepared.resolve();
    return {
      play: async () => started.resolve(),
      pause: () => {},
      stop: () => {},
      finished: finished.promise,
      setSpeed: () => {},
    };
  });
  const controller = createReadAloudController(prepare);
  const run = controller.start("1", "word ".repeat(1000), {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await started.promise;
  await controller.resume();
  await controller.setSpeed(1.5);
  finished.resolve();
  controller.pause();
  await nextPrepared.promise;
  expect(controller.getSnapshot().status).toBe("paused");
  expect(speeds).toEqual([DEFAULT_READ_ALOUD_SETTINGS.speed, 1.5]);
  controller.stop();
  await run;
});

it("starts a buffered reply before its next file is ready and discards that file on stop", async () => {
  const first = deferred<void>();
  const second = deferred<SpeechPlayback>();
  const requested = deferred<void>();
  const discarded = deferred<void>();
  const heard: string[] = [];
  const controller = createReadAloudController(
    async (text) => {
      if (heard.length) {
        requested.resolve();
        return second.promise;
      }
      return {
        play: async () => {
          heard.push(text);
        },
        pause: () => {},
        stop: () => first.resolve(),
        finished: first.promise,
      };
    },
    undefined,
    undefined,
    { bufferedChunkSize: async () => 18 },
  );
  const run = controller.start("1", "First sentence. Second sentence. Third sentence.", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "local",
    speed: 1.25,
  });
  await requested.promise;
  expect(heard).toEqual(["First sentence."]);
  controller.stop();
  second.resolve({
    play: async () => {
      heard.push("obsolete");
    },
    pause: () => {},
    stop: () => discarded.resolve(),
    finished: Promise.resolve(),
  });
  await discarded.promise;
  await run;
  expect(heard).toEqual(["First sentence."]);
});

it("does not treat chunk disposal as a pause", async () => {
  const started = deferred<void>();
  const finished = deferred<void>();
  const nextPrepared = deferred<void>();
  let controller: ReturnType<typeof createReadAloudController>;
  const prepare = vi.fn(async () => {
    if (prepare.mock.calls.length > 1) nextPrepared.resolve();
    return {
      play: async () => started.resolve(),
      pause: () => {},
      stop: () => controller.pause(),
      finished: finished.promise,
    };
  });
  controller = createReadAloudController(prepare);
  const run = controller.start("1", "word ".repeat(1000), {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await started.promise;
  finished.resolve();
  await nextPrepared.promise;
  expect(controller.getSnapshot().status).toBe("loading");
  controller.stop();
  await run;
  expect(controller.getSnapshot().status).toBe("idle");
});

it("keeps a new pause while resume activates playback", async () => {
  const playing = deferred<void>();
  const resuming = deferred<void>();
  const activated = deferred<void>();
  const finished = deferred<void>();
  const play = vi.fn(async () => {
    if (play.mock.calls.length === 1) return;
    else {
      resuming.resolve();
      await activated.promise;
    }
  });
  const controller = createReadAloudController(async () => ({
    play,
    pause: () => {},
    stop: () => finished.resolve(),
    finished: finished.promise,
  }));
  const unsubscribe = controller.subscribe(() => {
    if (controller.getSnapshot().status === "playing") playing.resolve();
  });
  const run = controller.start("resume", "reply", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await playing.promise;
  controller.pause();
  const resume = controller.resume();
  await resuming.promise;
  try {
    expect(controller.getSnapshot().status).toBe("loading");
    controller.pause();
    activated.resolve();
    await resume;
    expect(controller.getSnapshot().status).toBe("paused");
  } finally {
    activated.resolve();
    controller.stop();
    await resume;
    await run;
    unsubscribe();
  }
});

it("keeps a reading paused or resumed as it is when a speed change reads it again", async () => {
  const maths: Array<ReturnType<typeof deferred<(tex: string) => string>>> = [];
  const started = deferred<void>();
  const controller = createReadAloudController(
    async () => {
      const finished = deferred<void>();
      return {
        play: async () => started.resolve(),
        pause: () => {},
        stop: () => finished.resolve(),
        finished: finished.promise,
      };
    },
    undefined,
    () => {
      const math = deferred<(tex: string) => string>();
      maths.push(math);
      return math.promise;
    },
  );
  // The first status a restarted reading shows, published as it replaces the old reading.
  const restarted = () => {
    const status = deferred<string>();
    let released = false;
    const unsubscribe = controller.subscribe(() => {
      const next = controller.getSnapshot().status;
      if (next === "idle") released = true;
      else if (released) {
        unsubscribe();
        status.resolve(next);
      }
    });
    return status.promise;
  };
  const run = controller.start("1", "Formula $x$ here.", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  maths[0]!.resolve((tex) => tex);
  await started.promise;
  controller.pause();

  const pausedRestart = restarted();
  const paused = controller.setSpeed(1.5);
  maths[1]!.resolve((tex) => tex);
  expect(await pausedRestart).toBe("paused");

  // A resume while the new reading waits for its words wins over the pause it started from.
  const resumedRestart = restarted();
  const resumed = controller.setSpeed(2);
  await controller.resume();
  maths[2]!.resolve((tex) => tex);
  expect(await resumedRestart).toBe("loading");
  controller.stop();
  await Promise.all([run, paused, resumed]);
});

it("warms each local model once per interval, and again after a failed request", async () => {
  let now = 0;
  const failed = deferred<void>();
  const warm = vi.fn(async (_environment: EnvironmentId, model: string) => {
    if (model === "broken") {
      failed.resolve();
      throw new Error("offline");
    }
  });
  const warmup = createReadAloudWarmup(warm, () => now);
  const environmentId = EnvironmentId.make("env");
  const local = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const, environmentId };
  warmup(local);
  warmup(local);
  warmup({ ...local, provider: "xai" });
  warmup({ ...local, environmentId: null });
  expect(warm.mock.calls).toEqual([[environmentId, local.model]]);
  now = 4 * 60_000;
  warmup(local);
  warmup({ ...local, model: "broken" });
  await failed.promise;
  await Promise.resolve();
  warmup({ ...local, model: "broken" });
  expect(warm.mock.calls.map(([, model]) => model)).toEqual([
    local.model,
    local.model,
    "broken",
    "broken",
  ]);
});

it("highlights the spoken word by its markdown range, across chunks, while highlighting is on", async () => {
  const markdown = `Intro **bold** words.\n\n${"filler ".repeat(520)}\n\nLast \`code\` part.`;
  const emit: Array<(word: SpokenWord | null) => void> = [];
  // The intro, the filler up to the limit, and the rest.
  const finished = [deferred<void>(), deferred<void>(), deferred<void>()];
  const playing = [deferred<void>(), deferred<void>(), deferred<void>()];
  const texts: string[] = [];
  const controller = createReadAloudController(async (text) => {
    const index = texts.push(text) - 1;
    return {
      play: async () => playing[index]?.resolve(),
      pause: () => {},
      stop: () => {},
      finished: finished[index]?.promise ?? Promise.resolve(),
      words: (listener) => {
        emit[index] = listener;
        return () => {
          // oxlint-disable-next-line typescript/no-array-delete -- unsubscribing must leave a hole at this index so later chunks keep theirs and the final filter(Boolean) counts live listeners
          delete emit[index];
        };
      },
    };
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const run = controller.start("1", markdown, settings);
  await playing[0]?.promise;
  const bold = texts[0]!.indexOf("bold");
  emit[0]?.({ start: bold, end: bold + 4 });
  expect(controller.getHighlight()).toMatchObject({
    id: "1",
    word: { start: markdown.indexOf("bold"), end: markdown.indexOf("bold") + 4 },
    block: { start: 0, first: { text: "Intro" }, last: { text: "words." } },
  });
  finished[0]?.resolve();
  await playing[1]?.promise;
  expect(controller.getHighlight()).toBeNull();
  finished[1]?.resolve();
  await playing[2]?.promise;
  const code = texts[2]!.indexOf("code");
  emit[2]?.({ start: code, end: code + 4 });
  expect(controller.getHighlight()?.word).toMatchObject({
    start: markdown.indexOf("code"),
    cue: { text: "code", occurrence: 0 },
  });
  controller.stop();
  expect(controller.getHighlight()).toBeNull();
  expect(emit.filter(Boolean)).toHaveLength(0);
  await run;
});

it("starts at the block a user picks, keeps its markdown offsets, and ignores a place after the last block", async () => {
  const markdown = "First paragraph.\n\nSecond **bold** one.\n\n```sh\nls\n```";
  const texts: string[] = [];
  let emit: ((word: SpokenWord | null) => void) | undefined;
  const playing = deferred<void>();
  const finished = deferred<void>();
  const controller = createReadAloudController(async (text) => {
    texts.push(text);
    return {
      play: async () => playing.resolve(),
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      words: (listener) => {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
    };
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const run = controller.start("1", markdown, settings, markdown.indexOf("bold"));
  await playing.promise;
  expect(texts).toEqual(["Second bold one."]);
  emit?.({ start: 7, end: 11 });
  expect(controller.getHighlight()).toMatchObject({
    word: { start: markdown.indexOf("bold"), end: markdown.indexOf("bold") + 4 },
    block: { start: markdown.indexOf("Second"), first: { text: "Second" } },
  });

  // Only the reply being read jumps, and a skipped code block holds nothing to read.
  expect(controller.isReading("1")).toBe(true);
  expect(controller.jump("2", 0)).toBeNull();
  await controller.jump("1", markdown.indexOf("ls"));
  expect(texts).toHaveLength(1);
  expect(controller.getSnapshot()).toMatchObject({ id: "1", status: "playing" });

  // A jump reads the same reply again with the same settings, from the block picked.
  const jumped = controller.jump("1", 0);
  await run;
  await vi.waitFor(() =>
    expect(texts).toEqual(["Second bold one.", "First paragraph.\nSecond bold one."]),
  );
  controller.stop();
  await jumped;
  expect(controller.isReading("1")).toBe(false);
  expect(controller.jump("1", 0)).toBeNull();
});

it("seeks to a picked word in the audio when its time is known, else reads from that word", async () => {
  const markdown = "First paragraph here.\n\nSecond **bold** one.";
  const texts: string[] = [];
  const froms: Array<number | undefined> = [];
  const seeks: number[] = [];
  const speeds: number[] = [];
  let seekable = true;
  const prepared: Array<ReturnType<typeof deferred<void>>> = [];
  const controller = createReadAloudController(async (text, _settings, _signal, from) => {
    texts.push(text);
    froms.push(from);
    const finished = deferred<void>();
    prepared.push(finished);
    return {
      play: async () => {},
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      seek: (at) => {
        seeks.push(at);
        return seekable;
      },
      setSpeed: (speed) => speeds.push(speed),
    };
  });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const };
  void controller.start("1", markdown, settings);
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  expect(controller.seek("2", 0)).toBeNull();

  // "bold" sits at offset 29 of the spoken text "First paragraph here.\nSecond bold one."
  await controller.seek("1", markdown.indexOf("old"));
  expect(seeks).toEqual(["First paragraph here.\nSecond ".length]);
  expect(texts).toHaveLength(1);

  // A word whose time has not arrived is read again: from its sentence's start for context, with
  // the audio starting at the word itself.
  seekable = false;
  void controller.seek("1", markdown.indexOf("one"));
  await vi.waitFor(() => expect(texts).toEqual([texts[0], "Second bold one."]));
  expect(froms).toEqual([undefined, "Second bold ".length]);

  // The lead-in is not in that audio, so a word in it is read again rather than sought.
  seekable = true;
  seeks.length = 0;
  void controller.seek("1", markdown.indexOf("Second"));
  await vi.waitFor(() => expect(texts).toHaveLength(3));
  expect(seeks).toEqual([]);
  expect(froms[2]).toBeUndefined();

  // Speed changes go to the player, and later readings keep them.
  await controller.setSpeed(1.25);
  expect(speeds).toEqual([1.25]);
  controller.stop();
  expect(controller.setSpeed(1.5)).toBeNull();

  // A tap in unspaced Chinese or Japanese reads from the tapped word's sentence, not the paragraph.
  seekable = false;
  for (const [cjk, tapped, sentence] of [
    ["测试通过了。现在可以合并。", "合并", "现在可以合并。"],
    ["「成功！」次に進みます。", "進み", "次に進みます。"],
    ["「『成功！』」次に進みます。", "進み", "次に進みます。"],
    ['"成功！""次に進みます。"', "進み", '"次に進みます。"'],
  ] as const) {
    void controller.start(cjk, cjk, settings);
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
    const from = readAloudTapAtShown(cjk, cjk, cjk.indexOf(tapped))?.from;
    void controller.seek(cjk, from ?? -1);
    await vi.waitFor(() => expect(texts.at(-1)).toBe(sentence));
    controller.stop();
  }
});

it("reads a speed change made while speech is prepared from where that speech starts", async () => {
  const calls: Array<{ text: string; speed: number; from: number | undefined }> = [];
  const prepared: Array<ReturnType<typeof deferred<SpeechPlayback>>> = [];
  const controller = createReadAloudController((text, settings, _signal, from) => {
    calls.push({ text, speed: settings.speed, from });
    const ready = deferred<SpeechPlayback>();
    prepared.push(ready);
    return ready.promise;
  });
  let emit: ((word: SpokenWord | null) => void) | undefined;
  const play = (index: number) => {
    const finished = deferred<void>();
    prepared[index]!.resolve({
      play: async () => {},
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
      words: (listener) => {
        emit = listener;
        return () => {};
      },
    });
  };
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const };
  const runs: Array<Promise<void> | null> = [];
  const first = "The first reply reads on for a good while before it stops.";
  runs.push(controller.start("1", first, settings));
  play(0);
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  emit?.({ start: first.indexOf("before"), end: first.indexOf("before") + 6 });
  controller.stop();

  // A shorter reply than where the last one stopped still restarts at the new speed.
  const second = "Short one.\n\nSecond part.";
  runs.push(controller.start("2", second, settings));
  expect(controller.getSnapshot().status).toBe("loading");
  runs.push(controller.setSpeed(1.25));
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2]).toEqual({ text: "Short one.\nSecond part.", speed: 1.25, from: undefined });

  // A jump keeps its place when the speed changes before its speech is ready.
  play(2);
  await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("playing"));
  runs.push(controller.jump("2", second.indexOf("Second")));
  await vi.waitFor(() => expect(calls).toHaveLength(4));
  runs.push(controller.setSpeed(1.5));
  await vi.waitFor(() => expect(calls).toHaveLength(5));
  expect(calls[4]).toEqual({ text: "Second part.", speed: 1.5, from: undefined });
  controller.stop();
  prepared.forEach((_, index) => play(index));
  await Promise.all(runs);
});

it("follows the environment's word timings on the audio clock and estimates them when there are none", async () => {
  vi.useFakeTimers();
  try {
    const requestedLevels: Array<number | undefined> = [];
    let seconds = 0;
    const clock = () => ({ seconds, rate: 2, playing: true });
    const words = [
      { start: 0, end: 3, startSeconds: 0, endSeconds: 1 },
      { start: 4, end: 7, startSeconds: 1, endSeconds: 2 },
    ];
    const provider = createTimedWords({
      text: "one two",
      load: async (_after, levelsAfter) => {
        requestedLevels.push(levelsAfter);
        return { words, done: true };
      },
      clock,
      levels: true,
    });
    const heard: Array<SpokenWord | null> = [];
    provider.subscribe((word) => heard.push(word));
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toEqual([{ start: 0, end: 3 }]);
    seconds = 1;
    // At 2× the next word starts after half a second of wall time, less a little slack.
    await vi.advanceTimersByTimeAsync(469);
    expect(heard).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(heard).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ]);
    // A seek that lands a few milliseconds short of a word, as MP3 seeks do, is on that word.
    seconds = 0.5;
    provider.refresh();
    seconds = 0.98;
    provider.refresh();
    expect(heard.at(-1)).toEqual({ start: 4, end: 7 });
    expect(provider.secondsAt(5)).toBe(1);
    provider.stop();

    // One timing spans unspaced Chinese sentences; seeking into the second reads again instead.
    const cjk = "测试通过了。现在可以合并。";
    const unspaced = createTimedWords({
      text: cjk,
      load: async () => ({
        words: [{ start: 0, end: cjk.length, startSeconds: 0, endSeconds: 3 }],
        done: true,
      }),
      clock,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(unspaced.secondsAt(0)).toBe(0);
    const tapped = readAloudTapAtShown(cjk, cjk, cjk.indexOf("合并"))?.from ?? -1;
    expect(unspaced.secondsAt(tapped)).toBeUndefined();
    unspaced.stop();

    seconds = 2.5;
    const estimated = createTimedWords({
      text: "one two three.",
      load: async (_after, levelsAfter) => {
        requestedLevels.push(levelsAfter);
        return { words: [], done: true, durationSeconds: 3 };
      },
      clock,
    });
    const guessed: Array<SpokenWord | null> = [];
    estimated.subscribe((word) => guessed.push(word));
    await vi.advanceTimersByTimeAsync(0);
    expect(requestedLevels).toEqual([0, undefined]);
    expect(guessed).toEqual([{ start: 8, end: 14 }]);
    // Estimated times only highlight; a seek reads again from the word instead of guessing.
    expect(estimated.secondsAt(4)).toBeUndefined();
    estimated.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("toggles a reply's reading: read, cancel while speech is made, stop, and resume", async () => {
  let made = deferred<void>();
  const play = vi.fn(async () => {});
  const controller = createReadAloudController(async () => {
    await made.promise;
    const finished = deferred<void>();
    return { play, pause: () => {}, stop: () => finished.resolve(), finished: finished.promise };
  });
  const until = (status: string) =>
    new Promise<void>((resolve) => {
      if (controller.getSnapshot().status === status) return resolve();
      const unsubscribe = controller.subscribe(() => {
        if (controller.getSnapshot().status !== status) return;
        unsubscribe();
        resolve();
      });
    });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("read");
  const reading = controller.toggle("1", "reply", settings);
  await until("loading");
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("cancel");
  expect(readAloudButtonAction(controller.getSnapshot(), "2")).toBe("read");
  await controller.toggle("1", "reply", settings);
  expect(controller.getSnapshot().status).toBe("idle");
  made.resolve();
  await reading;
  expect(play).not.toHaveBeenCalled();

  made = deferred<void>();
  made.resolve();
  void controller.toggle("1", "reply", settings);
  await until("playing");
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("stop");
  controller.pause();
  expect(readAloudButtonAction(controller.getSnapshot(), "1")).toBe("resume");
  await controller.toggle("1", "reply", settings);
  expect(controller.getSnapshot().status).toBe("playing");
  await controller.toggle("1", "reply", settings);
  expect(controller.getSnapshot().status).toBe("idle");
});

it("stays silent while held, even for a reply whose formulas were still loading", async () => {
  let math = deferred<(tex: string) => string>();
  const play = vi.fn(async () => {});
  const prepare = vi.fn(async () => {
    const finished = deferred<void>();
    return { play, pause: () => {}, stop: () => finished.resolve(), finished: finished.promise };
  });
  const controller = createReadAloudController(prepare, undefined, () => math.promise);
  const until = (status: string) =>
    new Promise<void>((resolve) => {
      const unsubscribe = controller.subscribe(() => {
        if (controller.getSnapshot().status !== status) return;
        unsubscribe();
        resolve();
      });
    });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const run = controller.start("1", "Formula: $x$.", settings);
  const failedStart = controller.hold();
  const waiting = until("paused");
  math.resolve((tex) => tex);
  await waiting;
  await controller.resume();
  expect(controller.jump("1", 0)).toBeNull();
  expect(controller.getSnapshot().status).toBe("paused");
  expect(play).not.toHaveBeenCalled();

  const playing = until("playing");
  failedStart(true);
  await playing;

  const recorded = controller.hold();
  await controller.toggle("2", "Another reply.", settings);
  expect(controller.getSnapshot()).toMatchObject({ id: "1", status: "paused" });
  expect(prepare).toHaveBeenCalledOnce();
  recorded(false);
  expect(controller.getSnapshot().status).toBe("paused");

  // What the user paused stays paused.
  controller.hold()(true);
  expect(controller.getSnapshot().status).toBe("paused");
  await controller.resume();
  expect(controller.getSnapshot().status).toBe("playing");
  controller.stop();
  await run;

  // A whole recording passes while the formulas load.
  play.mockClear();
  math = deferred();
  const late = controller.start("2", "Formula: $y$.", settings);
  controller.hold()(false);
  const silent = until("paused");
  math.resolve((tex) => tex);
  await silent;
  expect(play).not.toHaveBeenCalled();
  controller.stop();
  await late;
});

it("keeps a completed recording's pause through a later held preparation", async () => {
  const math = deferred<(tex: string) => string>();
  const play = vi.fn(async () => {});
  const controller = createReadAloudController(
    async () => {
      const finished = deferred<void>();
      return { play, pause: () => {}, stop: () => finished.resolve(), finished: finished.promise };
    },
    undefined,
    () => math.promise,
  );
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const paused = deferred<void>();
  const unsubscribe = controller.subscribe(() => {
    if (controller.getSnapshot().status === "paused") paused.resolve();
  });
  const run = controller.start("1", "Formula: $x$.", settings);
  controller.hold()(false);
  const second = controller.hold();
  math.resolve((tex) => tex);
  await paused.promise;

  second(true);
  expect(controller.getSnapshot().status).toBe("paused");
  expect(play).not.toHaveBeenCalled();
  controller.stop();
  await run;
  unsubscribe();
});

it("does not resume a hold-paused reading after an explicit pause", async () => {
  const finished = deferred<void>();
  const play = vi.fn(async () => {});
  const controller = createReadAloudController(async () => ({
    play,
    pause: vi.fn(),
    stop: () => finished.resolve(),
    finished: finished.promise,
  }));
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const playing = deferred<void>();
  const unsubscribe = controller.subscribe(() => {
    if (controller.getSnapshot().status === "playing") playing.resolve();
  });
  const run = controller.start("1", "Reply.", settings);
  await playing.promise;

  const release = controller.hold();
  controller.pause();
  release(true);
  expect(controller.getSnapshot().status).toBe("paused");
  expect(play).toHaveBeenCalledOnce();
  controller.stop();
  await run;
  unsubscribe();
});

it("publishes an idle held state while dictation is preparing", () => {
  const controller = createReadAloudController(async () => {
    const finished = deferred<void>();
    return {
      play: async () => {},
      pause: () => {},
      stop: () => finished.resolve(),
      finished: finished.promise,
    };
  });

  expect(controller.getSnapshot()).toMatchObject({ status: "idle" });
  const release = controller.hold();
  expect(controller.getSnapshot()).toMatchObject({ status: "idle", held: true });
  release(true);
  expect(controller.getSnapshot()).toMatchObject({ status: "idle", held: false });
});

it("keeps reading for the reply's host when a reading jumps to another place", async () => {
  const spoken: string[] = [];
  const controller = createReadAloudController(async (text) => {
    spoken.push(text);
    return {
      play: async () => {},
      pause: () => {},
      stop: () => {},
      finished: new Promise(() => {}),
    };
  });
  const playing = () =>
    new Promise<void>((resolve) => {
      const unsubscribe = controller.subscribe(() => {
        if (controller.getSnapshot().status !== "playing") return;
        unsubscribe();
        resolve();
      });
    });
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const markdown = "Intro.\n\nOpen C:\\work\\a.ts:3 now.";
  void controller.toggle("1", markdown, settings, { windowsDrivePaths: false });
  await playing();
  void controller.jump("1", markdown.indexOf("Open"));
  await playing();
  expect(spoken).toEqual(["Intro.\nOpen C:\\work\\a.ts:3 now.", "Open C:\\work\\a.ts:3 now."]);
  controller.stop();
});

it("scales Apple system speech rates above 1x and detects Apple WebKit user agents", () => {
  expect(appleSystemSpeechRate(0.75)).toBe(0.75);
  expect(appleSystemSpeechRate(1)).toBe(1);
  expect(appleSystemSpeechRate(1.5)).toBeCloseTo(1.1667, 4);
  expect(appleSystemSpeechRate(4)).toBe(2);

  for (const ua of [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  ]) {
    expect(isAppleWebKit(ua)).toBe(true);
  }

  for (const ua of [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) T3Code/0.1.16 Chrome/134.0.6998.179 Electron/35.1.3 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36",
  ]) {
    expect(isAppleWebKit(ua)).toBe(false);
  }
});
