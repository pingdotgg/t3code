import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { confirmMock, settingsMock, hydrateMock, readEnvironmentScopeMock } = vi.hoisted(() => {
  const confirmMock =
    vi.fn<(message: string, options?: unknown, view?: Window) => Promise<boolean>>();
  return {
    confirmMock,
    settingsMock: { confirmThreadArchive: false, confirmTerminalClose: true },
    hydrateMock: vi.fn<() => Promise<void>>(),
    readEnvironmentScopeMock: vi.fn(() => false),
  };
});

vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => settingsMock,
  ensureClientSettingsHydrated: () => hydrateMock(),
}));

vi.mock("~/confirmDialog", () => ({
  requestConfirmDialog: confirmMock,
}));

vi.mock("~/state/session", () => ({
  readEnvironmentScope: readEnvironmentScopeMock,
}));

vi.mock("~/rpc/atomRegistry", () => ({
  appAtomRegistry: { get: vi.fn() },
}));

import {
  confirmTerminalClose,
  confirmThreadArchive,
  isTerminalCloseConfirmPending,
} from "./terminalCloseConfirm";
import { appAtomRegistry } from "../rpc/atomRegistry";

describe("terminal close confirmation", () => {
  const view = {} as Window;

  beforeEach(() => {
    settingsMock.confirmTerminalClose = true;
    hydrateMock.mockReset();
    hydrateMock.mockResolvedValue(undefined);
    confirmMock.mockReset();
    readEnvironmentScopeMock.mockReset();
    readEnvironmentScopeMock.mockReturnValue(false);
    vi.mocked(appAtomRegistry.get).mockReset();
  });

  it("closes single and multiple terminals immediately when confirmation is disabled", async () => {
    const view = {} as Window;
    settingsMock.confirmTerminalClose = false;

    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(true);
    await expect(confirmTerminalClose(["Terminal 1", "Terminal 2"], view)).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);

    settingsMock.confirmTerminalClose = true;
    confirmMock.mockResolvedValue(false);
    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
  });

  it("asks before archiving when settings hydration fails and terminal metadata is unavailable", async () => {
    hydrateMock.mockRejectedValueOnce(new Error("storage unavailable"));
    confirmMock.mockResolvedValue(false);

    await expect(
      confirmThreadArchive(
        { environmentId: "environment", threadId: "thread" } as never,
        "Build",
        view,
      ),
    ).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(confirmMock).toHaveBeenCalledWith(expect.any(String), expect.anything(), view);
  });

  it("asks before archiving when terminal metadata is unavailable", async () => {
    readEnvironmentScopeMock.mockReturnValue(true);
    vi.mocked(appAtomRegistry.get).mockReturnValue(null as never);
    confirmMock.mockResolvedValue(false);

    await expect(
      confirmThreadArchive(
        { environmentId: "environment", threadId: "thread" } as never,
        "Build",
        view,
      ),
    ).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(confirmMock).toHaveBeenCalledWith(expect.any(String), expect.anything(), view);
  });

  it("does not ask when archive confirmation is disabled and no terminal is running", async () => {
    readEnvironmentScopeMock.mockReturnValue(true);
    vi.mocked(appAtomRegistry.get).mockReturnValue([] as never);

    await expect(
      confirmThreadArchive(
        { environmentId: "environment", threadId: "thread" } as never,
        "Build",
        view,
      ),
    ).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
  });
});
