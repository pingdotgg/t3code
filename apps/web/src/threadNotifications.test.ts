import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const audio = { state: "running", sounds: [] as { onended: (() => void) | null }[] };

class FakeAudioContext {
  destination = {};
  get state() {
    return audio.state;
  }
  resume() {
    audio.state = "running";
    return Promise.resolve();
  }
  suspend() {
    audio.state = "suspended";
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({});
  }
  createBufferSource() {
    return {
      buffer: null,
      onended: null,
      connect() {},
      start() {
        audio.sounds.push(this);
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
  audio.state = "suspended";
  audio.sounds = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("OfflineAudioContext", FakeAudioContext);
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
    expect(audio.sounds).toHaveLength(2);
  });

  it("releases desktop audio after the last chime and plays the next alert without a gesture", async () => {
    vi.stubGlobal("window", { desktopBridge: {} });
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    audio.sounds[0]?.onended?.();
    expect(audio.state).toBe("running");
    audio.sounds[1]?.onended?.();
    expect(audio.state).toBe("suspended");
    unlockNotificationAudio();
    expect(audio.state).toBe("suspended");
    await playNotificationSound("completion", () => true);
    expect(audio.sounds).toHaveLength(3);
    expect(audio.state).toBe("running");
  });

  it("releases desktop audio when sounds are turned off while it resumes", async () => {
    vi.stubGlobal("window", { desktopBridge: {} });
    const { playNotificationSound } = await loadUnlocked();
    let enabled = true;
    const shouldPlay = () => {
      const result = enabled;
      if (audio.state === "suspended") enabled = false;
      return result;
    };
    await playNotificationSound("completion", shouldPlay);
    expect(audio.sounds).toHaveLength(0);
    expect(audio.state).toBe("suspended");
  });
});
