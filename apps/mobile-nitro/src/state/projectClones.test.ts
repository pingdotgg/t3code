import { EnvironmentId, ProjectId, type ProjectCloneSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { clones } = vi.hoisted(() => ({
  clones: { atom: null as Atom.Writable<AsyncResult.AsyncResult<unknown, unknown>> | null },
}));

vi.mock("./server.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  return { serverEnvironment: { configValueAtom: () => Atom.make({}) } };
});
vi.mock("./sourceControl.ts", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  clones.atom = Atom.make<AsyncResult.AsyncResult<unknown, unknown>>(AsyncResult.success([]));
  return { sourceControlEnvironment: { projectClones: () => clones.atom } };
});

import { listedCloneStarts, waitForProjectClone } from "./projectClones.ts";
import { appAtomRegistry } from "./registry.ts";

const environmentId = EnvironmentId.make("target");
const projectId = ProjectId.make("project-reused");
const snapshot = (
  phase: ProjectCloneSnapshot["phase"],
  startedAt: string,
): ProjectCloneSnapshot => ({
  projectId,
  remoteUrl: "https://github.com/acme/repo.git",
  destinationPath: "/work/repo",
  repository: null,
  phase,
  stage: "connecting",
  percent: null,
  detail: null,
  error: phase === "failed" ? "Authentication failed" : null,
  startedAt,
  endedAt: null,
  sequence: 0,
});

it("waits for the new clone when the reused project still lists its failed attempt", async () => {
  const atom = clones.atom!;
  const setClones = (list: ReadonlyArray<ProjectCloneSnapshot>) =>
    appAtomRegistry.set(atom, AsyncResult.success(list));
  setClones([snapshot("failed", "2026-12-09T10:00:00.000Z")]);
  const earlierStarts = listedCloneStarts(environmentId);

  const waited = waitForProjectClone(environmentId, projectId, earlierStarts);
  setClones([snapshot("running", "2026-12-09T10:05:00.000Z")]);
  setClones([snapshot("done", "2026-12-09T10:05:00.000Z")]);

  await expect(waited).resolves.toMatchObject({ phase: "done" });
});

it("resolves when a running new clone disappears", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const atom = clones.atom!;
    const setClones = (list: ReadonlyArray<ProjectCloneSnapshot>) =>
      appAtomRegistry.set(atom, AsyncResult.success(list));
    setClones([]);
    const waited = waitForProjectClone(environmentId, projectId, new Set());
    const settled = vi.fn();
    void waited.then(settled);

    setClones([snapshot("running", "2026-12-09T10:05:00.000Z")]);
    setClones([]);
    await Promise.resolve();

    expect(settled).toHaveBeenCalledWith(null);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
