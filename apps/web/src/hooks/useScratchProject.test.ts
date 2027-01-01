import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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

  it("reuses a cached scratch project while the environment is offline", async () => {
    const cachedScratch = {
      environmentId: remote,
      id: "scratch-proj" as ProjectId,
      title: "Scratch",
      workspaceRoot: "/remote/scratch",
      isScratch: true as const,
    } as EnvironmentProject;
    const offline = createScratchProjectActions({
      environments: () => [
        {
          environmentId: remote,
          connection: { phase: "reconnecting" },
          serverConfig: { scratchWorkspaceRoot: "/remote/scratch" },
        } as never,
      ],
      primaryEnvironmentId: () => null,
      projects: () => [cachedScratch],
      registry: AtomRegistry.make(),
      handleNewThread: async () => null,
    });

    expect(offline.scratchWorkspaceRootFor(remote)).toBe("/remote/scratch");
    expect(offline.scratchEnvironmentId(remote)).toBe(remote);
    await expect(offline.openScratchProject(remote)).resolves.toBe(cachedScratch);
  });
});
