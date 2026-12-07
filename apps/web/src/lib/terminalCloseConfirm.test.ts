import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { confirmMock, readLocalApiMock, settingsMock, hydrateMock } = vi.hoisted(() => {
  const confirmMock = vi.fn<(message: string, options?: unknown) => Promise<boolean>>();
  const readLocalApiMock = vi.fn<
    () =>
      | {
          dialogs: { confirm: (message: string, options?: unknown) => Promise<boolean> };
        }
      | undefined
  >();
  return {
    confirmMock,
    readLocalApiMock,
    settingsMock: { confirmTerminalClose: true },
    hydrateMock: vi.fn<() => Promise<void>>(),
  };
});

vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => settingsMock,
  ensureClientSettingsHydrated: () => hydrateMock(),
}));

vi.mock("~/localApi", () => ({
  readLocalApi: () => readLocalApiMock(),
}));

import { confirmTerminalClose, isTerminalCloseConfirmPending } from "./terminalCloseConfirm";

describe("terminal close confirmation", () => {
  beforeEach(() => {
    settingsMock.confirmTerminalClose = true;
    hydrateMock.mockReset();
    hydrateMock.mockResolvedValue(undefined);
    confirmMock.mockReset();
    readLocalApiMock.mockReset();
    readLocalApiMock.mockReturnValue({ dialogs: { confirm: confirmMock } });
  });

  it("closes single and multiple terminals immediately when confirmation is disabled", async () => {
    settingsMock.confirmTerminalClose = false;

    await expect(confirmTerminalClose(["Terminal 1"])).resolves.toBe(true);
    await expect(confirmTerminalClose(["Terminal 1", "Terminal 2"])).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(isTerminalCloseConfirmPending()).toBe(false);

    settingsMock.confirmTerminalClose = true;
    confirmMock.mockResolvedValue(false);
    await expect(confirmTerminalClose(["Terminal 1"])).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
  });
});
