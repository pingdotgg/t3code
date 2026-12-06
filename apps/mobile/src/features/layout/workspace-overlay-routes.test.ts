import { describe, expect, it } from "vite-plus/test";

import {
  isPresentedWorkspaceRoute,
  registerPresentedRoutes,
  workspaceRoutesOf,
} from "./workspace-overlay-routes";

describe("workspace routes on a tab switch", () => {
  it("lets new-chat pages leave with the tab while sheets stay on top", () => {
    registerPresentedRoutes(["ThreadSettingsSheet"]);
    const routes = [
      { name: "Home" },
      { name: "NewTaskProject" },
      { name: "NewTaskEnvironment" },
      { name: "ThreadSettingsSheet" },
    ];

    const { workspace, overlays } = workspaceRoutesOf(routes, isPresentedWorkspaceRoute);

    expect(workspace.map((route) => route.name)).toEqual([
      "Home",
      "NewTaskProject",
      "NewTaskEnvironment",
    ]);
    expect(overlays.map((route) => route.name)).toEqual(["ThreadSettingsSheet"]);
  });
});
