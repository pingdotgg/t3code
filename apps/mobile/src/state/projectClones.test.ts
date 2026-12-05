import { EnvironmentId, ProjectId, type ProjectCloneSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("./atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

vi.mock("./sourceControl", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const clones = Atom.make(AsyncResult.success<ReadonlyArray<ProjectCloneSnapshot>>([]));
  return { sourceControlEnvironment: { projectClones: () => clones } };
});

vi.mock("./server", () => ({ serverEnvironment: {} }));

import { appAtomRegistry } from "./atom-registry";
import { waitForHandoffClone } from "./projectClones";
import { sourceControlEnvironment } from "./sourceControl";

it("stops waiting when a tracked clone disappears", async () => {
  const environmentId = EnvironmentId.make("box");
  const projectId = ProjectId.make("project");
  const atom = sourceControlEnvironment.projectClones({ environmentId, input: {} });
  const registry: AtomRegistry.AtomRegistry = appAtomRegistry;
  const snapshot: ProjectCloneSnapshot = {
    projectId,
    remoteUrl: "https://example.com/repo.git",
    destinationPath: "/checkout",
    repository: null,
    phase: "running",
    stage: "connecting",
    percent: null,
    detail: null,
    error: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null,
    sequence: 1,
  };
  const result = waitForHandoffClone(environmentId, projectId);
  expect(await Promise.race([result, Promise.resolve("pending")])).toBe("pending");
  registry.set(
    atom as Atom.Writable<AsyncResult.AsyncResult<ReadonlyArray<ProjectCloneSnapshot>>>,
    AsyncResult.success([snapshot]),
  );
  registry.set(
    atom as Atom.Writable<AsyncResult.AsyncResult<ReadonlyArray<ProjectCloneSnapshot>>>,
    AsyncResult.success([]),
  );
  expect(await Promise.race([result, Promise.resolve("pending")])).toBeNull();
});

it("ends the wait when the first fresh snapshot has already lost the clone", async () => {
  const environmentId = EnvironmentId.make("box");
  const projectId = ProjectId.make("missing");
  const atom = sourceControlEnvironment.projectClones({ environmentId, input: {} });
  const result = waitForHandoffClone(environmentId, projectId);
  appAtomRegistry.set(
    atom as Atom.Writable<AsyncResult.AsyncResult<ReadonlyArray<ProjectCloneSnapshot>>>,
    AsyncResult.success([]),
  );
  expect(await Promise.race([result, Promise.resolve("pending")])).toBeNull();
});
