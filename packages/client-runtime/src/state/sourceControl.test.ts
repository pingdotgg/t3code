import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { listedCloneStarts, waitForProjectClone } from "./sourceControl.ts";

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
  const registry = AtomRegistry.make();
  const listed = (list: ReadonlyArray<ProjectCloneSnapshot>) =>
    // An open stream's values stay `waiting`.
    AsyncResult.success(list, { waiting: true });
  const clones = Atom.make(listed([snapshot("failed", "2026-12-09T10:00:00.000Z")]));
  const earlierStarts = listedCloneStarts(registry, clones);

  const waited = waitForProjectClone(registry, clones, projectId, earlierStarts);
  registry.set(clones, listed([snapshot("running", "2026-12-09T10:05:00.000Z")]));
  registry.set(clones, listed([snapshot("done", "2026-12-09T10:05:00.000Z")]));

  await expect(waited).resolves.toMatchObject({ phase: "done" });
});
