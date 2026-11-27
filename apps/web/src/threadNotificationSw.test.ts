// @effect-diagnostics nodeBuiltinImport:off - loads the static public Service Worker script directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

const SW_SCRIPT_PATH = NodePath.resolve(import.meta.dirname, "../public/thread-notification-sw.js");

interface FakeWindowClient {
  readonly url: string;
  readonly focused?: boolean;
  readonly focus: ReturnType<typeof vi.fn>;
  readonly postMessage: ReturnType<typeof vi.fn>;
}

function loadServiceWorker(options?: {
  readonly origin?: string;
  readonly clients?: ReadonlyArray<FakeWindowClient>;
}) {
  const source = NodeFS.readFileSync(SW_SCRIPT_PATH, "utf8");
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const skipWaiting = vi.fn(() => Promise.resolve());
  const claim = vi.fn(() => Promise.resolve());
  const matchAll = vi.fn(async () => [...(options?.clients ?? [])]);
  const openWindow = vi.fn(async (_url: string) => null);
  const selfScope = {
    location: { origin: options?.origin ?? "https://app.t3.codes" },
    skipWaiting,
    clients: { claim, matchAll, openWindow },
    addEventListener: vi.fn((type: string, listener: (event: unknown) => void) => {
      const existing = listeners.get(type) ?? [];
      existing.push(listener);
      listeners.set(type, existing);
    }),
  };

  NodeVM.runInNewContext(source, {
    self: selfScope,
    URL,
    Promise,
  });

  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const pending: Array<Promise<unknown>> = [];
    const extendableEvent = {
      ...event,
      waitUntil: vi.fn((promise: Promise<unknown>) => {
        pending.push(Promise.resolve(promise));
      }),
    };
    for (const listener of listeners.get(type) ?? []) {
      listener(extendableEvent);
    }
    await Promise.all(pending);
    return extendableEvent;
  };

  return { listeners, skipWaiting, claim, matchAll, openWindow, dispatch };
}

function makeClient(
  url: string,
  overrides?: { readonly focused?: boolean; readonly rejectFocus?: boolean },
): FakeWindowClient {
  return {
    url,
    ...(overrides?.focused !== undefined ? { focused: overrides.focused } : {}),
    focus: overrides?.rejectFocus
      ? vi.fn(async () => {
          throw new Error("focus denied");
        })
      : vi.fn(async () => undefined),
    postMessage: vi.fn(),
  };
}

describe("thread-notification-sw.js", () => {
  it("registers install, activate, and notificationclick without any fetch handler", async () => {
    const sw = loadServiceWorker();

    expect(sw.listeners.has("install")).toBe(true);
    expect(sw.listeners.has("activate")).toBe(true);
    expect(sw.listeners.has("notificationclick")).toBe(true);
    expect(sw.listeners.has("fetch")).toBe(false);

    await sw.dispatch("install", {});
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);

    const activateEvent = await sw.dispatch("activate", {});
    expect(activateEvent.waitUntil).toHaveBeenCalledTimes(1);
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it.each(["", "open-thread"] as const)(
    "focuses a matching same-origin window and posts activation on notificationclick (action: %j)",
    async (action) => {
      const crossOrigin = makeClient("https://evil.example/other", { focused: true });
      const unfocusedSameOrigin = makeClient("https://app.t3.codes/one/old", { focused: false });
      const focusedSameOrigin = makeClient("https://app.t3.codes/one/current", { focused: true });
      const sw = loadServiceWorker({
        clients: [crossOrigin, unfocusedSameOrigin, focusedSameOrigin],
      });
      const close = vi.fn();

      await sw.dispatch("notificationclick", {
        action,
        notification: {
          close,
          data: {
            environmentId: "env-1",
            threadId: "thread-2",
            url: "/env-1/thread-2",
          },
        },
      });

      expect(close).toHaveBeenCalledTimes(1);
      expect(sw.matchAll).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true });
      expect(crossOrigin.focus).not.toHaveBeenCalled();
      expect(crossOrigin.postMessage).not.toHaveBeenCalled();
      expect(unfocusedSameOrigin.focus).not.toHaveBeenCalled();
      expect(focusedSameOrigin.focus).toHaveBeenCalledTimes(1);
      expect(focusedSameOrigin.postMessage).toHaveBeenCalledWith({
        type: "t3:thread-notification-activate",
        environmentId: "env-1",
        threadId: "thread-2",
      });
      expect(sw.openWindow).not.toHaveBeenCalled();
    },
  );

  it("still posts activation when focusing the matched client rejects", async () => {
    const client = makeClient("https://app.t3.codes/", { rejectFocus: true });
    const sw = loadServiceWorker({ clients: [client] });
    const close = vi.fn();

    await sw.dispatch("notificationclick", {
      action: "open-thread",
      notification: {
        close,
        data: { environmentId: "env-1", threadId: "thread-9", url: "/env-1/thread-9" },
      },
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(client.focus).toHaveBeenCalledTimes(1);
    expect(client.postMessage).toHaveBeenCalledWith({
      type: "t3:thread-notification-activate",
      environmentId: "env-1",
      threadId: "thread-9",
    });
  });

  it("opens a safe relative app URL when no same-origin window client exists", async () => {
    const crossOrigin = makeClient("https://other.example/");
    const sw = loadServiceWorker({ clients: [crossOrigin] });
    const close = vi.fn();

    await sw.dispatch("notificationclick", {
      action: "",
      notification: {
        close,
        data: {
          environmentId: "env-1",
          threadId: "thread-3",
          url: "/env-1/thread-3",
        },
      },
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(sw.openWindow).toHaveBeenCalledWith("/env-1/thread-3");
  });

  it.each([
    "https://evil.com/phish",
    "//evil.com/phish",
    "/\\evil.com/phish",
    "javascript:alert(1)",
    "",
  ])(
    "rejects unsafe fallback URL %j when no same-origin window client exists",
    async (unsafeUrl) => {
      const sw = loadServiceWorker({ clients: [] });
      const close = vi.fn();

      await sw.dispatch("notificationclick", {
        action: "open-thread",
        notification: {
          close,
          data: {
            environmentId: "env-1",
            threadId: "thread-3",
            url: unsafeUrl,
          },
        },
      });

      expect(close).toHaveBeenCalledTimes(1);
      expect(sw.openWindow).not.toHaveBeenCalled();
    },
  );

  it("does not post invalid activation payloads when notification data is incomplete", async () => {
    const client = makeClient("https://app.t3.codes/");
    const sw = loadServiceWorker({ clients: [client] });
    const close = vi.fn();

    await sw.dispatch("notificationclick", {
      action: "",
      notification: {
        close,
        data: { environmentId: "env-1", threadId: "" },
      },
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(client.focus).toHaveBeenCalledTimes(1);
    expect(client.postMessage).not.toHaveBeenCalled();
  });

  it("leaves notificationclose passive without focusing, opening, or messaging any client", async () => {
    const client = makeClient("https://app.t3.codes/");
    const sw = loadServiceWorker({ clients: [client] });

    await sw.dispatch("notificationclose", {
      notification: {
        close: vi.fn(),
        data: { environmentId: "env-1", threadId: "thread-1", url: "/env-1/thread-1" },
      },
    });

    expect(sw.matchAll).not.toHaveBeenCalled();
    expect(client.focus).not.toHaveBeenCalled();
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });
});
