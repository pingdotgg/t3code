import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = { currentTime: 0, started: 0 };

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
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
});

describe("resetThreadBadge", () => {
  it("drops the thread count without sending, so unread Messaging alone is shown next", async () => {
    const setNotificationBadge = vi.fn(async () => undefined);
    vi.stubGlobal("window", {
      desktopBridge: { getClientPlatform: () => "darwin", setNotificationBadge },
    });
    const notifications = await import("./threadNotifications");
    notifications.setNotificationBadge(2);
    notifications.setNotificationBadge(3, "messaging");
    expect(setNotificationBadge).toHaveBeenLastCalledWith({ count: 5, image: null });
    setNotificationBadge.mockClear();
    notifications.resetThreadBadge();
    expect(setNotificationBadge).not.toHaveBeenCalled();
    notifications.setNotificationBadge(4, "messaging");
    expect(setNotificationBadge).toHaveBeenCalledExactlyOnceWith({ count: 4, image: null });
  });
});
