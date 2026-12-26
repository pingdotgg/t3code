import { ANDROID_CLIPBOARD_MAX_CHARS } from "@t3tools/client-runtime/file-preview";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  getStringAsync: vi.fn(),
  impactAsync: vi.fn(),
  platform: { OS: "ios" as "ios" | "android" },
  selectionAsync: vi.fn(),
  setStringAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: mocks.platform,
}));

vi.mock("expo-clipboard", () => ({
  getStringAsync: mocks.getStringAsync,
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
import { tryCopyTextWithHaptic } from "./copyTextWithHaptic";

describe("copyTextWithHaptic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.platform.OS = "ios";
    mocks.setStringAsync.mockReturnValue(new Promise<void>(() => undefined));
    mocks.impactAsync.mockResolvedValue(undefined);
    mocks.selectionAsync.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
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

  it("refuses text past the Android clipboard budget instead of writing a cut-off copy", async () => {
    const text = "a".repeat(ANDROID_CLIPBOARD_MAX_CHARS + 1);
    const observer = vi.fn();
    const unsubscribe = subscribeClipboardWriteStart(observer);
    mocks.setStringAsync.mockResolvedValue(undefined);

    try {
      await expect(tryCopyTextWithHaptic(text)).resolves.toBe(true);
      mocks.platform.OS = "android";
      await expect(tryCopyTextWithHaptic(text)).resolves.toBe(false);

      expect(mocks.setStringAsync).toHaveBeenCalledTimes(1);
      expect(mocks.impactAsync).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("fails a verified Android copy when the clipboard kept only part of the text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const text = "first line\n".repeat(6000);
    mocks.platform.OS = "android";
    mocks.setStringAsync.mockResolvedValue(undefined);
    mocks.getStringAsync.mockResolvedValue(text.slice(0, 20000));

    await expect(tryCopyTextWithHaptic(text, { verify: true })).resolves.toBe(false);
    expect(mocks.impactAsync).not.toHaveBeenCalled();

    mocks.getStringAsync.mockResolvedValue(text);
    await expect(tryCopyTextWithHaptic(text, { verify: true })).resolves.toBe(true);
    expect(mocks.impactAsync).toHaveBeenCalledTimes(1);
  });
});
