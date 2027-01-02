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
    offlineScratchProjects: () => new Map(),
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
  });
}

describe("scratchEnvironmentId", () => {
  it("prefers the primary environment over the one on screen", () => {
    expect(actions(local, "/local/scratch").scratchEnvironmentId(remote)).toBe(local);
    expect(actions(local, "/local/scratch").scratchEnvironmentId(null)).toBe(local);
  });

  it("uses a cached scratch project offline, but prefers a connected environment", async () => {
    const cachedScratch = {
      environmentId: local,
      id: "scratch" as ProjectId,
      title: "Scratch",
      workspaceRoot: "/local/scratch",
      isScratch: true,
    } as EnvironmentProject;
    const offline = {
      environmentId: local,
      connection: { phase: "reconnecting" },
      serverConfig: { scratchWorkspaceRoot: "/local/scratch" },
    } as never;
    const withEnvironments = (environments: never[]) =>
      createScratchProjectActions({
        environments: () => environments,
        primaryEnvironmentId: () => local,
        offlineScratchProjects: () => new Map([[local, cachedScratch]]),
        registry: AtomRegistry.make(),
        handleNewThread: async () => null,
      });

    const connected = scratchEnvironment(remote, "/remote/scratch");
    expect(withEnvironments([offline, connected]).scratchEnvironmentId(remote)).toBe(remote);
    const ambiguous = withEnvironments([
      offline,
      connected,
      scratchEnvironment(other, "/other/scratch"),
    ]);
    expect(ambiguous.scratchEnvironmentId(null)).toBeNull();
    expect(ambiguous.scratchEnvironmentId(local)).toBeNull();
    const onlyOffline = withEnvironments([offline]);
    expect(onlyOffline.scratchEnvironmentId(null)).toBe(local);
    await expect(onlyOffline.openScratchProject(local)).resolves.toBe(cachedScratch);
  });
});
