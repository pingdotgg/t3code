import { assert, it } from "@effect/vitest";
import {
  DeviceId,
  type DeviceServiceState,
  EnvironmentId,
  LOCAL_DEVICE_HOST_ID,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { freshDeviceSessions, trackingUserDeviceOpen } from "./agentOpenedDevices.ts";

const ENVIRONMENT = EnvironmentId.make("env-1");
const THREAD = ThreadId.make("thread-1");
const DEVICE = DeviceId.make("ios-17-pro");

const idle: DeviceServiceState = {
  hosts: [],
  hostStatus: "ready",
  hostStatuses: {},
  devices: [
    {
      hostId: LOCAL_DEVICE_HOST_ID,
      id: DEVICE,
      platform: "ios",
      name: "iPhone 17 Pro",
      version: "iOS 26.1",
      booted: true,
      physical: false,
    },
  ],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/devices/hub",
  revision: 1,
};
const opened: DeviceServiceState = {
  ...idle,
  sessions: [
    {
      threadId: THREAD,
      hostId: LOCAL_DEVICE_HOST_ID,
      deviceId: DEVICE,
      platform: "ios",
      openedAt: "2026-12-09T10:00:00.000Z",
    },
  ],
  revision: 2,
};

// The picker's own open streams back as a new session while it is still opening.
it.effect("a device the picker is opening is not taken as one the agent opened", () =>
  Effect.gen(function* () {
    const fresh = (tracked: boolean) => {
      const baselines = new Map();
      freshDeviceSessions(baselines, ENVIRONMENT, idle);
      const read = Effect.sync(() => freshDeviceSessions(baselines, ENVIRONMENT, opened));
      return tracked
        ? trackingUserDeviceOpen(
            { threadId: THREAD, hostId: LOCAL_DEVICE_HOST_ID, deviceId: DEVICE },
            read,
          )
        : read;
    };
    assert.lengthOf(yield* fresh(false), 1);
    assert.lengthOf(yield* fresh(true), 0);
  }),
);
