import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { type EnvironmentId } from "@t3tools/contracts";
import { RpcClientError } from "effect/rpc";

import { clearBrowserProfileData } from "./IntegrationsSettings";

const environmentId = "environment-a" as EnvironmentId;
const secondEnvironmentId = "environment-b" as EnvironmentId;
const droppedEnvironmentId = "environment-c" as EnvironmentId;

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
    const rejections = new Map<EnvironmentId, unknown>([
      [environmentId, new Error("server failed")],
      [
        secondEnvironmentId,
        new EnvironmentRpcUnavailableError({
          environmentId: secondEnvironmentId,
          message: "environment-b is not connected.",
        }),
      ],
      [
        droppedEnvironmentId,
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "socket closed",
            cause: new Error("socket closed"),
          }),
        }),
      ],
    ]);
    const clear = vi.fn((id: EnvironmentId) => Promise.reject(rejections.get(id)));
    await expect(
      clearBrowserProfileData(bridge, [environmentId, secondEnvironmentId], "profile-a", {
        environmentIds: [...rejections.keys()],
        clear,
      }),
    ).resolves.toEqual({
      failed: [environmentId],
      unreachable: [secondEnvironmentId, droppedEnvironmentId],
    });
    expect(bridge.clearCookies).toHaveBeenCalledWith(secondEnvironmentId, "profile-a");
    expect(bridge.clearCache).toHaveBeenCalledWith(secondEnvironmentId, "profile-a");
  });
});
