import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  getStringAsync: vi.fn(),
  impactAsync: vi.fn(),
  selectionAsync: vi.fn(),
  setStringAsync: vi.fn(),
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

import { tryCopyTextWithHaptic } from "./copyTextWithHaptic";

describe("copyTextWithHaptic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.setStringAsync.mockResolvedValue(undefined);
    mocks.getStringAsync.mockResolvedValue("");
    mocks.impactAsync.mockResolvedValue(undefined);
    mocks.selectionAsync.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports clipboard failures without firing haptics or logging clipboard contents", async () => {
    const content = "https://accounts.google.com/auth?state=private-state&code=private-code";
    const clipboardCause = new Error(`Cannot copy ${content}`);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.setStringAsync.mockRejectedValueOnce(clipboardCause);

    const copied = await tryCopyTextWithHaptic(content, { target: "provider-sign-in-link" });

    expect(copied).toBe(false);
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

  it("waits for clipboard write before haptics and enforces maxUtf16Bytes and large-copy verification", async () => {
    let resolveWrite!: () => void;
    mocks.setStringAsync.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveWrite = resolve;
      }),
    );
    const pending = tryCopyTextWithHaptic("hello");
    await Promise.resolve();
    expect(mocks.impactAsync).not.toHaveBeenCalled();
    resolveWrite();
    expect(await pending).toBe(true);
    expect(mocks.impactAsync).toHaveBeenCalledTimes(1);

    // Refuses oversized strings before calling the native clipboard.
    expect(await tryCopyTextWithHaptic("abcdef", { maxUtf16Bytes: 10 })).toBe(false);
    expect(mocks.setStringAsync).toHaveBeenCalledTimes(1);

    // Detects silent truncation on large verified writes without leaking contents.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const large = "a".repeat(20_000);
    mocks.getStringAsync.mockResolvedValueOnce(large.slice(0, 10_000));
    expect(await tryCopyTextWithHaptic(large, { target: "file-contents", verify: true })).toBe(
      false,
    );
    expect(mocks.impactAsync).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledTimes(1);
  });
});
