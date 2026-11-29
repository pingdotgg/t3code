import { describe, expect, it } from "@effect/vitest";

import {
  createPluginAuthoringGuide,
  loadAuthoringCatalog,
  searchAuthoringCatalog,
} from "./PluginAuthoring.ts";

describe("plugin authoring catalog", () => {
  it("finds the usage components and the data helpers behind them", async () => {
    const catalog = searchAuthoringCatalog(await loadAuthoringCatalog(), "usage limits");

    expect(catalog.components.map((component) => component.slot)).toContain(
      "component:components/usage/UsageLimits/LimitWindows",
    );
    expect(catalog.modules).toContainEqual(
      expect.objectContaining({
        id: "@t3tools/shared/usageLimits",
        export: "collectProviderUsageLimits",
      }),
    );
  });

  it("gives each component its props and a real call site", async () => {
    const [limitWindows] = searchAuthoringCatalog(
      await loadAuthoringCatalog(),
      "LimitWindows",
    ).components;

    expect(limitWindows?.props).toContain("windows");
    expect(limitWindows?.usage).toMatch(/<LimitWindows /);
  });

  it("returns nothing for a query that matches nothing", async () => {
    expect(searchAuthoringCatalog(await loadAuthoringCatalog(), "zzzz-no-such-thing")).toEqual({
      components: [],
      modules: [],
      server: [],
    });
  });

  it("includes search results only when given them", () => {
    expect(createPluginAuthoringGuide({}, "/plugins", [])).not.toHaveProperty("catalog");
    expect(
      createPluginAuthoringGuide({ topic: "catalog" }, "/plugins", [], {
        components: [],
        modules: [],
        server: [],
      }).catalog,
    ).toEqual({ components: [], modules: [], server: [] });
  });

  it("finds what a server plugin needs to react to a usage-limit stop", async () => {
    const { server } = searchAuthoringCatalog(
      await loadAuthoringCatalog(),
      "run.updated limitRecovery lastErrorClass ThreadManagementService",
      [
        {
          key: "t3/orchestration-v2/ThreadManagementService",
          pluginId: "t3.thread",
          members: ["dispatch", "getRunCount"],
          bindings: 1,
          enabled: true,
          lifecycle: false,
          scopes: [],
        },
      ],
    );
    const byName = (name: string) => server.find((entry) => entry.name === name);

    expect(byName("run.updated")?.shape).toContain("status:");
    expect(byName("thread.metadata.update")?.shape).toContain("limitRecovery:");
    expect(byName("t3/orchestration-v2/ThreadManagementService")?.shape).toContain("dispatch");
    expect(server.find((entry) => entry.name.startsWith("ThreadShell"))?.shape).toContain(
      '"usage_limit"',
    );
  });
});
