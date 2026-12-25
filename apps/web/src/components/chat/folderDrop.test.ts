import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "@t2code/client-runtime/connection";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { canFallbackLocalFileToPath, folderDropTarget } from "./folderDrop";

const environmentId = EnvironmentId.make("saved-local");
const base = { environmentId, label: "server" };
const savedServer = (httpBaseUrl: string, connectionId = "saved-1") => ({
  target: new BearerConnectionTarget({ ...base, connectionId }),
  httpBaseUrl,
});
const thinClient = {
  localEnvironmentDisabled: true,
  environmentId,
  primaryEnvironmentId: null,
  isDesktopRenderer: true,
  primaryRunsInWsl: false,
};

describe("folderDropTarget", () => {
  it.each([
    [
      "the bundled primary",
      {
        ...thinClient,
        localEnvironmentDisabled: false,
        primaryEnvironmentId: environmentId,
        connection: null,
      },
      "local",
    ],
    [
      "the bundled primary running in WSL",
      {
        ...thinClient,
        localEnvironmentDisabled: false,
        primaryEnvironmentId: environmentId,
        primaryRunsInWsl: true,
        connection: null,
      },
      { wslBackendId: "primary" },
    ],
    [
      "a saved loopback server on desktop",
      { ...thinClient, connection: savedServer("http://127.0.0.1:3772") },
      "local",
    ],
    [
      "a saved loopback server when an upload would work instead",
      {
        ...thinClient,
        trustSavedLoopback: false,
        connection: savedServer("http://127.0.0.1:3772"),
      },
      "remote",
    ],
    [
      "a saved LAN server",
      { ...thinClient, connection: savedServer("http://192.168.1.20:3772") },
      "remote",
    ],
    [
      "a saved loopback server in a browser",
      { ...thinClient, isDesktopRenderer: false, connection: savedServer("http://localhost:3772") },
      "remote",
    ],
    [
      "a desktop WSL backend",
      { ...thinClient, connection: savedServer("http://127.0.0.1:3774", "local:wsl:Ubuntu") },
      { wslBackendId: "wsl:Ubuntu" },
    ],
    [
      "a saved LAN server matching the host environment id",
      {
        ...thinClient,
        hostEnvironmentId: environmentId,
        connection: savedServer("http://192.168.1.20:3772"),
      },
      "local",
    ],
    [
      "an SSH forward on loopback",
      {
        ...thinClient,
        connection: {
          target: new SshConnectionTarget({ ...base, connectionId: "ssh-1" }),
          httpBaseUrl: "http://127.0.0.1:41000",
        },
      },
      "remote",
    ],
    [
      "a relay connection",
      {
        ...thinClient,
        connection: {
          target: new RelayConnectionTarget(base),
          httpBaseUrl: "https://relay.t2.codes",
        },
      },
      "remote",
    ],
    ["an unprepared connection", { ...thinClient, connection: null }, "remote"],
  ] as const)("targets %s", (_name, input, expected) => {
    expect(folderDropTarget(input)).toEqual(expected);
  });
});

describe("canFallbackLocalFileToPath", () => {
  const allowed = {
    runtimeMode: "full-access" as const,
    runtimeModeCeilingDenial: undefined,
    runtimeModeLimits: [],
    canInsertComposerText: true,
    target: "local" as const,
  };

  it.each([
    ["local full-access", allowed, true],
    ["WSL full-access", { ...allowed, target: { wslBackendId: "wsl:Ubuntu" } }, true],
    ["remote environment", { ...allowed, target: "remote" as const }, false],
    ["auto mode", { ...allowed, runtimeMode: "auto" as const }, false],
    ["supervised mode", { ...allowed, runtimeMode: "approval-required" as const }, false],
    ["auto-accept-edits mode", { ...allowed, runtimeMode: "auto-accept-edits" as const }, false],
    [
      "managed ceiling denial",
      { ...allowed, runtimeModeCeilingDenial: "Org limits threads to Auto." },
      false,
    ],
    [
      "provider folder limit on full-access",
      {
        ...allowed,
        runtimeModeLimits: [{ mode: "full-access" as const, reason: "project-settings" as const }],
      },
      false,
    ],
    ["composer cannot accept text", { ...allowed, canInsertComposerText: false }, false],
  ] as const)("handles %s", (_label, input, expected) => {
    expect(canFallbackLocalFileToPath(input)).toBe(expected);
  });
});
