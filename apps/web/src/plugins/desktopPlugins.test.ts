import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { subscribe, openExternal, readEnvironment, readEnvironmentScope } = vi.hoisted(() => ({
  subscribe: vi.fn(),
  openExternal: vi.fn(),
  readEnvironment: vi.fn(),
  readEnvironmentScope: vi.fn(),
}));

vi.mock("../localApi", () => ({ readLocalApi: () => ({ shell: { openExternal } }) }));
vi.mock("../rpc/plugins", () => ({ pluginEnvironment: { subscribe } }));
vi.mock("../state/environments", () => ({ readEnvironment }));
vi.mock("../state/session", () => ({ readEnvironmentScope }));

import { canPopOutPluginThread, openPluginThreadWindow } from "./desktopPlugins";

const ref = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread/path#fragment"),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function enablePopoutContribution() {
  readEnvironment.mockReturnValue({
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { plugins: true } } },
  });
  readEnvironmentScope.mockReturnValue(true);
  subscribe.mockReturnValue(
    Atom.make(
      AsyncResult.success(
        {
          catalog: [],
          installed: [
            { enabled: true, manifest: { contributes: { desktop: { threadPopout: true } } } },
          ],
        },
        { waiting: true },
      ),
    ),
  );
}

describe("thread pop-outs", () => {
  it("opens the scoped same-origin thread in the browser", async () => {
    const origin = "https://app.t3.codes";
    vi.stubGlobal("window", { location: { origin } });
    enablePopoutContribution();
    expect(await canPopOutPluginThread(ref.environmentId)).toBe(true);
    expect(subscribe).toHaveBeenCalledWith({
      environmentId: ref.environmentId,
      input: { view: "enabled" },
    });
    expect(await openPluginThreadWindow(ref)).toBe(true);
    expect(openExternal).toHaveBeenCalledWith(`${origin}/environment/thread%2Fpath%23fragment`);
  });

  it("offers desktop pop-outs only after the local native permission is granted", async () => {
    const getDesktopPluginTrust = vi.fn().mockResolvedValue({ threadPopout: false });
    const openNative = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("window", {
      desktopBridge: { getDesktopPluginTrust, openPluginThreadWindow: openNative },
    });
    enablePopoutContribution();
    expect(await canPopOutPluginThread(ref.environmentId)).toBe(false);
    expect(subscribe).not.toHaveBeenCalled();
    getDesktopPluginTrust.mockResolvedValue({ threadPopout: true });
    expect(await canPopOutPluginThread(ref.environmentId)).toBe(true);
    expect(await openPluginThreadWindow(ref)).toBe(true);
    expect(openNative).toHaveBeenCalledWith(ref);
    expect(openExternal).not.toHaveBeenCalled();
  });
});
