import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  leftOutEnvironmentIds,
  projectWorkspaceState,
  type WorkspaceEnvironment,
  workspaceConnectionStatusPresentation,
} from "./workspace.ts";

function machine(id: string, overrides: Partial<WorkspaceEnvironment>): WorkspaceEnvironment {
  return {
    environmentId: id as EnvironmentId,
    environmentLabel: id,
    displayUrl: id,
    isEnabled: true,
    isPinned: false,
    connectionState: "connecting",
    connectionError: null,
    connectionErrorTraceId: null,
    ...overrides,
  };
}

describe("leftOutEnvironmentIds", () => {
  const laptop = machine("laptop", { isExpectedOffline: true });

  it("leaves out an expected-offline machine next to one that can connect", () => {
    expect(
      leftOutEnvironmentIds([laptop, machine("server", { connectionState: "connected" })]),
    ).toEqual(new Set([laptop.environmentId]));
  });
});

describe("workspaceConnectionStatusPresentation", () => {
  it("reports a connected machine's sync only while the list waits for it", () => {
    const state = projectWorkspaceState({
      isReady: true,
      networkStatus: "online",
      environments: [machine("server", { connectionState: "connected" })],
      shellSummary: { hasSnapshot: true, hasSynchronizingShell: true, firstError: null },
      hasSyncingConnectedEnvironment: true,
    });
    const status = (quietSync: boolean) =>
      workspaceConnectionStatusPresentation(state, undefined, false, quietSync);
    expect(status(false)?.label).toBe("Syncing threads...");
    expect(status(true)).toBeNull();
  });
});
