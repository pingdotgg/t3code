import { afterEach, assert, it, vi } from "@effect/vitest";

import { audioPlayback, systemPlayback } from "./playback.ts";

/** A media element as browsers load one: a new source resets the rate to its default. */
class FakeAudio extends EventTarget {
  static last: FakeAudio | null = null;
  crossOrigin: string | null = null;
  defaultPlaybackRate = 1;
  playbackRate = 1;
  currentTime = 0;
  paused = true;
  seekable = { length: 0, start: () => 0, end: () => 0 };
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  #src = "";
  constructor() {
    super();
    FakeAudio.last = this;
  }
  get src() {
    return this.#src;
  }
  set src(value: string) {
    this.#src = value;
    this.playbackRate = this.defaultPlaybackRate;
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute() {}
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps the chosen speed when a seek opens the audio again, as apps/web (#50240)", () => {
  vi.stubGlobal("Audio", FakeAudio);
  const playback = audioPlayback(
    {
      url: "https://env.test/audio?token=t",
      rate: (speed) => speed,
      urlAt: (seconds) => `https://env.test/audio?token=t&at=${seconds}`,
      timedWords: () => ({
        subscribe: () => () => {},
        refresh: () => {},
        followLevels: () => () => {},
        secondsAt: () => 30,
        stop: () => {},
      }),
    },
    1,
  );
  const audio = FakeAudio.last;
  assert.isNotNull(audio);
  playback.words?.(() => {});
  playback.setSpeed?.(1.5);
  // Past what the live stream can seek: the environment opens the audio there instead.
  assert.isTrue(playback.seek?.(120));
  assert.strictEqual(audio?.src, "https://env.test/audio?token=t&at=30");
  assert.strictEqual(audio?.playbackRate, 1.5);
});

class FakeUtterance {
  static spoken: FakeUtterance[] = [];
  rate = 1;
  lang = "";
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onboundary: ((event: { name: string; charIndex: number }) => void) | null = null;
  constructor(readonly text: string) {}
}

it("a system voice that reports no words keeps its place for a speed change, as apps/web (#65325)", async () => {
  FakeUtterance.spoken = [];
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  const speechSynthesis = {
    getVoices: () => [{ voiceURI: "quiet-voice" }],
    speak: (utterance: FakeUtterance) => FakeUtterance.spoken.push(utterance),
    resume: () => {},
    pause: () => {},
    cancel: () => {},
  };
  vi.stubGlobal("speechSynthesis", speechSynthesis);
  vi.stubGlobal("window", { speechSynthesis });
  vi.stubGlobal("navigator", { userAgent: "Chrome" });
  const playback = await systemPlayback("First sentence. Second one.", "quiet-voice", 1, "auto");
  await playback.play();
  // Read a sentence at a time, the end of each says how far it got.
  FakeUtterance.spoken[0]?.onend?.();
  assert.strictEqual(playback.position?.(), "First sentence. ".length);
  playback.stop();
});

it("the first press reads with the chosen system voice once the browser loads its voices, as apps/web (#67259)", async () => {
  FakeUtterance.spoken = [];
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  const chosen = { voiceURI: "chosen-voice" };
  let voices: Array<typeof chosen> = [];
  const listeners = new Set<() => void>();
  const speechSynthesis = {
    getVoices: () => voices,
    addEventListener: (_: "voiceschanged", listener: () => void) => listeners.add(listener),
    removeEventListener: (_: "voiceschanged", listener: () => void) => listeners.delete(listener),
    speak: (utterance: FakeUtterance) => FakeUtterance.spoken.push(utterance),
    resume: () => {},
    pause: () => {},
    cancel: () => {},
  };
  vi.stubGlobal("speechSynthesis", speechSynthesis);
  vi.stubGlobal("window", { speechSynthesis });
  vi.stubGlobal("navigator", { userAgent: "Chrome" });
  // Chromium reports no voices until it has loaded them.
  const started = systemPlayback("Hello.", "chosen-voice", 1, "auto");
  voices = [chosen];
  for (const listener of listeners) listener();
  const playback = await started;
  await playback.play();
  assert.strictEqual(FakeUtterance.spoken[0]?.voice, chosen);
  assert.strictEqual(listeners.size, 0);
  playback.stop();
});

it("on Linux a paused system voice cancels, and play reads again from where it was, as apps/web", async () => {
  FakeUtterance.spoken = [];
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  const calls: Array<string> = [];
  const speechSynthesis = {
    getVoices: () => [],
    speak: (utterance: FakeUtterance) => FakeUtterance.spoken.push(utterance),
    resume: () => calls.push("resume"),
    pause: () => calls.push("pause"),
    cancel: () => calls.push("cancel"),
  };
  vi.stubGlobal("speechSynthesis", speechSynthesis);
  vi.stubGlobal("window", { speechSynthesis });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome" });
  const playback = await systemPlayback("First sentence. Second one.", "", 1, "auto");
  await playback.play();
  FakeUtterance.spoken[0]?.onend?.();
  playback.pause();
  assert.include(calls, "cancel");
  assert.notInclude(calls, "pause");
  const before = FakeUtterance.spoken.length;
  await playback.play();
  assert.isAbove(FakeUtterance.spoken.length, before);
  assert.strictEqual(FakeUtterance.spoken.at(-1)?.text.trim(), "Second one.");
  playback.stop();
});
