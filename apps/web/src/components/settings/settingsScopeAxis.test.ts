import {
  connectionCatalogDisplayUrl,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";
import {
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsScopeEnvironmentAddress,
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

  it("displays an SSH host without a username as the bare hostname", () => {
    const environmentId = EnvironmentId.make("ssh-build");
    const displayUrl = connectionCatalogDisplayUrl({
      target: new SshConnectionTarget({
        environmentId,
        label: "Build",
        connectionId: "ssh-1",
      }),
      profile: Option.some(
        new SshConnectionProfile({
          connectionId: "ssh-1",
          environmentId,
          label: "Build",
          target: {
            alias: "build-host",
            hostname: "build-host",
            username: null,
            port: null,
          },
        }),
      ),
      enabled: true,
    });
    expect(settingsScopeEnvironmentAddress({ environmentId, label: "Build", displayUrl })).toBe(
      "build-host",
    );
  });
});
