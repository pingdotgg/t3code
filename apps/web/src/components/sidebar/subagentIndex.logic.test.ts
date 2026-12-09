import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { indexSidebarSubagents, sidebarSubagentKey } from "./subagentIndex.logic";

function thread(id: string, environmentId: string): SidebarThreadSummary {
  return makeThreadFixture({
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make("project-1"),
  });
}

describe("indexSidebarSubagents", () => {
  const parent = thread("parent", "env-a");
  const task: SidebarThreadSummary = {
    ...thread("task", "env-b"),
    delegatedFrom: { environmentId: parent.environmentId, threadId: parent.id, title: "Parent" },
  };

  it("nests a delegated task the shell store lists under its parent", () => {
    // The shell store keys delegated tasks with its own thread key (environment NUL thread id).
    const delegated = new Set([
      threadKey({ environmentId: task.environmentId, threadId: task.id }),
    ]);
    const index = indexSidebarSubagents([parent, task], delegated);
    expect(index.childrenByParent.get(sidebarSubagentKey(parent))).toEqual([task]);
    expect(index.parentByChild.get(sidebarSubagentKey(task))).toBe(sidebarSubagentKey(parent));
  });

  it("leaves a delegated task the shell store does not list under its parent on its own", () => {
    const index = indexSidebarSubagents([parent, task], new Set());
    expect(index.childrenByParent.size).toBe(0);
    expect(index.parentByChild.size).toBe(0);
  });

  it("does not match the sidebar's scoped key against the shell store's set", () => {
    const index = indexSidebarSubagents([parent, task], new Set([sidebarSubagentKey(task)]));
    expect(index.childrenByParent.size).toBe(0);
  });
});
