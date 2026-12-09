import { describe, expect, it, vi } from "vite-plus/test";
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

  it("clears both copies and fails when the server copy fails", async () => {
    const bridge = {
      clearCookies: vi.fn().mockResolvedValue(undefined),
      clearCache: vi.fn().mockResolvedValue(undefined),
    };
    const failure = new Error("server failed");
    await expect(
      clearBrowserProfileData(bridge, [environmentId], "profile-a", {
        environmentIds: [environmentId],
        clear: vi.fn().mockRejectedValue(failure),
      }),
    ).rejects.toBe(failure);
    expect(bridge.clearCookies).toHaveBeenCalledWith(environmentId, "profile-a");
  });

  it("still clears every reachable copy when another environment is offline", async () => {
    const bridge = {
      clearCookies: vi.fn().mockResolvedValue(undefined),
      clearCache: vi.fn().mockResolvedValue(undefined),
    };
    const clear = vi.fn((target: EnvironmentId) =>
      target === secondEnvironmentId
        ? Promise.reject(new Error(`Environment ${target} is not connected.`))
        : Promise.resolve(),
    );
    await clearBrowserProfileData(bridge, [environmentId], "profile-a", {
      environmentIds: [environmentId, secondEnvironmentId],
      clear,
    });
    expect(clear).toHaveBeenCalledWith(environmentId, "profile-a");
  });
});
