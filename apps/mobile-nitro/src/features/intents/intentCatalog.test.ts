import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { v2ThreadShell } from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { buildIntentCatalog } from "./intentCatalog.ts";

const environmentId = EnvironmentId.make("env-1");

describe("buildIntentCatalog", () => {
  it("counts a blocked goal as needing attention even while a command waits", () => {
    const thread = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      goal: { objective: "Ship", status: "blocked" },
      pendingBackgroundTasks: [{ taskId: "job", kind: "command", awaited: true }],
    });
    const catalog = buildIntentCatalog(
      {
        labels: new Map([[environmentId, "Laptop"]]),
        threads: [thread],
        projects: [],
        scheduledTasks: [],
      },
      new Date("2026-01-02T00:00:00Z"),
    );
    expect(catalog.agents).toEqual({ needYou: [thread.title], running: 0, failed: 0 });
  });

  it("offers only unarchived projects to Start Chat", () => {
    const catalog = buildIntentCatalog(
      {
        labels: new Map([[environmentId, "Laptop"]]),
        threads: [],
        projects: [
          { environmentId, id: "active", title: "Active", archivedAt: null },
          { environmentId, id: "archived", title: "Archived", archivedAt: "2026-01-01T00:00:00Z" },
          { environmentId, id: "legacy", title: "Legacy" },
        ],
        scheduledTasks: [],
      },
      new Date("2026-01-02T00:00:00Z"),
    );

    expect(catalog.projects.map((project) => project.projectId)).toEqual(["active", "legacy"]);
  });
});
