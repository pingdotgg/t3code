import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  inferProjectTitleFromPath,
  isPendingScratchProject,
  resolveProjectPathForDispatch,
  withPendingScratchProjects,
} from "./projects.ts";

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });
});

describe("withPendingScratchProjects", () => {
  const project = (id: string, environmentId: string, workspaceRoot: string) => ({
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  });

  it("stands in for No project wherever the environment offers it, opened or not", () => {
    const regular = project("regular", "environment", "/work/regular");
    const scratch = project("scratch", "used", "/used-scratch");
    const projects = withPendingScratchProjects(
      [regular, scratch],
      new Map([
        [EnvironmentId.make("environment"), { scratchWorkspaceRoot: "/scratch" }],
        [EnvironmentId.make("used"), { scratchWorkspaceRoot: "/used-scratch" }],
        [EnvironmentId.make("off"), {}],
      ]),
      "No project",
    );

    expect(projects.slice(0, 2)).toEqual([regular, scratch]);
    expect(projects.slice(2)).toMatchObject([
      { environmentId: "environment", workspaceRoot: "/scratch", isScratch: true },
      { environmentId: "used", workspaceRoot: "/used-scratch", isScratch: true },
    ]);
    expect(projects.map(isPendingScratchProject)).toEqual([false, false, true, true]);
  });
});
