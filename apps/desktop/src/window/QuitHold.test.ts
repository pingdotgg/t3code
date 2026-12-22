import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  makeQuitShortcutHandler,
  QUIT_DOUBLE_PRESS_MS,
  QUIT_HOLD_DURATION_MS,
} from "./QuitHold.ts";
import type { QuitHoldKeyInput } from "./QuitHold.ts";
import type { QuitConfirmationMode, QuitShortcutHintEvent } from "@t3tools/contracts";

const DOUBLE_CLICK_DOWN = { state: "down", mode: "double-click" } as const;
const UP = { state: "up" } as const;

function makeInput(overrides: Partial<QuitHoldKeyInput>): QuitHoldKeyInput {
  return {
    type: "keyDown",
    key: "q",
    code: "KeyQ",
    meta: true,
    control: false,
    alt: false,
    shift: false,
    isAutoRepeat: false,
    ...overrides,
  };
}

function makeHarness(options?: {
  mode?: QuitConfirmationMode;
  platform?: NodeJS.Platform;
  getMode?: () => Promise<QuitConfirmationMode>;
}) {
  const notifications: Array<QuitShortcutHintEvent> = [];
  const concealWindow = vi.fn();
  const quit = vi.fn();
  // The system sees every press and release, including the keyUps macOS never sends the app.
  const keyboard = { down: false, releases: 0 };
  const releaseUnseen = () => {
    keyboard.down = false;
    keyboard.releases += 1;
  };
  const handler = makeQuitShortcutHandler({
    platform: options?.platform ?? "darwin",
    getMode: options?.getMode ?? (() => Promise.resolve(options?.mode ?? "hold")),
    watchKeyHold: () => {
      const { releases } = keyboard;
      return () => keyboard.down && keyboard.releases === releases;
    },
    notify: (event) => notifications.push(event),
    concealWindow,
    quit,
  });
  const preventDefault = vi.fn();
  const send = async (input: QuitHoldKeyInput) => {
    if (input.code === "KeyQ") {
      if (input.type === "keyDown") keyboard.down = true;
      else releaseUnseen();
    }
    handler({ preventDefault }, input);
    await Promise.resolve();
    await Promise.resolve();
  };
  const holdFor = async (
    durationMs: number,
    repeatOverrides: Partial<QuitHoldKeyInput> = {},
    intervalMs = 100,
  ) => {
    for (let elapsed = 0; elapsed < durationMs; elapsed += intervalMs) {
      vi.advanceTimersByTime(intervalMs);
      await send(makeInput({ isAutoRepeat: true, ...repeatOverrides }));
    }
  };
  return { notifications, concealWindow, quit, preventDefault, send, holdFor, releaseUnseen };
}

describe("makeQuitShortcutHandler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not count unrelated presses as a double press after a clock correction", async () => {
    const harness = makeHarness({ mode: "double-click" });
    vi.setSystemTime(120_000);
    await harness.send(makeInput({}));
    await harness.send(makeInput({ type: "keyUp" }));
    vi.advanceTimersByTime(QUIT_DOUBLE_PRESS_MS + 100);
    vi.setSystemTime(60_000);
    await harness.send(makeInput({}));
    expect(harness.quit).not.toHaveBeenCalled();

    await harness.send(makeInput({ type: "keyUp" }));
    vi.advanceTimersByTime(100);
    await harness.send(makeInput({}));
    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it("honors direct mode when the key is released before its mode read settles", async () => {
    let resolveMode: ((mode: QuitConfirmationMode) => void) | undefined;
    const harness = makeHarness({
      getMode: () =>
        new Promise((resolve) => {
          resolveMode = resolve;
        }),
    });
    await harness.send(makeInput({}));
    await harness.send(makeInput({ type: "keyUp" }));

    resolveMode?.("direct");
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.quit).toHaveBeenCalledTimes(1);
    expect(harness.notifications).toEqual([]);
  });

  it("does not arm hold mode after a released key's mode read settles", async () => {
    let resolveMode: ((mode: QuitConfirmationMode) => void) | undefined;
    const harness = makeHarness({
      getMode: () =>
        new Promise((resolve) => {
          resolveMode = resolve;
        }),
    });
    await harness.send(makeInput({}));
    await harness.send(makeInput({ type: "keyUp" }));

    resolveMode?.("hold");
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.quit).not.toHaveBeenCalled();
    expect(harness.notifications).toEqual([]);
  });

  it("does not quit on a quick second press in hold mode", async () => {
    const harness = makeHarness({ mode: "hold" });
    await harness.send(makeInput({}));
    await harness.send(makeInput({ type: "keyUp" }));
    vi.advanceTimersByTime(QUIT_DOUBLE_PRESS_MS - 100);
    await harness.send(makeInput({}));
    await harness.send(makeInput({ type: "keyUp" }));

    expect(harness.quit).not.toHaveBeenCalled();
  });

  it("quits after a full hold when macOS sends no key repeats", async () => {
    const harness = makeHarness({ mode: "hold" });
    await harness.send(makeInput({}));
    await vi.advanceTimersByTimeAsync(QUIT_HOLD_DURATION_MS * 3);
    await harness.send(makeInput({ type: "keyUp" }));
    await harness.send(makeInput({ type: "keyUp", key: "Meta", code: "MetaLeft", meta: false }));
    await vi.advanceTimersByTimeAsync(QUIT_HOLD_DURATION_MS);

    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it("quits after a full hold when macOS does not flag the key repeats", async () => {
    const harness = makeHarness({ mode: "hold" });
    await harness.send(makeInput({}));
    await harness.holdFor(QUIT_HOLD_DURATION_MS + 200, { isAutoRepeat: false });
    await harness.send(makeInput({ type: "keyUp" }));

    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it("does not quit after quick presses whose releases macOS drops", async () => {
    const harness = makeHarness({ mode: "hold" });
    for (let press = 0; press < 20; press += 1) {
      await harness.send(makeInput({}));
      await vi.advanceTimersByTimeAsync(50);
      harness.releaseUnseen();
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(QUIT_HOLD_DURATION_MS * 3);

    expect(harness.concealWindow).not.toHaveBeenCalled();
    expect(harness.quit).not.toHaveBeenCalled();
  });

  it("quits immediately on a quick second press in double-click mode", async () => {
    const harness = makeHarness({ mode: "double-click" });
    await harness.send(makeInput({}));
    await harness.send(makeInput({ type: "keyUp" }));
    vi.advanceTimersByTime(QUIT_DOUBLE_PRESS_MS - 100);
    await harness.send(makeInput({}));

    expect(harness.quit).toHaveBeenCalledTimes(1);
    expect(harness.notifications).toEqual([
      { state: "down", mode: "double-click" },
      { state: "up" },
    ]);
  });

  it.each(["direct", "double-click"] as const)(
    "quits on a quick second press once a pending %s mode read resolves",
    async (mode) => {
      const resolvers: Array<(mode: QuitConfirmationMode) => void> = [];
      const harness = makeHarness({
        getMode: () => new Promise((resolve) => resolvers.push(resolve)),
      });
      await harness.send(makeInput({}));
      await harness.send(makeInput({ type: "keyUp" }));
      vi.advanceTimersByTime(QUIT_DOUBLE_PRESS_MS - 100);
      await harness.send(makeInput({}));
      await harness.send(makeInput({ type: "keyUp" }));

      expect(harness.quit).not.toHaveBeenCalled();

      resolvers[0]?.(mode);
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.quit).not.toHaveBeenCalled();

      resolvers[1]?.(mode);
      await Promise.resolve();
      await Promise.resolve();

      expect(harness.quit).toHaveBeenCalledTimes(1);
      expect(harness.notifications).toEqual([]);
    },
  );

  it("discards a stale mode resolution from a superseded press", async () => {
    const resolvers: Array<(mode: QuitConfirmationMode) => void> = [];
    const harness = makeHarness({
      getMode: () => new Promise((resolve) => resolvers.push(resolve)),
    });
    await harness.send(makeInput({}));
    await harness.send(makeInput({ type: "keyUp" }));
    vi.advanceTimersByTime(QUIT_DOUBLE_PRESS_MS + 100);
    await harness.send(makeInput({}));
    expect(resolvers).toHaveLength(2);

    resolvers[0]?.("direct");
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.quit).not.toHaveBeenCalled();

    resolvers[1]?.("hold");
    await harness.holdFor(QUIT_HOLD_DURATION_MS + 200);
    await harness.send(makeInput({ type: "keyUp" }));
    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it("does not count an interrupted press toward a double press", async () => {
    const harness = makeHarness({ mode: "double-click" });
    await harness.send(makeInput({}));
    await harness.send(makeInput({ shift: true }));
    await harness.send(makeInput({}));
    expect(harness.quit).not.toHaveBeenCalled();
    expect(harness.notifications).toEqual([DOUBLE_CLICK_DOWN, UP, DOUBLE_CLICK_DOWN]);
  });

  it.each([
    ["й", "KeyQ", true],
    ["q", "KeyA", true],
    ["a", "KeyQ", false],
    ["'", "KeyQ", false],
  ] as const)(
    "holds Ctrl+%s (%s) by its layout letter, then its physical key",
    async (key, code, holds) => {
      const harness = makeHarness({ platform: "linux" });
      await harness.send(makeInput({ key, code, meta: false, control: true }));

      expect(harness.preventDefault).toHaveBeenCalledTimes(holds ? 1 : 0);
      expect(harness.notifications).toEqual(holds ? [{ state: "down", mode: "hold" }] : []);
    },
  );

  it.each(["darwin", "linux"] as const)(
    "ignores %s quit chords when the other primary modifier is held",
    async (platform) => {
      const harness = makeHarness({ platform, mode: "direct" });
      await harness.send(makeInput({ meta: true, control: true }));

      expect(harness.preventDefault).not.toHaveBeenCalled();
      expect(harness.quit).not.toHaveBeenCalled();
      expect(harness.notifications).toEqual([]);
    },
  );
});
