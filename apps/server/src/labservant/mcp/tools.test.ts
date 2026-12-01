import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "../../mcp/advertisedJsonSchema.ts";
import { LabServantToolkit } from "./tools.ts";

const tools = Object.values(LabServantToolkit.tools);

describe("LabServant MCP tools", () => {
  it("names every ls-manager command once and marks only the data-destroying ones destructive", () => {
    expect(tools.map((tool) => tool.name).toSorted()).toEqual(
      [
        "status",
        "environments",
        "environment_show",
        "environment_health",
        "clients",
        "branches",
        "jobs",
        "job",
        "job_wait",
        "logs",
        "tasks",
        "environment_create",
        "source_update",
        "test",
        "test_commit",
        "task_run",
        "artisan",
        "composer",
        "git",
        "environment_maintain",
        "dev_stack",
        "login_link",
        "open_on_host",
        "job_stop",
        "environment_remove",
        "test_database_reset",
        "client_switch",
        "import",
      ].toSorted(),
    );
    expect(
      tools
        .filter((tool) => Context.get(tool.annotations, Tool.Destructive))
        .map((tool) => tool.name),
    ).toEqual(["environment_remove", "test_database_reset", "client_switch"]);
    for (const tool of tools) expect(tool.description?.length ?? 0).toBeGreaterThan(20);
  });

  it("advertises every input schema as an object, as MCP clients require", () => {
    for (const tool of tools) expect(advertisedJsonSchema(tool)).toMatchObject({ type: "object" });
  });
});
