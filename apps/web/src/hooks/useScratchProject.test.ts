import type { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createScratchProjectActions } from "./useScratchProject";

const local = "local" as EnvironmentId;
const remote = "remote" as EnvironmentId;
const other = "other" as EnvironmentId;

function scratchEnvironment(environmentId: EnvironmentId, scratchWorkspaceRoot: string | null) {
  return {
    environmentId,
    connection: { phase: "connected" },
    serverConfig: { scratchWorkspaceRoot },
  } as never;
}

function actions(
  primary: EnvironmentId | null,
  localRoot: string | null,
  remoteRoot: string | null = "/remote/scratch",
) {
  const environments = [
    scratchEnvironment(local, localRoot),
    scratchEnvironment(remote, remoteRoot),
    scratchEnvironment(other, "/other/scratch"),
  ];
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primary,
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
  });
}

describe("scratchEnvironmentId", () => {
  it("prefers the primary environment over the one on screen", () => {
    expect(actions(local, "/local/scratch").scratchEnvironmentId(remote)).toBe(local);
    expect(actions(local, "/local/scratch").scratchEnvironmentId(null)).toBe(local);
  });

  it("falls back when the primary environment offers no scratch root", () => {
    expect(actions(local, null).scratchEnvironmentId(remote)).toBe(remote);
    expect(actions(null, null).scratchEnvironmentId(remote)).toBe(remote);
    expect(actions(null, null, null).scratchEnvironmentId(remote)).toBe(other);
    expect(actions(local, null).scratchEnvironmentId(null)).toBeNull();
  });
});

describe("scratchEnvironmentPending", () => {
  function pendingActions(phase: string, serverConfig: unknown) {
    const environments = [{ environmentId: local, connection: { phase }, serverConfig } as never];
    return createScratchProjectActions({
      environments: () => environments,
      primaryEnvironmentId: () => local,
      registry: AtomRegistry.make(),
      handleNewThread: async () => null,
    });
  }

  it("is pending while the environment connects, until it reports no scratch root", () => {
    expect(pendingActions("connecting", null).scratchEnvironmentPending(null)).toBe(true);
    expect(
      pendingActions("reconnecting", { scratchWorkspaceRoot: "/s" }).scratchEnvironmentPending(
        null,
      ),
    ).toBe(true);
    expect(pendingActions("reconnecting", {}).scratchEnvironmentPending(null)).toBe(false);
    expect(pendingActions("connected", {}).scratchEnvironmentPending(null)).toBe(false);
    expect(
      pendingActions("connected", { scratchWorkspaceRoot: "/s" }).scratchEnvironmentPending(null),
    ).toBe(false);
  });
});
