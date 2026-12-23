import { ScratchProjectNotLoadedError } from "@t3tools/client-runtime/state/projects";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { useDraftSendOnOpenStore } from "~/draftSendOnOpenStore";
import { projectEnvironment } from "~/state/projects";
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
});

describe("startScratchThread", () => {
  const project = {
    environmentId: local,
    id: ProjectId.make("scratch-1"),
    title: "Scratch",
    workspaceRoot: "/local/scratch",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-06T00:00:00.000Z",
    updatedAt: "2026-11-06T00:00:00.000Z",
  };

  it("ignores repeat starts while one is pending and allows retry after failure", async () => {
    const pending = Promise.withResolvers<void>();
    using openScratch = vi
      .spyOn(projectEnvironment.openScratch, "run")
      .mockReturnValueOnce(
        Effect.promise(() => pending.promise).pipe(
          Effect.andThen(Effect.fail(new ScratchProjectNotLoadedError({ projectId: project.id }))),
        ),
      )
      .mockReturnValueOnce(Effect.succeed(project));
    const handleNewThread = vi.fn(async () => null);
    const scratch = createScratchProjectActions({
      environments: () => [scratchEnvironment(local, "/local/scratch")],
      primaryEnvironmentId: () => local,
      registry: AtomRegistry.make(),
      handleNewThread,
    });

    const first = scratch.startScratchThread(local, { sendCarriedDraft: true });
    const duplicate = scratch.startScratchThread(local, { sendCarriedDraft: true });
    await duplicate;
    expect(openScratch).toHaveBeenCalledTimes(1);

    pending.resolve();
    await first;
    expect(handleNewThread).not.toHaveBeenCalled();

    await scratch.startScratchThread(local, { sendCarriedDraft: true });
    expect(openScratch).toHaveBeenCalledTimes(2);
    expect(handleNewThread).toHaveBeenCalledTimes(1);
  });

  it("disarms send-on-open when creating the scratch thread fails", async () => {
    using _openScratch = vi
      .spyOn(projectEnvironment.openScratch, "run")
      .mockReturnValueOnce(Effect.succeed(project));
    useDraftSendOnOpenStore.setState({ armed: false, draftId: null });
    const scratch = createScratchProjectActions({
      environments: () => [scratchEnvironment(local, "/local/scratch")],
      primaryEnvironmentId: () => local,
      registry: AtomRegistry.make(),
      handleNewThread: async () => {
        throw new Error("thread creation failed");
      },
    });

    await scratch.startScratchThread(local, { sendCarriedDraft: true });
    expect(useDraftSendOnOpenStore.getState().armed).toBe(false);
    expect(useDraftSendOnOpenStore.getState().draftId).toBeNull();
  });
});
