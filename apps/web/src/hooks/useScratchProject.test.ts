import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  defaultEnvironmentId: EnvironmentId | null = null,
  remoteRoot: string | null = "/remote/scratch",
  readOnly?: EnvironmentId,
) {
  const environments = [
    scratchEnvironment(local, localRoot),
    scratchEnvironment(remote, remoteRoot),
    scratchEnvironment(other, "/other/scratch"),
  ];
  return createScratchProjectActions({
    canOperate: (id) => id !== readOnly,
    defaultEnvironmentId: () => defaultEnvironmentId,
    environments: () => environments,
    primaryEnvironmentId: () => primary,
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
  });
}

describe("scratchEnvironmentId", () => {
  it("uses the default only when it offers a scratch workspace", () => {
    expect(actions(local, "/local", remote).scratchEnvironmentId(other)).toBe(remote);
    expect(actions(local, "/local", remote, null).scratchEnvironmentId(other)).toBe(local);
  });

  it("honors a manual choice and skips read-only scratch roots", () => {
    expect(actions(local, "/local", remote).scratchEnvironmentId(null, other)).toBe(other);
    const readOnly = actions(local, "/local", remote, "/remote", remote);
    expect(readOnly.scratchEnvironmentId(remote)).toBe(local);
    expect(readOnly.scratchWorkspaceRootFor(remote)).toBe("/remote");
  });

  it("prefers the primary environment over the one on screen", () => {
    expect(actions(local, "/local/scratch").scratchEnvironmentId(remote)).toBe(local);
    expect(actions(local, "/local/scratch").scratchEnvironmentId(null)).toBe(local);
  });
});
