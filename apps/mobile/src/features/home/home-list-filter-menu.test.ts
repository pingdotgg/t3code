import type { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { buildHomeListFilterMenuItems, homeListFilterEnvironments } from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments([
      environment("env-studio", "Studio", true),
      environment("env-laptop", "Laptop", false),
      environment("env-desk", "Desk", true),
    ]),
  ).toEqual([
    { environmentId: "env-desk", label: "Desk", connectionState: "connected" },
    { environmentId: "env-studio", label: "Studio", connectionState: "connected" },
  ]);
});

it("offers a switch for the tag filter only when an environment hides tags", () => {
  const base = {
    environments: [],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: () => {},
    onProjectChange: () => {},
  };
  expect(buildHomeListFilterMenuItems(base).map((item) => item.id)).toEqual(["environment"]);

  const onToggle = vi.fn();
  const tags = buildHomeListFilterMenuItems({
    ...base,
    tagFilter: { hiding: true, tags: ["studio", "private"], onToggle },
  }).find((item) => item.id === "tags");
  const show = tags !== undefined && "items" in tags ? tags.items[0] : undefined;
  expect(show).toMatchObject({
    title: "Show tagged threads",
    subtitle: "Hidden tags: studio, private",
    selected: false,
  });
  if (show !== undefined && "onPress" in show) show.onPress();
  expect(onToggle).toHaveBeenCalledOnce();
});
