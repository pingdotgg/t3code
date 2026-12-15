import { AuthFilesystemWriteScope, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";

import type { EnvironmentProject } from "../src/state/models.ts";
import * as Story from "../testkit/story/Story.ts";

const { Commands } = Story;

const ENV_ID = EnvironmentId.make("target");
const SCRATCH_PROJECT_ID = ProjectId.make("scratch");

const SCRATCH_PROJECT: EnvironmentProject = {
  id: SCRATCH_PROJECT_ID,
  environmentId: ENV_ID,
  title: "Scratch",
  workspaceRoot: "/scratch",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
  isScratch: true,
};

describe("Spec: Project Commands and Optimistic File Overlays", () => {
  it.effect(
    "reopens files with SWR, manages optimistic file overlays, and waits for openScratch store arrival",
    () => {
      const target = Commands.host(ENV_ID, { label: "Target Host" });
      const foo = { cwd: "/repo", relativePath: "foo" } as const;
      const bar = { cwd: "/repo", relativePath: "bar" } as const;

      return Story.make({ name: "project-read-overlay-and-scratch", hosts: [target] })(
        Commands.serveProjectFiles(target, {
          files: { foo: "old", bar: "old" },
          scratchProjectId: SCRATCH_PROJECT_ID,
          scopes: [AuthFilesystemWriteScope],
        }),
        Commands.connect(target),

        // 1. readFile SWR reopen: warm cache serves previous contents while revalidating.
        Commands.openFile(target, foo),
        Commands.expectFileContents(target, foo, "old", { readCount: 1 }),
        Commands.closeFile(target, foo),

        Commands.writeHostFile(target, "foo", "saved elsewhere"),
        Commands.openFile(target, foo, { expectWarmContents: "old" }),
        Commands.expectFileContents(target, foo, "saved elsewhere", { readCount: 2 }),
        Commands.closeFile(target, foo),

        // 2. optimisticFile overlay lifecycle with ProjectReadFileError and newer drafts.
        Commands.openFile(target, bar),
        Commands.expectFileContents(target, bar, "old", { rememberAs: "bar-original" }),

        Commands.setSavedOverlay(target, bar, {
          fromRemembered: "bar-original",
          contents: "saved",
        }),
        Commands.setHostFileReadsFail(target, true),
        Commands.refreshFile(target, bar),
        Commands.expectFileReadFailed(target, bar),
        Commands.expectOverlay(target, bar, "saved"),

        Commands.setHostFileReadsFail(target, false),
        Commands.refreshFile(target, bar),
        Commands.expectFileContents(target, bar, "old", { sameAs: "bar-original" }),
        Commands.expectOverlay(target, bar, null),

        Commands.setDraftOverlay(target, bar, {
          fromRemembered: "bar-original",
          contents: "newer draft",
        }),
        Commands.refreshFile(target, bar),
        Commands.expectFileContents(target, bar, "old"),
        Commands.expectOverlay(target, bar, "newer draft"),

        // 3. openScratch suspends until the created project reaches the client store.
        Commands.startOpenScratch(target),
        Commands.awaitEnsureScratchCalled(target),
        Commands.expectOpenScratchPending(),

        Commands.deliverProjectToStore(target, SCRATCH_PROJECT),
        Commands.expectOpenScratchResolved(SCRATCH_PROJECT),
      );
    },
  );
});
