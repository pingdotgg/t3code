import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "./auth.ts";
import {
  DeviceServiceState,
  EasDeviceHostConfig,
  NamespaceDeviceHostConfigs,
  SimlockDeviceHostConfig,
} from "./device.ts";
import {
  requiredScopesForServerSettingsPatch,
  secretSettingsFields,
  ServerSettings,
} from "./settings.ts";
const encodeState = Schema.encodeSync(DeviceServiceState);
const decodeSettings = Schema.decodeSync(ServerSettings);
const decodeNamespaceHosts = Schema.decodeUnknownSync(NamespaceDeviceHostConfigs);
const decodeState = Schema.decodeUnknownSync(DeviceServiceState);
// The host summary as clients decoded it before Expo hosts existed.
const decodeOlderState = Schema.decodeUnknownSync(
  Schema.Struct({
    hosts: Schema.Array(
      Schema.Struct({ id: Schema.String, kind: Schema.Literals(["local", "ssh"]) }),
    ),
  }),
);

describe("configured device hosts", () => {
  it("marks the Expo access token as a secret setting", () => {
    expect(secretSettingsFields(EasDeviceHostConfig)).toEqual(["accessToken"]);
    expect(secretSettingsFields(SimlockDeviceHostConfig)).toEqual(["agentToken"]);
  });
});

describe("Namespace device hosts", () => {
  const host = { kind: "namespace", id: "namespace", label: "Namespace Macs" };

  it("reads a host with only a label, and its optional instance, label filter, and nsc path", () => {
    expect(decodeNamespaceHosts([host])).toEqual([host]);
    const pinned = {
      ...host,
      instanceId: "tkbgdh6fp4seo",
      labelFilter: "verify-ios=vios-p22-driver",
      nscBinary: "/home/me/.local/bin/nsc",
    };
    expect(decodeNamespaceHosts([pinned])).toEqual([pinned]);
    expect(() => decodeNamespaceHosts([host, { ...host, label: "Again" }])).toThrow(/unique/);
    expect(() => decodeNamespaceHosts([{ ...host, id: "local" }])).toThrow();
  });

  it("defaults to none in settings saved before Namespace hosts", () => {
    expect(decodeSettings({}).namespaceDeviceHosts).toEqual([]);
  });

  it("needs provider authority to choose the nsc executable the server runs", () => {
    expect(
      requiredScopesForServerSettingsPatch({
        namespaceDeviceHosts: [{ kind: "namespace", id: "namespace", label: "Macs" }],
      }),
    ).toEqual([AuthSettingsWriteScope]);
    expect(
      requiredScopesForServerSettingsPatch({
        namespaceDeviceHosts: [
          { kind: "namespace", id: "namespace", label: "Macs", nscBinary: "/tmp/nsc" },
        ],
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });
});

describe("device state for clients from before Expo hosts", () => {
  const summary = {
    label: "Host",
    platforms: [],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const state = {
    hosts: [
      { ...summary, id: "local", kind: "local" as const },
      { ...summary, id: "eas", kind: "eas" as const },
      { ...summary, id: "pool", kind: "simlock" as const },
      { ...summary, id: "macs", kind: "namespace" as const },
    ],
    hostStatus: "ready" as const,
    hostStatuses: {},
    devices: [],
    sessions: [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };

  it("sends Expo, Simlock, and Namespace hosts where an older client does not look, and reads them back", () => {
    const wire = encodeState(state);
    expect(decodeOlderState(wire).hosts.map((host) => host.id)).toEqual(["local"]);
    expect(decodeState(wire).hosts).toEqual(state.hosts);
  });

  it("reads state from a server that sends no Namespace hosts", () => {
    const { namespaceHosts: _, ...older } = encodeState(state);
    expect(decodeState(older).hosts.map((host) => host.kind)).toEqual(["local", "eas", "simlock"]);
  });
});
