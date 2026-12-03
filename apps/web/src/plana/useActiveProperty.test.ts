import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DraftId } from "../composerDraftStore";
import { partitionPlanaProjects, resolveActivePropertyState } from "./useActiveProperty";

const ENV_ID = EnvironmentId.make("env-1");
const PROP_A = ProjectId.make("prop-a");
const PROP_B = ProjectId.make("prop-b");
const SCRATCH_ID = ProjectId.make("scratch-1");
const ARCHIVED_ID = ProjectId.make("archived-1");

function makeProject(
  id: ProjectId,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    id,
    environmentId: ENV_ID,
    title: `Fastighet ${id}`,
    workspaceRoot: `/properties/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("partitionPlanaProjects", () => {
  it("excludes archived projects and separates scratch projects", () => {
    const projects = [
      makeProject(PROP_A),
      makeProject(SCRATCH_ID, { title: "No project", workspaceRoot: "/tmp/t3-scratch" }),
      makeProject(ARCHIVED_ID, { archivedAt: "2026-01-02T00:00:00.000Z" }),
      makeProject(PROP_B),
    ];

    const result = partitionPlanaProjects(projects, new Map([[ENV_ID, "/tmp/t3-scratch"]]));

    expect(result.properties.map((p) => p.id)).toEqual([PROP_A, PROP_B]);
    expect(result.scratchProjectKeys.has(`${ENV_ID}:${SCRATCH_ID}`)).toBe(true);
    expect(result.scratchProjectKeys.size).toBe(1);
  });
});

describe("resolveActivePropertyState", () => {
  const properties = [makeProject(PROP_A), makeProject(PROP_B)];

  it("returns portfolio mode when no thread or draft is shown", () => {
    const state = resolveActivePropertyState({
      shownTarget: null,
      draftSession: null,
      threadShell: null,
      draftThread: null,
      properties,
    });

    expect(state).toEqual({
      activeProperty: null,
      activePropertyRef: null,
      isPropertyOverview: false,
    });
  });

  it("derives the active property and overview flag from a draft route", () => {
    const state = resolveActivePropertyState({
      shownTarget: { kind: "draft", draftId: "draft-1" as DraftId },
      draftSession: { environmentId: ENV_ID, projectId: PROP_A },
      threadShell: null,
      draftThread: null,
      properties,
    });

    expect(state.activeProperty?.id).toBe(PROP_A);
    expect(state.activePropertyRef).toEqual({ environmentId: ENV_ID, projectId: PROP_A });
    expect(state.isPropertyOverview).toBe(true);
  });

  it("derives the active property from a server thread route without overview flag", () => {
    const threadRef = scopeThreadRef(ENV_ID, ThreadId.make("thread-1"));
    const state = resolveActivePropertyState({
      shownTarget: { kind: "server", threadRef },
      draftSession: null,
      threadShell: { environmentId: ENV_ID, projectId: PROP_B },
      draftThread: null,
      properties,
    });

    expect(state.activeProperty?.id).toBe(PROP_B);
    expect(state.activePropertyRef).toEqual({ environmentId: ENV_ID, projectId: PROP_B });
    expect(state.isPropertyOverview).toBe(false);
  });

  it("falls back to draftThread while a newly promoted server thread is loading", () => {
    const threadRef = scopeThreadRef(ENV_ID, ThreadId.make("thread-2"));
    const state = resolveActivePropertyState({
      shownTarget: { kind: "server", threadRef },
      draftSession: null,
      threadShell: null,
      draftThread: { environmentId: ENV_ID, projectId: PROP_A },
      properties,
    });

    expect(state.activeProperty?.id).toBe(PROP_A);
    expect(state.isPropertyOverview).toBe(false);
  });

  it("stays in portfolio mode for a scratch conversation", () => {
    const state = resolveActivePropertyState({
      shownTarget: { kind: "draft", draftId: "draft-scratch" as DraftId },
      draftSession: { environmentId: ENV_ID, projectId: SCRATCH_ID },
      threadShell: null,
      draftThread: null,
      properties,
    });

    expect(state).toEqual({
      activeProperty: null,
      activePropertyRef: null,
      isPropertyOverview: false,
    });
  });
});
