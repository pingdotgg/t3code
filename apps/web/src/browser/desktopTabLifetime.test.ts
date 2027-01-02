import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { closeDevTools, closeTab, createTab, stopBrowserRecording } = vi.hoisted(() => ({
  closeDevTools: vi.fn(async () => undefined),
  closeTab: vi.fn<(tabId: string) => Promise<void>>(async () => undefined),
  createTab: vi.fn<() => Promise<void>>(),
  stopBrowserRecording: vi.fn<() => Promise<null>>(async () => null),
}));

vi.mock("~/components/preview/previewBridge", () => ({
  previewBridge: { closeDevTools, closeTab, createTab, openDevTools: async () => undefined },
}));

vi.mock("./browserRecording", () => ({
  stopBrowserRecording,
}));

import { acquireDesktopTab, toggleDesktopTabDevTools } from "./desktopTabLifetime";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
import { __setClientSettingsForTests } from "~/hooks/useSettings";

describe("desktopTabLifetime", () => {
  beforeEach(() => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    closeTab.mockClear();
    createTab.mockClear();
    stopBrowserRecording.mockClear();
    vi.stubGlobal("window", globalThis);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("closes DevTools for a removed thread but not for one whose row is only unlisted", async () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("subagent") };
    const shell = Atom.make<object | null>({ archivedAt: null, settledOverride: null });
    const state = Atom.make({ removedAt: new Map<ThreadId, number>() });
    vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(shell as never);
    vi.spyOn(environmentShell, "stateValueAtom").mockReturnValue(state as never);
    await toggleDesktopTabDevTools(ref, "tab-devtools");

    appAtomRegistry.set(shell, null);
    expect(closeDevTools).not.toHaveBeenCalled();

    appAtomRegistry.set(state, { removedAt: new Map([[ref.threadId, 1]]) });
    await vi.waitFor(() => expect(closeDevTools).toHaveBeenCalledWith("tab-devtools"));
  });

  it("waits for an in-flight close before recreating a reacquired tab", async () => {
    vi.useFakeTimers();
    let resolveClose: (() => void) | undefined;
    createTab.mockResolvedValue(undefined);
    closeTab.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveClose = resolve;
      }),
    );

    const initial = acquireDesktopTab("tab_close_reacquire");
    await initial.ready;
    initial.release();
    await vi.advanceTimersByTimeAsync(0);

    expect(closeTab).toHaveBeenCalledWith("tab_close_reacquire");

    const reacquired = acquireDesktopTab("tab_close_reacquire");
    expect(createTab).toHaveBeenCalledTimes(1);

    resolveClose?.();
    await reacquired.ready;
    expect(createTab).toHaveBeenCalledTimes(2);
  });

  it("reports a recording that could not be saved when its tab closes", async () => {
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    createTab.mockResolvedValue(undefined);
    stopBrowserRecording.mockRejectedValueOnce(
      new Error("Browser recording operation save-artifact failed for tab tab_recording."),
    );

    const tab = acquireDesktopTab("tab_recording");
    await tab.ready;
    tab.release();

    await vi.waitFor(() => expect(closeTab).toHaveBeenCalledWith("tab_recording"));
    await vi.waitFor(() =>
      expect(addToast).toHaveBeenCalledExactlyOnceWith({
        id: "stop-recording:tab_recording",
        type: "error",
        title: "Unable to stop recording",
        description: "Browser recording operation save-artifact failed for tab tab_recording.",
      }),
    );
  });
});
