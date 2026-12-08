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

describe("setNotificationBadge", () => {
  it("replaces and restores all icon links when toggling the browser badge", async () => {
    const headChildren: Array<{
      rel: string;
      href: string;
      type: string;
      sizes: { value: string };
      remove: () => void;
    }> = [];
    const makeLink = (href: string, type = "", sizes = "") => {
      const link = {
        rel: "icon",
        href,
        type,
        sizes: { value: sizes },
        remove() {
          const index = headChildren.indexOf(link);
          if (index >= 0) headChildren.splice(index, 1);
        },
      };
      return link;
    };
    const ico = makeLink("/favicon.ico", "", "48x48");
    const png32 = makeLink("/favicon-32x32.png", "image/png", "32x32");
    const png16 = makeLink("/favicon-16x16.png", "image/png", "16x16");
    headChildren.push(ico, png32, png16);

    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {
      head: {
        append(node: (typeof headChildren)[number]) {
          headChildren.push(node);
        },
      },
      querySelector(selector: string) {
        return selector === 'link[rel="icon"]' ? (headChildren[0] ?? null) : null;
      },
      querySelectorAll(selector: string) {
        return selector === 'link[rel="icon"]' ? [...headChildren] : [];
      },
      createElement(tag: string) {
        if (tag === "canvas") {
          return {
            width: 0,
            height: 0,
            getContext: () => ({
              fillStyle: "",
              font: "",
              textAlign: "",
              textBaseline: "",
              beginPath() {},
              arc() {},
              fill() {},
              fillText() {},
            }),
            toDataURL: () => "data:image/png;base64,badge",
          };
        }
        return makeLink("");
      },
    });

    const { setNotificationBadge } = await import("./threadNotifications");
    setNotificationBadge(2);
    expect(headChildren).toHaveLength(1);
    expect(headChildren[0]?.href).toBe("data:image/png;base64,badge");

    setNotificationBadge(0);
    expect(headChildren).toEqual([ico, png32, png16]);
  });
});
