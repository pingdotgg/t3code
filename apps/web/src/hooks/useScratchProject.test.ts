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

  it("offers a connected machine that has not reported a root when none has", () => {
    const scratch = (primary: EnvironmentId | null, phase = "reconnecting") =>
      createScratchProjectActions({
        environments: () => [
          scratchEnvironment(local, null),
          scratchEnvironment(other, null),
          { environmentId: remote, connection: { phase }, serverConfig: null } as never,
        ],
        primaryEnvironmentId: () => primary,
        registry: AtomRegistry.make(),
        handleNewThread: async () => null,
      });
    expect(scratch(local).scratchEnvironmentId(other)).toBe(local);
    expect(scratch(null).scratchEnvironmentId(other)).toBe(other);
    expect(scratch(remote).scratchEnvironmentId(remote)).toBeNull();
    expect(scratch(null).scratchEnvironmentId(null)).toBeNull();
  });
});
