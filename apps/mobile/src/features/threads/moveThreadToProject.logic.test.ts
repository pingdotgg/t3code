import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { legacyThreadMoveTargets } from "./moveThreadToProject.logic";

const environmentId = EnvironmentId.make("environment-1");

function project(id: string): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/repo/${id}`,
    archivedAt: null,
  } as unknown as EnvironmentProject;
}

const projects = [project("source"), project("target")];

const thread = {
  environmentId,
  projectId: ProjectId.make("source"),
  lineage: {
    rootThreadId: ThreadId.make("thread-1"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  handoff: null,
  archivedAt: null,
} satisfies Pick<
  EnvironmentThreadShell,
  "environmentId" | "projectId" | "lineage" | "handoff" | "archivedAt"
>;

function config(capabilities: {
  readonly threadMoveToProject?: boolean;
  readonly threadWorkspaceMoves?: boolean;
}) {
  return { environment: { capabilities }, scratchWorkspaceRoot: null } as unknown as Parameters<
    typeof legacyThreadMoveTargets
  >[0]["config"];
}

const legacyServer = config({ threadMoveToProject: true });

function targetIds(input: Partial<Parameters<typeof legacyThreadMoveTargets>[0]>) {
  return legacyThreadMoveTargets({
    thread,
    projects,
    config: legacyServer,
    permitted: true,
    ...input,
  }).map((target) => target.id);
}

describe("legacyThreadMoveTargets", () => {
  it("offers other projects on a server without workspace moves", () => {
    expect(targetIds({})).toEqual(["target"]);
  });

  it("defers to workspace moves even when this connection may not use them", () => {
    expect(
      targetIds({ config: config({ threadMoveToProject: true, threadWorkspaceMoves: true }) }),
    ).toEqual([]);
  });

  it("needs the server's project move and this connection's permission", () => {
    expect(targetIds({ config: config({}) })).toEqual([]);
    expect(targetIds({ config: undefined })).toEqual([]);
    expect(targetIds({ permitted: false })).toEqual([]);
  });

  it("skips subagents, archived threads and threads mid-handoff", () => {
    expect(
      targetIds({
        thread: { ...thread, lineage: { ...thread.lineage, relationshipToParent: "subagent" } },
      }),
    ).toEqual([]);
    expect(targetIds({ thread: { ...thread, archivedAt: "2026-12-01T00:00:00.000Z" } })).toEqual(
      [],
    );
    expect(
      targetIds({
        thread: {
          ...thread,
          handoff: { state: "pending" } as unknown as EnvironmentThreadShell["handoff"],
        },
      }),
    ).toEqual([]);
    expect(
      targetIds({
        thread: {
          ...thread,
          handoff: { state: "failed" } as unknown as EnvironmentThreadShell["handoff"],
        },
      }),
    ).toEqual(["target"]);
  });
});
