import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = {
  currentTime: 0,
  started: 0,
  suspended: 0,
  endPlayback: [] as Array<() => void>,
};

class FakeAudioContext {
  state: AudioContextState = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    this.state = "running";
    return Promise.resolve();
  }
  suspend() {
    audio.suspended += 1;
    this.state = "suspended";
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    const source = {
      buffer: null,
      onended: null as (() => void) | null,
      connect() {},
      addEventListener(type: string, listener: () => void) {
        if (type === "ended") audio.endPlayback.push(listener);
      },
      start() {
        audio.started += 1;
        audio.endPlayback.push(() => source.onended?.());
      },
    };
    return source;
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  audio.suspended = 0;
  audio.endPlayback = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });

  it("releases the audio output once a sound finishes and still plays the next alert", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    for (const end of audio.endPlayback.splice(0)) end();
    expect(audio.suspended).toBe(1);

    audio.currentTime = SOUND_SECONDS * 2;
    await playNotificationSound("completion", () => true);
    expect(audio.started).toBe(2);
  });
});
