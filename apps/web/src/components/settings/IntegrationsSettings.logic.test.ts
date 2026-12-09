import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { type EnvironmentId } from "@t3tools/contracts";

import { clearBrowserProfileData } from "./IntegrationsSettings";

const environmentId = "environment-a" as EnvironmentId;
const secondEnvironmentId = "environment-b" as EnvironmentId;

describe("clearBrowserProfileData with server browsers", () => {
  it("clears server-hosted profiles without a desktop bridge", async () => {
    const clear = vi.fn().mockResolvedValue(undefined);
    await clearBrowserProfileData(null, [environmentId, secondEnvironmentId], "profile-a", {
      environmentIds: [secondEnvironmentId],
      clear,
    });
    expect(clear).toHaveBeenCalledExactlyOnceWith(secondEnvironmentId, "profile-a");
  });

  it("clears every reachable copy and reports failed and offline environments apart", async () => {
    const bridge = {
      clearCookies: vi.fn().mockResolvedValue(undefined),
      clearCache: vi.fn().mockResolvedValue(undefined),
    };
    const offline = new EnvironmentRpcUnavailableError({
      environmentId: secondEnvironmentId,
      message: "environment-b is not connected.",
    });
    const clear = vi.fn((id: EnvironmentId) =>
      Promise.reject(id === environmentId ? new Error("server failed") : offline),
    );
    await expect(
      clearBrowserProfileData(bridge, [environmentId, secondEnvironmentId], "profile-a", {
        environmentIds: [environmentId, secondEnvironmentId],
        clear,
      }),
    ).resolves.toEqual({ failed: [environmentId], unreachable: [secondEnvironmentId] });
    expect(bridge.clearCookies).toHaveBeenCalledWith(secondEnvironmentId, "profile-a");
    expect(bridge.clearCache).toHaveBeenCalledWith(secondEnvironmentId, "profile-a");
  });
});
