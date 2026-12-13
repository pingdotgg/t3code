import { type DesktopEnvironmentBootstrap, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createDesktopBootstrapsReader } from "./desktopLocal";

describe("desktop local topology reads", () => {
  it("reuses snapshots when polling returns fresh objects for the same topology", () => {
    const secondary: DesktopEnvironmentBootstrap = {
      id: "wsl:default",
      label: "WSL",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
      bootstrapToken: "bootstrap-1",
    };
    let entries = [secondary];
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => entries.map((entry) => ({ ...entry })),
    }));

    const connected = reader.readSecondarySnapshot();
    expect(reader.readSecondarySnapshot()).toBe(connected);
    expect(reader.readResult()).toEqual({ _tag: "Success", primary: null, secondaries: connected });
    expect(reader.readSecondarySnapshot()).toBe(connected);

    entries = [];
    const empty = reader.readSecondarySnapshot();
    expect(empty).toEqual([]);
    expect(reader.readSecondarySnapshot()).toBe(empty);
  });

  it.each<Partial<DesktopEnvironmentBootstrap>>([
    { id: "wsl:Debian" },
    { label: "Renamed backend" },
    { runningDistro: "Debian" },
    { httpBaseUrl: "http://127.0.0.1:4001" },
    { wsBaseUrl: "ws://127.0.0.1:4001" },
    { bootstrapToken: "bootstrap-2" },
  ])("publishes bootstrap changes: %j", (change) => {
    let secondary: DesktopEnvironmentBootstrap = {
      id: "wsl:default",
      label: "WSL",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
      bootstrapToken: "bootstrap-1",
    };
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => [{ ...secondary }],
    }));
    const before = reader.readSecondarySnapshot();
    secondary = { ...secondary, ...change };
    const after = reader.readSecondarySnapshot();
    expect(after).not.toBe(before);
    expect(after).toEqual([secondary]);
    expect(reader.readSecondarySnapshot()).toBe(after);
  });

  it("separates the primary and secondary bootstraps from one read", () => {
    const secondary = {
      id: "wsl:Ubuntu",
      label: "WSL: Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
    };

    const primary = { ...secondary, id: PRIMARY_LOCAL_ENVIRONMENT_ID, label: "Windows" };
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => [primary, secondary],
    }));

    expect(reader.readResult()).toEqual({ _tag: "Success", primary, secondaries: [secondary] });
  });

  it("retains the last successful snapshot only until another read succeeds", () => {
    const secondary = {
      id: "wsl:Ubuntu",
      label: "WSL: Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
    };
    let readBootstraps = () => [secondary];
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => readBootstraps(),
    }));

    const connectedSnapshot = reader.readSecondarySnapshot();
    expect(connectedSnapshot).toEqual([secondary]);

    const cause = new Error("IPC unavailable");
    readBootstraps = () => {
      throw cause;
    };
    expect(reader.readResult()).toEqual({ _tag: "Failure", cause });
    expect(reader.readSecondarySnapshot()).toBe(connectedSnapshot);

    readBootstraps = () => [];
    expect(reader.readResult()).toEqual({ _tag: "Success", primary: null, secondaries: [] });
    const removedSnapshot = reader.readSecondarySnapshot();
    expect(removedSnapshot).toEqual([]);

    readBootstraps = () => {
      throw new Error("IPC unavailable again");
    };
    expect(reader.readSecondarySnapshot()).toBe(removedSnapshot);
  });
});
