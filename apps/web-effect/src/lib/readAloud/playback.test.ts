import { afterEach, assert, it, vi } from "@effect/vitest";

import { audioPlayback } from "./playback.ts";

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
