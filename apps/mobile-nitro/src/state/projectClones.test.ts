import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

const { clones, refreshFavicon } = vi.hoisted(() => ({
  clones: { atom: null as Atom.Writable<AsyncResult.AsyncResult<unknown, unknown>> | null },
  refreshFavicon: vi.fn(),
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
vi.mock("./environments.ts", () => ({}));
vi.mock("../platform/startupTrace.ts", () => ({ whenLaunchSettled: async () => {} }));
vi.mock("../connection/runtime.ts", async () => {
  const { Effect, Layer, Stream } = await import("effect");
  const { Atom } = await import("effect/reactivity");
  const { ProjectFaviconUrls } = await import("@t3tools/client-runtime/state/assets");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(ProjectFaviconUrls.ProjectFaviconUrls, {
        changes: () => Stream.succeed(null),
        refresh: () => Effect.sync(refreshFavicon),
      }),
    ),
  };
});

import { projectFaviconUrlAtom } from "./assets.ts";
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

it("asks for a project's icon again once its clone finishes", async () => {
  const setPhase = (phase: ProjectCloneSnapshot["phase"]) =>
    appAtomRegistry.set(
      clones.atom!,
      AsyncResult.success([snapshot(phase, "2026-12-09T10:00:00.000Z")]),
    );
  setPhase("running");
  const unmount = appAtomRegistry.mount(
    projectFaviconUrlAtom({ environmentId, cwd: "/work/repo", faviconPath: null }),
  );
  onTestFinished(unmount);
  // The running clone the list shows once the launch settles counts as a change of its own.
  await vi.waitFor(() => expect(refreshFavicon).toHaveBeenCalled());
  refreshFavicon.mockClear();

  setPhase("done");

  await vi.waitFor(() => expect(refreshFavicon).toHaveBeenCalledTimes(1));
});
