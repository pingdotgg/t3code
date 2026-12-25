import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  projectListScope,
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsScopeEnvironmentLabels,
} from "./settingsScopeAxis";

describe("settings scope axes", () => {
  it("drops a checkout narrowing from older links when either axis changes", () => {
    const checkout = { project: "app", checkout: "app@first", machine: "first" };
    expect(selectEnvironmentAxis(checkout, "second")).toEqual({
      project: "app",
      machine: "second",
    });
    expect(selectProjectAxis(checkout, "app")).toEqual({ project: "app", machine: "first" });
  });

  it("tells apart environments that share both a name and an address", () => {
    const devbox = (environmentId: string) => ({
      environmentId: EnvironmentId.make(environmentId),
      label: "devbox",
      displayUrl: "http://devbox:3773",
    });
    const environments = [devbox("old"), devbox("new")];
    expect(environments.map((env) => settingsScopeEnvironmentLabels(env, environments))).toEqual([
      { primary: "devbox", secondary: "old" },
      { primary: "devbox", secondary: "new" },
    ]);
  });

  it("leads back to the project list only from a picked project's Projects page", () => {
    const picked = { project: "app", checkout: "app@first", machine: "first" };
    expect(projectListScope("/settings/projects", picked)).toEqual({ machine: "first" });
    expect(projectListScope("/settings/projects/", picked)).toEqual({ machine: "first" });
    // Elsewhere the picked project carries over to Projects, and the list needs no way back.
    expect(projectListScope("/settings/general", picked)).toBeNull();
    expect(projectListScope("/settings/projects", { machine: "first" })).toBeNull();
  });
});
