import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  impactAsync: vi.fn(),
  selectionAsync: vi.fn(),
  setStringAsync: vi.fn(),
}));

vi.mock("expo-clipboard", () => ({
  setStringAsync: mocks.setStringAsync,
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: {
    Light: "light",
  },
  impactAsync: mocks.impactAsync,
  selectionAsync: mocks.selectionAsync,
}));

import { subscribeClipboardWriteStart } from "./clipboardWriteObserver";
import { copyTextWithHaptic, tryCopyTextWithHaptic } from "./copyTextWithHaptic";

describe("copyTextWithHaptic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.setStringAsync.mockReturnValue(new Promise<void>(() => undefined));
    mocks.impactAsync.mockResolvedValue(undefined);
    mocks.selectionAsync.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("waits for the clipboard write before triggering haptic feedback", async () => {
    let resolveCopy!: () => void;
    mocks.setStringAsync.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveCopy = resolve;
      }),
    );

    copyTextWithHaptic("trace-123");

    expect(mocks.setStringAsync).toHaveBeenCalledWith("trace-123");
    expect(mocks.impactAsync).not.toHaveBeenCalled();

    resolveCopy();
    await Promise.resolve();
    expect(mocks.impactAsync).toHaveBeenCalledWith("light");
  });

  it("preserves selection feedback for thread work rows", async () => {
    mocks.setStringAsync.mockResolvedValueOnce(undefined);

    await tryCopyTextWithHaptic("work output", {
      target: "thread-work-row",
      feedback: "selection",
    });

    expect(mocks.setStringAsync).toHaveBeenCalledWith("work output");
    expect(mocks.selectionAsync).toHaveBeenCalledOnce();
    expect(mocks.impactAsync).not.toHaveBeenCalled();
  });

  it("reports whether the clipboard write succeeded", async () => {
    mocks.setStringAsync.mockResolvedValueOnce(undefined);

    await expect(tryCopyTextWithHaptic("thread-123")).resolves.toBe(true);
  });

  it("returns false when the clipboard write fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.setStringAsync.mockRejectedValueOnce(new Error("native clipboard failure"));

    await expect(tryCopyTextWithHaptic("thread-123")).resolves.toBe(false);
  });

  it("skips haptic feedback when clipboard write fails and logs without clipboard contents", async () => {
    const content = "https://accounts.google.com/auth?state=private-state&code=private-code";
    const clipboardCause = new Error(`Cannot copy ${content}`);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.setStringAsync.mockRejectedValueOnce(clipboardCause);

    const copied = await tryCopyTextWithHaptic(content, { target: "provider-sign-in-link" });

    expect(copied).toBe(false);
    expect(mocks.impactAsync).not.toHaveBeenCalled();
    expect(mocks.selectionAsync).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to copy provider-sign-in-link to the clipboard.",
      expect.objectContaining({
        _tag: "CopyTextClipboardWriteError",
        target: "provider-sign-in-link",
      }),
    );
    const diagnostics = JSON.stringify(consoleError.mock.calls);
    expect(diagnostics).not.toContain("private-state");
    expect(diagnostics).not.toContain("private-code");
    expect(diagnostics).not.toContain("cause");
  });

  it("reports structured haptic failures after clipboard copy without including clipboard contents", async () => {
    const content = "https://accounts.google.com/auth?state=private-state&code=private-code";
    const hapticCause = new Error(`Native failure for ${content}`);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.setStringAsync.mockResolvedValueOnce(undefined);
    mocks.impactAsync.mockRejectedValueOnce(hapticCause);

    const copied = await tryCopyTextWithHaptic(content, { target: "provider-sign-in-link" });

    expect(copied).toBe(true);
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to trigger light-impact haptic feedback after copying provider-sign-in-link.",
      expect.objectContaining({ _tag: "CopyTextHapticFeedbackError", feedback: "light-impact" }),
    );
    const diagnostics = JSON.stringify(consoleError.mock.calls);
    expect(diagnostics).not.toContain("private-state");
    expect(diagnostics).not.toContain("private-code");
    expect(diagnostics).not.toContain("cause");
  });

  it("notifies clipboard-write observers before writing so pending async copies cancel", async () => {
    const events: string[] = [];
    mocks.setStringAsync.mockImplementationOnce(async (value: string) => {
      events.push(`clipboard:${value}`);
    });
    const unsubscribe = subscribeClipboardWriteStart(() => {
      events.push("cancel-pending");
    });
    try {
      const copied = await tryCopyTextWithHaptic("https://example.com/link");
      expect(copied).toBe(true);
      expect(events).toEqual(["cancel-pending", "clipboard:https://example.com/link"]);
    } finally {
      unsubscribe();
    }
  });
});
