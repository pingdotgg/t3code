import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createScratchProjectActions } from "./useScratchProject";

const local = "local" as EnvironmentId;
const remote = "remote" as EnvironmentId;
const other = "other" as EnvironmentId;

function scratchEnvironment(
  environmentId: EnvironmentId,
  scratchWorkspaceRoot: string | null | undefined,
  phase: EnvironmentConnectionPhase = "connected",
) {
  return {
    environmentId,
    connection: { phase },
    serverConfig:
      scratchWorkspaceRoot === undefined
        ? null
        : scratchWorkspaceRoot === null
          ? {}
          : { scratchWorkspaceRoot },
  };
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
    expect(actions(local, null).scratchTarget(null)).toEqual({
      environmentId: null,
      pending: false,
    });
  });
});

it("keeps a connecting scratch target pending until its config settles", () => {
  let environments = [scratchEnvironment(local, undefined, "connecting")];
  const scratch = createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => local,
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
  });
  const target = () => scratch.scratchTarget(remote);
  expect(target()).toEqual({ environmentId: null, pending: true });
  expect(scratch.scratchEnvironmentId(remote)).toBeNull();
  environments = [scratchEnvironment(local, undefined)];
  expect(target()).toEqual({ environmentId: null, pending: true });
  environments = [scratchEnvironment(local, null)];
  expect(target()).toEqual({ environmentId: null, pending: false });
  environments = [scratchEnvironment(local, "/local", "offline")];
  expect(target()).toEqual({ environmentId: null, pending: false });
  environments = [scratchEnvironment(local, "/local", "reconnecting")];
  expect(target()).toEqual({ environmentId: null, pending: true });
  environments.push(scratchEnvironment(remote, "/remote"));
  expect(target()).toEqual({ environmentId: remote, pending: false });
  environments = [scratchEnvironment(local, "/local")];
  expect(target()).toEqual({ environmentId: local, pending: false });
});
