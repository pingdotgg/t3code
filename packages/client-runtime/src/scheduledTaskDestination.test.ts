import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { scheduledTaskDestinationRows } from "./scheduledTaskDestination.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");

function shell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: envA,
    projectId: projectA,
    title: id,
    updatedAt: "2026-12-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { kind: "root" },
    ...overrides,
  } as EnvironmentThreadShell;
}

describe("scheduledTaskDestinationRows", () => {
  it("lists the bound thread first, then matching project threads newest first", () => {
    const boundId = ThreadId.make("thread-bound");
    const threads = [
      shell("thread-older", { title: "Café notes", updatedAt: "2026-12-09T00:00:00.000Z" }),
      shell("thread-bound", {
        title: "Release notes draft",
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      shell("thread-newer", { title: "   ", updatedAt: "2026-12-10T12:00:00.000Z" }),
      shell("thread-archived", { archivedAt: "2026-12-10T00:00:00.000Z" }),
      shell("thread-other-project", { projectId: projectB }),
      shell("thread-other-env", { environmentId: envB }),
    ];

    expect(
      scheduledTaskDestinationRows(threads, {
        environmentId: envA,
        projectId: projectA,
        current: { id: boundId, title: "Release notes draft" },
        query: "",
        untitledTitle: "Untitled thread",
      }),
    ).toEqual([
      { id: boundId, title: "Release notes draft" },
      { id: ThreadId.make("thread-newer"), title: "Untitled thread" },
      { id: ThreadId.make("thread-older"), title: "Café notes" },
    ]);

    expect(
      scheduledTaskDestinationRows(threads, {
        environmentId: envA,
        projectId: projectA,
        current: { id: boundId, title: "Release notes draft" },
        query: "cafe",
        untitledTitle: "Untitled thread",
      }),
    ).toEqual([{ id: ThreadId.make("thread-older"), title: "Café notes" }]);
  });
});
