import { describe, expect, it } from "vite-plus/test";

import { registerPresentedRoutes, workspaceTabRoutesOf } from "./workspace-overlay-routes";
import { workspaceTabNavigationState } from "./workspace/workspace-tab-navigation";

const available = {
  thread: () => true,
  draft: () => true,
  pullRequest: () => true,
  issue: () => true,
};
const routes = [
  { key: "home", name: "Home" },
  { key: "project", name: "NewTaskProject" },
  { key: "add", name: "AddProject" },
  { key: "new", name: "AddProjectNew" },
  { key: "sheet", name: "ThreadSettingsSheet" },
];

function openTab(keepPages: boolean) {
  const { workspace, overlays } = workspaceTabRoutesOf(routes, keepPages);
  return workspaceTabNavigationState(
    { routes: workspace },
    "threads",
    {},
    {
      columns: true,
      check: available,
      overlays,
    },
  ).routes.map((route) => route.name);
}

describe("opening a workspace tab over the new-chat flow", () => {
  registerPresentedRoutes(["ThreadSettingsSheet"]);

  it("drops the new-chat pages on a tab switch and keeps sheets on top", () => {
    expect(openTab(false)).toEqual(["Home", "ThreadSettingsSheet"]);
  });

  it("keeps an unsubmitted new-project form when a split expands", () => {
    expect(openTab(true)).toEqual([
      "Home",
      "NewTaskProject",
      "AddProject",
      "AddProjectNew",
      "ThreadSettingsSheet",
    ]);
  });
});
