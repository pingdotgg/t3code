import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  impactAsync: vi.fn(),
  platform: { OS: "ios" },
  selectionAsync: vi.fn(),
  setStringAsync: vi.fn(),
}));

vi.mock("expo-clipboard", () => ({
  setStringAsync: mocks.setStringAsync,
}));

vi.mock("react-native", () => ({ Platform: mocks.platform }));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: {
    Light: "light",
  },
  impactAsync: mocks.impactAsync,
  selectionAsync: mocks.selectionAsync,
}));

import { ANDROID_CLIPBOARD_MAX_CHARS } from "@t3tools/client-runtime/media-actions";

import { tryCopyTextWithHaptic } from "./copyTextWithHaptic";

describe("copyTextWithHaptic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.platform.OS = "ios";
    mocks.setStringAsync.mockResolvedValue(undefined);
    mocks.impactAsync.mockResolvedValue(undefined);
    mocks.selectionAsync.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports a failed copy without haptics or clipboard contents in the log", async () => {
    const content = "https://accounts.google.com/auth?state=private-state&code=private-code";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.setStringAsync.mockRejectedValueOnce(new Error(`Cannot copy ${content}`));

    await expect(tryCopyTextWithHaptic(content, { target: "provider-sign-in-link" })).resolves.toBe(
      false,
    );

    expect(mocks.impactAsync).not.toHaveBeenCalled();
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

  it("logs a haptic failure after a successful copy without clipboard contents", async () => {
    const content = "private-code";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.impactAsync.mockRejectedValueOnce(new Error(`Native failure for ${content}`));

    await expect(tryCopyTextWithHaptic(content, { target: "link" })).resolves.toBe(true);
    await vi.waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        "Failed to trigger light-impact haptic feedback after copying link.",
        expect.objectContaining({ _tag: "CopyTextHapticFeedbackError", feedback: "light-impact" }),
      ),
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("private-code");
  });

  it("refuses text past the Android clipboard budget instead of writing a cut-off copy", async () => {
    const text = "a".repeat(ANDROID_CLIPBOARD_MAX_CHARS + 1);

    await expect(tryCopyTextWithHaptic(text)).resolves.toBe(true);
    mocks.platform.OS = "android";
    await expect(tryCopyTextWithHaptic(text)).resolves.toBe(false);

    expect(mocks.setStringAsync).toHaveBeenCalledTimes(1);
    expect(mocks.impactAsync).toHaveBeenCalledTimes(1);
  });
});
