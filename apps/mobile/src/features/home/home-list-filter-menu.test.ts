import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { homeListFilterEnvironments, homeAddProjectTarget } from "./home-list-filter-menu";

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
    isPinned: false,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments([
      { ...environment("env-studio", "Studio", true), displayUrl: "https://studio.example" },
      environment("env-laptop", "Laptop", false),
      environment("env-desk", "Desk", true),
    ]),
  ).toEqual([
    { environmentId: "env-desk", label: "Desk", connectionState: "connected", isPinned: false },
    {
      environmentId: "env-studio",
      label: "Studio",
      connectionState: "connected",
      isPinned: false,
      displayUrl: "https://studio.example",
    },
  ]);
});

it("adds projects only to connected environments with permission inside the current scope", () => {
  const desktop = "desktop" as EnvironmentId;
  const laptop = "laptop" as EnvironmentId;
  const guest = "guest" as EnvironmentId;
  const environments = homeListFilterEnvironments([
    environment(guest, "Guest", true),
    { ...environment(laptop, "Laptop", true), connectionState: "reconnecting" },
    environment(desktop, "Studio", true),
  ]);
  const permitted = new Set([desktop, laptop]);

  expect(homeAddProjectTarget(environments, permitted, null)).toBe(desktop);
  expect(homeAddProjectTarget(environments, permitted, desktop)).toBe(desktop);
  expect(homeAddProjectTarget(environments, permitted, laptop)).toBeNull();
  expect(homeAddProjectTarget(environments, permitted, guest)).toBeNull();
  expect(homeAddProjectTarget(environments, new Set(), null)).toBeNull();
});

it("maps environment machine kinds to symbols and falls back to server", () => {
  const laptop = "env-laptop" as EnvironmentId;
  const cloud = "env-cloud" as EnvironmentId;
  const unknown = "env-unknown" as EnvironmentId;
  const machineByEnvironmentId = new Map<EnvironmentId, EnvironmentMachineKind>([
    [laptop, "laptop"],
    [cloud, "cloud"],
  ]);

  expect(
    homeListFilterEnvironments(
      [
        environment(cloud, "Cloud", true),
        environment(laptop, "Laptop", true),
        environment(unknown, "Unknown", true),
      ],
      machineByEnvironmentId,
    ).map(({ environmentId, icon }) => ({ environmentId, icon })),
  ).toEqual([
    { environmentId: cloud, icon: "cloud" },
    { environmentId: laptop, icon: "laptopcomputer" },
    { environmentId: unknown, icon: "server.rack" },
  ]);
});
