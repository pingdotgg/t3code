import { describe, expect, it } from "vite-plus/test";

import {
  clampVisibleItems,
  DEFAULT_VISIBLE_ITEMS,
  groupModuleRuns,
  isDefaultLayout,
  isDefaultOrder,
  MAX_VISIBLE_ITEMS,
  MIN_VISIBLE_ITEMS,
  moveModule,
  resetLayout,
  resolveLayout,
  resolveModuleOrder,
  setModuleDisplay,
  setModuleShowWhenCollapsed,
  setModuleVisible,
  setShowThreadDetailsByDefault,
  THREAD_DETAILS_MODULE_IDS,
  type ThreadDetailsModuleId,
  toStoredLayout,
  visibleModulesForDensity,
  visibleModulesWhenCollapsed,
} from "./layoutModel";

describe("thread details layout model", () => {
  it("starts from the same module ids and defaults as the current card", () => {
    const config = resetLayout();
    expect(config.version).toBe(1);
    expect([...config.order]).toEqual([...THREAD_DETAILS_MODULE_IDS]);
    expect(config.modules.environment.group).toBe("workspace");
    expect(config.modules.branch.group).toBe("versionControl");
    expect(config.modules.servers.group).toBeNull();
    expect(config.modules.tasks.visible).toBe(false);
    expect(config.modules.context.visible).toBe(false);
    expect(config.modules.servers.visible).toBe(true);
    expect(config.modules.environment.showWhenCollapsed).toBe(false);
    expect(config.modules.scripts.showWhenCollapsed).toBe(true);
    expect(config.modules.context.display).toEqual({ kind: "contextBar", style: "filled" });
    expect(config.modules.branch.display).toEqual({
      kind: "rowDensity",
      density: "comfortable",
    });
    expect(config.modules.scripts.display).toEqual({ kind: "scripts", display: "rows" });
    expect(config.modules.servers.display).toEqual({
      kind: "collection",
      visibleItems: DEFAULT_VISIBLE_ITEMS,
      overflow: "scroll",
    });
    expect(config.showThreadDetailsByDefault).toBe(true);
    expect(isDefaultLayout(config)).toBe(true);
  });

  it("keeps unknown ids out of the order, dedupes, and places missing modules near their default neighbor", () => {
    expect(
      resolveModuleOrder(["relationships", "retired", "environment", "branch", "relationships"]),
    ).toEqual([
      "relationships",
      "tasks",
      "usage",
      "context",
      "machineLoad",
      "environment",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
    ]);
    expect(resolveModuleOrder("not an array")).toEqual([...THREAD_DETAILS_MODULE_IDS]);
  });

  it("sanitizes untrusted stored values instead of trusting their types", () => {
    const config = resolveLayout({
      order: ["usage", "usage", "unknown", "context"],
      modules: {
        usage: { visible: "yes", showWhenCollapsed: false, display: { kind: "none" } },
        context: {
          visible: true,
          display: { kind: "contextBar", style: "unsupported" },
        },
        scripts: { display: { kind: "scripts", display: "chips" } },
        servers: {
          display: { kind: "collection", visibleItems: 999, overflow: "dropdown" },
        },
        branch: { display: { kind: "rowDensity", density: "compact" } },
        environment: { visible: false },
      },
      showThreadDetailsByDefault: "false",
    });
    expect(config.order[0]).toBe("environment");
    expect(config.order.indexOf("usage")).toBeLessThan(config.order.indexOf("context"));
    expect(config.order).toHaveLength(THREAD_DETAILS_MODULE_IDS.length);
    expect(config.modules.usage.visible).toBe(false);
    expect(config.modules.usage.showWhenCollapsed).toBe(false);
    expect(config.modules.context.display).toEqual({ kind: "contextBar", style: "filled" });
    expect(config.modules.scripts.display).toEqual({ kind: "scripts", display: "chips" });
    expect(config.modules.servers.display).toEqual({
      kind: "collection",
      visibleItems: MAX_VISIBLE_ITEMS,
      overflow: "dropdown",
    });
    expect(config.modules.branch.display).toEqual({ kind: "rowDensity", density: "compact" });
    expect(config.modules.environment.visible).toBe(false);
    expect(config.showThreadDetailsByDefault).toBe(true);
  });

  it("writes only overrides and round-trips back to the same config", () => {
    const config = resolveLayout({
      order: ["context", "environment"],
      modules: {
        context: { visible: true, display: { kind: "contextBar", style: "thin" } },
        environment: { visible: true },
      },
      showThreadDetailsByDefault: false,
    });
    const stored = toStoredLayout(config);
    expect(stored.order?.slice(0, 3)).toEqual(["context", "machineLoad", "environment"]);
    expect(Object.keys(stored.modules ?? {})).toEqual(["context"]);
    expect(stored.modules?.context).toEqual({
      visible: true,
      display: { kind: "contextBar", style: "thin" },
    });
    expect(stored.showThreadDetailsByDefault).toBe(false);
    expect(resolveLayout(stored)).toEqual(config);
    expect(toStoredLayout(resetLayout())).toEqual({});
  });

  it("moves a module to a target position, ignores no-ops, and can move it back", () => {
    const config = resetLayout();
    const moved = moveModule(config, "usage", "environment");
    expect(moved.order[0]).toBe("usage");
    expect(moveModule(config, "environment", "environment")).toBe(config);
    expect(moveModule(config, "unknown" as unknown as ThreadDetailsModuleId, "environment")).toBe(
      config,
    );
    const restored = moveModule(resolveLayout(toStoredLayout(moved)), "usage", "tasks");
    expect(isDefaultOrder(restored.order)).toBe(true);
  });

  it("updates one module without mutating the previous config", () => {
    const config = resetLayout();
    const visible = setModuleVisible(config, "tasks", true);
    expect(config.modules.tasks.visible).toBe(false);
    expect(visible.modules.tasks.visible).toBe(true);
    const collapsed = setModuleShowWhenCollapsed(visible, "servers", true);
    expect(collapsed.modules.servers.showWhenCollapsed).toBe(true);
    expect(visible.modules.servers.showWhenCollapsed).toBe(false);
    const display = setModuleDisplay(collapsed, "scripts", {
      kind: "scripts",
      display: "chips",
    });
    expect(display.modules.scripts.display).toEqual({ kind: "scripts", display: "chips" });
    // A display from a different module kind is refused rather than half-applied.
    expect(setModuleDisplay(display, "scripts", { kind: "none" })).toBe(display);
    const preference = setShowThreadDetailsByDefault(display, false);
    expect(preference.showThreadDetailsByDefault).toBe(false);
    expect(display.showThreadDetailsByDefault).toBe(true);
    expect(isDefaultLayout(preference)).toBe(false);
  });

  it("renders hidden modules never, and collapsed modules only when opted in", () => {
    const config = setModuleVisible(resetLayout(), "usage", true);
    expect(visibleModulesForDensity(config, "full")).toContain("usage");
    expect(visibleModulesForDensity(config, "compact")).toContain("usage");
    expect(visibleModulesWhenCollapsed(config)).toContain("usage");
    expect(visibleModulesWhenCollapsed(config)).not.toContain("environment");
    expect(visibleModulesForDensity(config, "essential")).toEqual(visibleModulesWhenCollapsed(config));
    expect(visibleModulesForDensity(resetLayout(), "full")).not.toContain("usage");
  });

  it("groups adjacent modules by their group and keeps ungrouped ones separate", () => {
    const runs = groupModuleRuns(resetLayout());
    expect(runs[0]).toMatchObject({ group: "workspace", ids: ["environment", "openIn", "scripts"] });
    expect(runs[1]).toMatchObject({
      group: "versionControl",
      ids: ["branch", "git", "repositories"],
    });
    expect(runs[2]).toMatchObject({ group: null, ids: ["servers"] });
    expect(runs.at(-1)).toMatchObject({ group: null, ids: ["machineLoad"] });
    const moved = moveModule(resetLayout(), "branch", "environment");
    const split = groupModuleRuns(moved);
    expect(split[0]).toMatchObject({ group: "versionControl", ids: ["branch"] });
    expect(split[1]).toMatchObject({ group: "workspace", ids: ["environment", "openIn", "scripts"] });
  });

  it("clamps visible items into the supported range", () => {
    expect(clampVisibleItems(0)).toBe(MIN_VISIBLE_ITEMS);
    expect(clampVisibleItems(999)).toBe(MAX_VISIBLE_ITEMS);
    expect(clampVisibleItems(4.6)).toBe(5);
    expect(clampVisibleItems(Number.NaN)).toBe(DEFAULT_VISIBLE_ITEMS);
  });
});
