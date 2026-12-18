import type { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createScratchProjectActions } from "./useScratchProject";

const local = "local" as EnvironmentId;
const remote = "remote" as EnvironmentId;
const other = "other" as EnvironmentId;

function scratchEnvironment(
  environmentId: EnvironmentId,
  scratchWorkspaceRoot: string | null,
  phase = "connected",
) {
  return {
    environmentId,
    connection: { phase },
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

  // No primary environment (local environment off, or app.t3.codes) and the draft's environment offline.
  it("falls back to a connected environment when several offer a scratch root", () => {
    const offline = "offline" as EnvironmentId;
    const environments = [
      scratchEnvironment(offline, "/offline/scratch", "disconnected"),
      scratchEnvironment(remote, "/remote/scratch"),
      scratchEnvironment(other, "/other/scratch"),
    ];
    const scratch = createScratchProjectActions({
      environments: () => environments,
      primaryEnvironmentId: () => null,
      registry: AtomRegistry.make(),
      handleNewThread: async () => null,
    });
    expect(scratch.scratchEnvironmentId(offline)).toBe(remote);
    expect(scratch.scratchEnvironmentId(null)).toBe(remote);
  });

  it("offers no environment when none can host a thread without a project", () => {
    const scratch = createScratchProjectActions({
      environments: () => [
        scratchEnvironment(remote, "/remote/scratch", "disconnected"),
        scratchEnvironment(other, null),
      ],
      primaryEnvironmentId: () => null,
      registry: AtomRegistry.make(),
      handleNewThread: async () => null,
    });
    expect(scratch.scratchEnvironmentId(remote)).toBeNull();
  });
});
