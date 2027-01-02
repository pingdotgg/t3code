import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import {
  findCachedScratchProject,
  openScratchProjectOrCached,
  scratchReadyEnvironments,
} from "./scratchProject.ts";

const a = EnvironmentId.make("a");
const b = EnvironmentId.make("b");

function scratch(environmentId: EnvironmentId, extra: Partial<EnvironmentProject> = {}) {
  return {
    environmentId,
    id: ProjectId.make(`scratch-${environmentId}`),
    title: "Scratch",
    workspaceRoot: "/scratch",
    isScratch: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    ...extra,
  } satisfies EnvironmentProject;
}

describe("scratch projects while offline", () => {
  it("does not reuse an archived scratch project or another environment's", () => {
    const archived = scratch(a, { archivedAt: "2026-02-01T00:00:00.000Z" });
    expect(findCachedScratchProject([archived, scratch(b)], a)).toBeNull();
  });

  it("offers a cached environment only when no connected one can start", () => {
    const offline = { environmentId: a, connectionState: "reconnecting" as const };
    const connected = { environmentId: b, connectionState: "connected" as const };
    const config = () => ({ scratchWorkspaceRoot: "/scratch" });
    expect(scratchReadyEnvironments([offline, connected], config, [scratch(a)])).toEqual([
      connected,
    ]);
    expect(scratchReadyEnvironments([offline], config, [scratch(a)])).toEqual([offline]);
    expect(scratchReadyEnvironments([offline], config, [])).toEqual([]);
  });

  it("falls back to the cached project on transport failures, not on rejections", async () => {
    const cached = scratch(a);
    const openFailing = (error: Error) =>
      openScratchProjectOrCached({
        connected: true,
        cached,
        open: async () => AsyncResult.failure(Cause.fail(error)),
      });
    expect(await openFailing(new Error("Socket is not connected"))).toMatchObject({
      _tag: "Success",
      value: cached,
    });
    expect((await openFailing(new Error("Permission denied")))._tag).toBe("Failure");
  });
});
