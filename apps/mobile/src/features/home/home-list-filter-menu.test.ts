import type { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { findAppBarMenuItem } from "../../components/ui/menuActionItems";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import {
  buildHomeListFilterMenuItems,
  homeListFilterEnvironments,
  keepHomeListFilterMenuEnvironments,
} from "./home-list-filter-menu";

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

it("filters to an environment whose ID is all instead of resetting on Android", () => {
  const changes: (EnvironmentId | null)[] = [];
  const items = buildHomeListFilterMenuItems({
    environments: [{ environmentId: "all" as EnvironmentId, label: "Alpha" }],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: (environmentId) => changes.push(environmentId),
    onProjectChange: () => {},
  });
  findAppBarMenuItem(items, "environment:all")?.onPress();
  expect(changes).toEqual(["all"]);
});

it("keeps the menu's environments while only connection states change", () => {
  const before = keepHomeListFilterMenuEnvironments(undefined, [
    environment("env-desk", "Desk", true),
  ]);
  const reconnecting: WorkspaceEnvironment = {
    ...environment("env-desk", "Desk", true),
    connectionState: "reconnecting",
  };

  expect(keepHomeListFilterMenuEnvironments(before, [reconnecting])).toBe(before);
  expect(
    keepHomeListFilterMenuEnvironments(before, [environment("env-desk", "Office", true)]),
  ).toEqual([{ environmentId: "env-desk", label: "Office", connectionState: "connected" }]);
});
