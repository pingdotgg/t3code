import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  DeviceOperationError,
  DeviceServiceState,
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
} from "./device.ts";
import { secretSettingsFields } from "./settings.ts";
const encodeState = Schema.encodeSync(DeviceServiceState);
const decodeState = Schema.decodeUnknownSync(DeviceServiceState);
const encodeOperationError = Schema.encodeSync(DeviceOperationError);
const decodeOperationError = Schema.decodeUnknownSync(DeviceOperationError);
// The host summary as clients decoded it before Expo hosts existed.
const decodeOlderState = Schema.decodeUnknownSync(
  Schema.Struct({
    hosts: Schema.Array(
      Schema.Struct({ id: Schema.String, kind: Schema.Literals(["local", "ssh"]) }),
    ),
  }),
);
// The operation error shape as clients decoded it before releaseAgeBlocked/releaseAgeCutoff existed.
const decodeOlderOperationError = Schema.decodeUnknownSync(
  Schema.TaggedStruct("DeviceOperationError", {
    operation: Schema.String,
    reason: Schema.Literals([
      "command_failed",
      "request_failed",
      "invalid_payload",
      "settings_failed",
      "hub_rejected",
      "package_manager_missing",
    ]),
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.Defect(),
  }),
);

describe("configured device hosts", () => {
  it("marks the Expo access token as a secret setting", () => {
    expect(secretSettingsFields(EasDeviceHostConfig)).toEqual(["accessToken"]);
    expect(secretSettingsFields(SimlockDeviceHostConfig)).toEqual(["agentToken"]);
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

  it("sends Expo and Simlock hosts where an older client does not look, and reads them back", () => {
    const wire = encodeState(state);
    expect(decodeOlderState(wire).hosts.map((host) => host.id)).toEqual(["local"]);
    expect(decodeState(wire).hosts).toEqual(state.hosts);
  });
});

describe("device operation error wire compatibility", () => {
  it("encodes release-age failures with a legacy reason so older clients decode them while current clients show the cutoff", () => {
    const error = new DeviceOperationError({
      operation: "update device tool",
      reason: "command_failed",
      exitCode: 1,
      releaseAgeBlocked: true,
      releaseAgeCutoff: "20/11/2026, 10:56:49 am",
      cause: null,
    });
    const wire = encodeOperationError(error);
    expect(decodeOlderOperationError(wire)).toMatchObject({
      _tag: "DeviceOperationError",
      operation: "update device tool",
      reason: "command_failed",
      exitCode: 1,
    });
    const decoded = decodeOperationError(wire);
    expect(decoded.releaseAgeBlocked).toBe(true);
    expect(decoded.releaseAgeCutoff).toBe("20/11/2026, 10:56:49 am");
    expect(decoded.message).toContain("min-release-age");
    expect(decoded.message).toContain("20/11/2026, 10:56:49 am");
  });
});
