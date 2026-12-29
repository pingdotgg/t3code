import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { studioAppStorage, type StudioAppStorage } from "./studioAppStorage";
import { createStudioFrameSession, type StudioFrameSnapshot } from "./studioFrameSession";

const NONCE = "a1b2c3";

function fakeFrame(storage?: StudioAppStorage) {
  const child = { postMessage: vi.fn() };
  const listeners = new Set<(event: MessageEvent) => void>();
  const view = {
    addEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
      listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
      listeners.delete(listener),
  } as unknown as Window;
  const frame = { contentWindow: child } as unknown as HTMLIFrameElement;
  const snapshots: StudioFrameSnapshot[] = [];
  const session = createStudioFrameSession({
    frame,
    view,
    nonce: NONCE,
    ...(storage ? { storage } : {}),
    events: {},
    onChange: (snapshot) => snapshots.push(snapshot),
  });
  const send = (type: string, detail: Record<string, unknown> = {}, nonce: unknown = NONCE) => {
    for (const listener of Array.from(listeners)) {
      listener({ source: child, data: { type, detail, nonce } } as unknown as MessageEvent);
    }
  };
  const latest = () => snapshots.at(-1)!;
  return { child, session, send, latest, listeners };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createStudioFrameSession", () => {
  it("answers each page's hello with its app's stored preferences and keeps what the page saves", () => {
    const backing = new Map<string, string>();
    const local = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => void backing.set(key, value),
    };
    const photo = studioAppStorage("photocraft", local);
    expect(photo.write({ theme: "dark" })).toBe(true);
    const { child, send } = fakeFrame(photo);

    send("studio:hello");
    expect(child.postMessage).toHaveBeenCalledWith(
      { type: "studio:storage", detail: { items: { theme: "dark" } } },
      "*",
      [],
    );

    send("studio:storage-set", { items: { theme: "light", grid: "on" } });
    expect(photo.read()).toEqual({ theme: "light", grid: "on" });
    // Another app's items are its own, and malformed or oversized writes are refused.
    expect(studioAppStorage("vectorcraft", local).read()).toEqual({});
    send("studio:storage-set", { items: { theme: 1 } });
    send("studio:storage-set", { items: { big: "x".repeat(256 * 1024) } });
    expect(photo.read()).toEqual({ theme: "light", grid: "on" });
  });

  it("hears only messages that carry the frame's nonce", () => {
    const { child, send, latest } = fakeFrame();
    send("studio:hello", {}, null);
    send("studio:ready", {}, "guessed");
    send("studio:ready", {}, null);
    expect(latest().state.ready).toBe(false);
    expect(child.postMessage).not.toHaveBeenCalled();

    send("studio:hello");
    send("studio:ready");
    expect(latest().state.ready).toBe(true);
    expect(child.postMessage).toHaveBeenCalledWith(
      { type: "studio:host", detail: { version: "1", export: true, handoff: true } },
      "*",
      [],
    );
  });

  it("keeps a ready that arrives before the page's load event, on every load", () => {
    const { session, send, latest } = fakeFrame();
    send("studio:hello");
    send("studio:ready");
    session.load();
    expect(latest().state).toMatchObject({ loaded: true, ready: true });

    // The app reloads itself: the new page says hello, is ready, and only then fires load.
    const before = latest().connection;
    send("studio:hello");
    expect(latest().state.ready).toBe(false);
    expect(latest().connection).not.toBe(before);
    send("studio:ready");
    session.load();
    expect(latest().state).toMatchObject({ loaded: true, ready: true });
  });

  it("drops the app's state when a page loads without saying hello", () => {
    const { session, send, latest } = fakeFrame();
    send("studio:hello");
    send("studio:ready");
    session.load();
    const before = latest().connection;

    // The frame navigated to a page without the relay.
    session.load();
    expect(latest().state.ready).toBe(false);
    expect(latest().connection).not.toBe(before);
  });

  it("lets no settle timer of an earlier page mark the next one", () => {
    vi.useFakeTimers();
    const { session, send, latest, listeners } = fakeFrame();
    send("studio:hello");
    send("studio:api", { available: true });
    send("studio:hello");
    vi.advanceTimersByTime(10_000);
    expect(latest().state.filesSettled).toBe(false);

    send("studio:api", { available: true });
    vi.advanceTimersByTime(10_000);
    expect(latest().state.filesSettled).toBe(true);

    send("studio:hello");
    send("studio:api", { available: true });
    session.dispose();
    vi.advanceTimersByTime(10_000);
    expect(latest().state.filesSettled).toBe(false);
    expect(listeners.size).toBe(0);
  });
});
