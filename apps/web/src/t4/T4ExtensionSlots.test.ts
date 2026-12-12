import { describe, expect, it, vi } from "vite-plus/test";

import {
  createT4ExtensionSlotRegistry,
  type T4SidebarSectionContext,
  type T4WorkspacePanelContext,
} from "./T4ExtensionSlots";

const panelContext: T4WorkspacePanelContext = {
  environmentId: "env-1",
  workspaceRoot: "/repo",
  threadId: "thread-1",
};

const sidebarContext: T4SidebarSectionContext = {
  isSearchingThreads: false,
  isMobile: false,
  pathname: "/threads/thread-1",
};

describe("T4ExtensionSlots", () => {
  it("registers, orders deterministically, and unregisters workspace panels, sidebar sections, and settings tabs", () => {
    const registry = createT4ExtensionSlotRegistry();
    const onChange = vi.fn();
    const unsubscribe = registry.subscribe(onChange);

    const unregisterSecond = registry.register("workspace-panel", {
      id: "t4.policy.panel",
      kind: "policy-queue",
      label: "Decision Queue",
      order: 20,
      render: () => "policy-panel",
    });
    registry.register("workspace-panel", {
      id: "t4.website.panel",
      kind: "website-recipes",
      label: "Website Recipes",
      order: 10,
      isVisible: (ctx) => ctx.workspaceRoot !== null,
      render: () => "website-panel",
    });
    registry.register("workspace-panel", {
      id: "t4.default-order.panel",
      kind: "company-brain",
      label: "Company Brain",
      render: () => "brain-panel",
    });

    expect(registry.list("workspace-panel").map((slot) => slot.id)).toEqual([
      "t4.website.panel",
      "t4.policy.panel",
      "t4.default-order.panel",
    ]);
    expect(registry.findWorkspacePanelByKind("website-recipes")?.id).toBe("t4.website.panel");
    expect(registry.listVisibleWorkspacePanels(panelContext).map((slot) => slot.id)).toEqual([
      "t4.website.panel",
      "t4.policy.panel",
      "t4.default-order.panel",
    ]);
    expect(
      registry
        .listVisibleWorkspacePanels({ ...panelContext, workspaceRoot: null })
        .map((slot) => slot.id),
    ).toEqual(["t4.policy.panel", "t4.default-order.panel"]);

    const versionBeforeUnregister = registry.getVersion();
    unregisterSecond();
    // Unregister is idempotent and does not bump version twice.
    unregisterSecond();
    expect(registry.getVersion()).toBe(versionBeforeUnregister + 1);
    expect(registry.get("workspace-panel", "t4.policy.panel")).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(4);

    unsubscribe();
    registry.register("sidebar-section", {
      id: "t4.decision-banner",
      placement: "above-projects",
      label: "Pending Decisions",
      order: 5,
      isVisible: (ctx) => !ctx.isSearchingThreads,
      render: () => "decision-banner",
    });
    expect(onChange).toHaveBeenCalledTimes(4);
  });

  it("filters sidebar sections by placement and visibility predicate", () => {
    const registry = createT4ExtensionSlotRegistry();
    registry.register("sidebar-section", {
      id: "t4.bots",
      placement: "above-projects",
      label: "Teammates",
      order: 10,
      isVisible: (ctx) => !ctx.isSearchingThreads,
      render: () => "bots",
    });
    registry.register("sidebar-section", {
      id: "t4.queue",
      placement: "above-projects",
      label: "Decision Queue",
      order: 10,
      render: () => "queue",
    });
    registry.register("sidebar-section", {
      id: "t4.footer-status",
      placement: "footer",
      label: "Status",
      render: () => "footer",
    });

    // Equal order preserves registration sequence.
    expect(
      registry.listSidebarSections("above-projects", sidebarContext).map((slot) => slot.id),
    ).toEqual(["t4.bots", "t4.queue"]);
    expect(
      registry
        .listSidebarSections("above-projects", { ...sidebarContext, isSearchingThreads: true })
        .map((slot) => slot.id),
    ).toEqual(["t4.queue"]);
    expect(registry.listSidebarSections("footer", sidebarContext).map((slot) => slot.id)).toEqual([
      "t4.footer-status",
    ]);
  });

  it("filters settings tabs by group, path, and visibility", () => {
    const registry = createT4ExtensionSlotRegistry();
    registry.register("settings-tab", {
      id: "t4.settings.websites",
      path: "/settings/websites",
      label: "Website Access",
      group: "integrations",
      order: 20,
      searchTerms: ["recipes", "logins"],
      render: () => "websites",
    });
    registry.register("settings-tab", {
      id: "t4.settings.policy",
      path: "/settings/policy",
      label: "Policy & Decisions",
      group: "security",
      order: 10,
      render: () => "policy",
    });
    registry.register("settings-tab", {
      id: "t4.settings.hidden",
      path: "/settings/hidden",
      label: "Hidden",
      group: "security",
      isVisible: () => false,
      render: () => "hidden",
    });

    expect(registry.listSettingsTabs().map((tab) => tab.id)).toEqual([
      "t4.settings.policy",
      "t4.settings.websites",
    ]);
    expect(registry.listSettingsTabs("security").map((tab) => tab.id)).toEqual([
      "t4.settings.policy",
    ]);
    expect(registry.findSettingsTabByPath("/settings/websites")?.label).toBe("Website Access");
  });

  it("rejects duplicate slot ids, workspace panel kinds, and settings paths", () => {
    const registry = createT4ExtensionSlotRegistry();
    registry.register("workspace-panel", {
      id: "t4.panel.a",
      kind: "recipes",
      label: "Recipes",
      render: () => null,
    });
    expect(() =>
      registry.register("workspace-panel", {
        id: "t4.panel.a",
        kind: "other",
        label: "Other",
        render: () => null,
      }),
    ).toThrow(/Duplicate T4 workspace-panel slot id 't4\.panel\.a'/u);

    expect(() =>
      registry.register("workspace-panel", {
        id: "t4.panel.b",
        kind: "recipes",
        label: "Recipes 2",
        render: () => null,
      }),
    ).toThrow(/Duplicate T4 workspace-panel kind 'recipes'/u);

    registry.register("settings-tab", {
      id: "t4.tab.a",
      path: "/settings/policy",
      label: "Policy",
      group: "security",
      render: () => null,
    });
    expect(() =>
      registry.register("settings-tab", {
        id: "t4.tab.b",
        path: "/settings/policy",
        label: "Policy 2",
        group: "security",
        render: () => null,
      }),
    ).toThrow(/Duplicate T4 settings-tab path '\/settings\/policy'/u);
  });
});
