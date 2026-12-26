import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { buildIntentCatalog } from "./intentCatalog.ts";

const environmentId = EnvironmentId.make("env-1");

describe("buildIntentCatalog", () => {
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
