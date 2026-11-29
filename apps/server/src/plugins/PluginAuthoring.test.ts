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
    });
  });

  it("includes search results only when given them", () => {
    expect(createPluginAuthoringGuide({}, "/plugins", [])).not.toHaveProperty("catalog");
    expect(
      createPluginAuthoringGuide({ topic: "catalog" }, "/plugins", [], {
        components: [],
        modules: [],
      }).catalog,
    ).toEqual({ components: [], modules: [] });
  });
});
