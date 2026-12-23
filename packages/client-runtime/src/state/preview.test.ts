import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { browserProfileSkippedServers, clearBrowserProfileData } from "./preview.ts";
import type { WorkspaceEnvironment } from "./workspace.ts";

const desk = "desk" as EnvironmentId;
const laptop = "laptop" as EnvironmentId;
const server = "server" as EnvironmentId;

function machine(
  id: EnvironmentId,
  overrides: Partial<WorkspaceEnvironment>,
): WorkspaceEnvironment {
  return {
    environmentId: id,
    environmentLabel: id,
    displayUrl: id,
    isRelayManaged: false,
    isEnabled: true,
    isPinned: false,
    connectionState: "connected",
    connectionError: null,
    connectionErrorTraceId: null,
    ...overrides,
  };
}

describe("clearBrowserProfileData", () => {
  it("clears every copy it can and reports failed, unreachable and skipped copies apart", async () => {
    const local = vi.fn((id: EnvironmentId) =>
      id === desk ? Promise.reject(new Error("cache locked")) : Promise.resolve(),
    );
    const clear = vi.fn((id: EnvironmentId) =>
      Promise.resolve(
        id === desk
          ? AsyncResult.failure(
              Cause.fail(
                new EnvironmentRpcUnavailableError({ environmentId: id, message: "gone" }),
              ),
            )
          : AsyncResult.failure(Cause.interrupt()),
      ),
    );
    await expect(
      clearBrowserProfileData({
        profileId: "profile-a",
        local: { environmentIds: [desk, laptop, server], clear: local },
        server: { environmentIds: [desk, laptop, server], skip: [laptop], clear },
      }),
    ).resolves.toEqual({ failed: [desk], unreachable: [server], skipped: [laptop] });
    expect(local).toHaveBeenCalledWith(laptop, "profile-a");
    expect(clear).not.toHaveBeenCalledWith(laptop, "profile-a");
  });
});

describe("browserProfileSkippedServers", () => {
  it("skips a sleeping laptop on clear but every unconnected server on removal", () => {
    const environments = [
      machine(server, {}),
      machine(laptop, { connectionState: "reconnecting", isExpectedOffline: true }),
      machine(desk, { connectionState: "error" }),
    ];
    const ids = [server, laptop, desk];
    expect(browserProfileSkippedServers("clear", environments, ids)).toEqual([laptop]);
    expect(browserProfileSkippedServers("remove", environments, ids)).toEqual([laptop, desk]);
  });
});
