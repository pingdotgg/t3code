import { mSource, type getMessages } from "gt-react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { confirmMock, getMessagesMock, settingsMock, hydrateMock } = vi.hoisted(() => {
  const confirmMock = vi.fn<(message: string, options?: unknown) => Promise<boolean>>();
  return {
    confirmMock,
    getMessagesMock: vi.fn<typeof getMessages>(),
    settingsMock: { confirmTerminalClose: true },
    hydrateMock: vi.fn<() => Promise<void>>(),
  };
});

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, getMessages: getMessagesMock };
});

vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => settingsMock,
  ensureClientSettingsHydrated: () => hydrateMock(),
}));

vi.mock("~/confirmDialog", () => ({
  requestConfirmDialog: confirmMock,
}));

import { confirmTerminalClose, isTerminalCloseConfirmPending } from "./terminalCloseConfirm";

describe("terminal close confirmation", () => {
  beforeEach(() => {
    settingsMock.confirmTerminalClose = true;
    hydrateMock.mockReset();
    hydrateMock.mockResolvedValue(undefined);
    confirmMock.mockReset();
    getMessagesMock.mockReset();
    getMessagesMock.mockResolvedValue(mSource);
  });

  it("closes single and multiple terminals immediately when confirmation is disabled", async () => {
    const view = {} as Window;
    settingsMock.confirmTerminalClose = false;

    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(true);
    await expect(confirmTerminalClose(["Terminal 1", "Terminal 2"], view)).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(getMessagesMock).not.toHaveBeenCalled();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);

    settingsMock.confirmTerminalClose = true;
    confirmMock.mockResolvedValue(false);
    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
  });

  it("marks confirmation pending synchronously while messages load", async () => {
    const view = {} as Window;
    let resolveMessages!: (messages: typeof mSource) => void;
    getMessagesMock.mockReturnValue(
      new Promise((resolve) => {
        resolveMessages = resolve;
      }),
    );
    confirmMock.mockResolvedValue(false);

    const pending = confirmTerminalClose(["Terminal 1"], view);
    expect(isTerminalCloseConfirmPending(view)).toBe(true);

    resolveMessages(mSource);
    await expect(pending).resolves.toBe(false);
    expect(isTerminalCloseConfirmPending(view)).toBe(false);
  });

  it("returns false and clears pending state when loading messages fails", async () => {
    const view = {} as Window;
    getMessagesMock.mockRejectedValue(new Error("catalog load failed"));

    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(false);
    expect(isTerminalCloseConfirmPending(view)).toBe(false);
    expect(confirmMock).not.toHaveBeenCalled();
  });
});
