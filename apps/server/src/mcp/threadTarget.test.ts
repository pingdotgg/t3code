import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";

import {
  resolveThreadTargetByName,
  threadTargetFailure,
  type ProjectTargetCandidate,
  type ThreadTargetCandidate,
} from "./threadTarget.ts";

const stackProject: ProjectTargetCandidate = {
  id: ProjectId.make("project:heyditto-stack"),
  title: "heyditto-stack",
  workspaceRoot: "/Users/dev/code/heyditto-stack",
  repositoryName: "heyditto-stack",
  repositoryDisplayName: "ditto-assistant/heyditto-stack",
};

const backendProject: ProjectTargetCandidate = {
  id: ProjectId.make("project:backend"),
  title: "Backend API",
  workspaceRoot: "/Users/dev/code/ditto-backend",
  repositoryName: "backend",
  repositoryDisplayName: "ditto-assistant/backend",
};

const appProject: ProjectTargetCandidate = {
  id: ProjectId.make("project:ditto-app"),
  title: "ditto-app",
  workspaceRoot: "/Users/dev/code/ditto-app",
  repositoryName: "ditto-app",
  repositoryDisplayName: "ditto-assistant/ditto-app",
};

const stackThread: ThreadTargetCandidate = {
  id: ThreadId.make("thread:stack-1"),
  projectId: stackProject.id,
  title: "Simplify thread targeting",
};

const releaseThread: ThreadTargetCandidate = {
  id: ThreadId.make("thread:release-1"),
  projectId: backendProject.id,
  title: "Release notes",
};

const releaseV2Thread: ThreadTargetCandidate = {
  id: ThreadId.make("thread:release-2"),
  projectId: appProject.id,
  title: "Release notes v2",
};

describe("resolveThreadTargetByName", () => {
  it("resolves exact thread titles case-insensitively and prefers exact over partial matches", () => {
    const resolved = resolveThreadTargetByName({
      query: "  release   notes ",
      threads: [releaseThread, releaseV2Thread, stackThread],
      projects: [stackProject, backendProject, appProject],
    });
    expect(resolved).toEqual({ _tag: "resolved", thread: releaseThread });
  });

  it("resolves a unique partial thread title when no exact match exists", () => {
    const resolved = resolveThreadTargetByName({
      query: "targeting",
      threads: [releaseThread, stackThread],
      projects: [stackProject, backendProject],
    });
    expect(resolved).toEqual({ _tag: "resolved", thread: stackThread });
  });

  it("resolves a project name to its single active thread by title, folder basename, or repository name", () => {
    for (const query of [
      "heyditto-stack",
      "HEYDITTO-STACK",
      "ditto-assistant/heyditto-stack",
      "ditto-backend",
      "backend",
    ]) {
      const resolved = resolveThreadTargetByName({
        query,
        threads: [stackThread, releaseThread],
        projects: [stackProject, backendProject],
      });
      expect(resolved, query).toEqual({
        _tag: "resolved",
        thread: query.includes("backend") ? releaseThread : stackThread,
      });
    }
  });

  it("deduplicates when a thread title and project name match the same single thread", () => {
    const sameNamedThread: ThreadTargetCandidate = {
      id: ThreadId.make("thread:same-name"),
      projectId: stackProject.id,
      title: "heyditto-stack",
    };
    const resolved = resolveThreadTargetByName({
      query: "heyditto-stack",
      threads: [sameNamedThread],
      projects: [stackProject],
    });
    expect(resolved).toEqual({ _tag: "resolved", thread: sameNamedThread });
  });

  it("reports ambiguous threads with close matches", () => {
    const resolution = resolveThreadTargetByName({
      query: "release",
      threads: [releaseThread, releaseV2Thread, stackThread],
      projects: [stackProject, backendProject, appProject],
    });
    expect(resolution._tag).toBe("ambiguous_threads");
    if (resolution._tag !== "ambiguous_threads") return;
    const error = threadTargetFailure("release", resolution, [
      stackProject,
      backendProject,
      appProject,
    ]);
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain('"Release notes" [Backend API] (id: thread:release-1)');
    expect(error.message).toContain('"Release notes v2" [ditto-app] (id: thread:release-2)');
  });

  it("reports ambiguous projects with close matches", () => {
    const resolution = resolveThreadTargetByName({
      query: "ditto",
      threads: [stackThread, releaseV2Thread],
      projects: [stackProject, appProject],
    });
    expect(resolution._tag).toBe("ambiguous_projects");
    if (resolution._tag !== "ambiguous_projects") return;
    const error = threadTargetFailure("ditto", resolution, [stackProject, appProject]);
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain('"heyditto-stack" (id: project:heyditto-stack)');
    expect(error.message).toContain('"ditto-app" (id: project:ditto-app)');
  });

  it("reports a project with multiple active threads and lists the close matches", () => {
    const secondStackThread: ThreadTargetCandidate = {
      id: ThreadId.make("thread:stack-2"),
      projectId: stackProject.id,
      title: "Fix CI pipeline",
    };
    const resolution = resolveThreadTargetByName({
      query: "heyditto-stack",
      threads: [stackThread, secondStackThread],
      projects: [stackProject],
    });
    expect(resolution._tag).toBe("ambiguous_project_threads");
    if (resolution._tag !== "ambiguous_project_threads") return;
    const error = threadTargetFailure("heyditto-stack", resolution, [stackProject]);
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain('Project "heyditto-stack" matches 2 active threads');
    expect(error.message).toContain('"Simplify thread targeting" (id: thread:stack-1)');
    expect(error.message).toContain('"Fix CI pipeline" (id: thread:stack-2)');
  });

  it("reports an empty project as thread_not_found", () => {
    const resolution = resolveThreadTargetByName({
      query: "heyditto-stack",
      threads: [releaseThread],
      projects: [stackProject, backendProject],
    });
    expect(resolution).toEqual({ _tag: "empty_project", project: stackProject });
    if (resolution._tag !== "empty_project") return;
    const error = threadTargetFailure("heyditto-stack", resolution, [stackProject, backendProject]);
    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain('Project "heyditto-stack" (project:heyditto-stack)');
  });

  it("bounds listed close matches when many threads match", () => {
    const manyThreads: Array<ThreadTargetCandidate> = Array.from({ length: 12 }, (_, index) => ({
      id: ThreadId.make(`thread:many-${index + 1}`),
      projectId: stackProject.id,
      title: `Deploy task ${index + 1}`,
    }));
    const resolution = resolveThreadTargetByName({
      query: "deploy",
      threads: manyThreads,
      projects: [stackProject],
    });
    expect(resolution._tag).toBe("ambiguous_threads");
    if (resolution._tag !== "ambiguous_threads") return;
    const error = threadTargetFailure("deploy", resolution, [stackProject]);
    expect(error.message).toContain("and 2 more");
  });

  it("returns not_found when nothing matches", () => {
    const resolution = resolveThreadTargetByName({
      query: "nonexistent-target",
      threads: [stackThread],
      projects: [stackProject],
    });
    expect(resolution).toEqual({ _tag: "not_found" });
  });
});
