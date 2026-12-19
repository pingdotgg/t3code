import {
  type DeviceDetail,
  DeviceId,
  type DeviceServiceState,
  type DeviceSession,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { type DeviceTarget, DeviceApi, hostIdOf, host } from "./DeviceApi.ts";

export const MEMORY_DEVICE_STATE: DeviceServiceState = {
  hosts: [host("local", "This Mac", "local", true)],
  hostStatus: "ready",
  hostStatuses: { [hostIdOf("local")]: { status: "ready" } },
  devices: [
    {
      hostId: hostIdOf("local"),
      id: DeviceId.make("ios-17-pro"),
      platform: "ios",
      name: "iPhone 17 Pro",
      version: "iOS 26.1",
      booted: true,
      physical: false,
    },
    {
      hostId: hostIdOf("local"),
      id: DeviceId.make("pixel-9"),
      platform: "android",
      name: "Pixel 9",
      version: "Android 16",
      booted: false,
      physical: false,
    },
  ],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: false,
  hubBasePath: "/api/device-hub",
  revision: 1,
  supportsHostRetry: true,
};

/** Tests: device state seeded by `seed`, with opens, closes and settings applied in memory. */
export const makeMemory = (seed: DeviceServiceState = MEMORY_DEVICE_STATE) =>
  Layer.effect(
    DeviceApi,
    Effect.gen(function* () {
      const ref = yield* SubscriptionRef.make(seed);
      const bump = (f: (state: DeviceServiceState) => DeviceServiceState) =>
        SubscriptionRef.update(ref, (state) => ({ ...f(state), revision: state.revision + 1 }));
      const detail = (target: DeviceTarget): DeviceDetail => ({
        hostId: hostIdOf(target.hostId),
        deviceId: DeviceId.make(target.deviceId),
        settings: { appearance: "light", textSize: "default", reduceMotion: false },
        foregroundApp: null,
        readAt: "2026-11-27T00:00:00.000Z",
      });
      return DeviceApi.of({
        state: SubscriptionRef.changes(ref),
        list: Effect.fn("DeviceApiMemory.list")(() => Effect.void),
        configure: Effect.fn("DeviceApiMemory.configure")((input) =>
          bump((state) => ({
            ...state,
            ...(input.onboardingCompleted === undefined
              ? {}
              : { onboardingCompleted: input.onboardingCompleted }),
            ...(input.agentAccessEnabled === undefined
              ? {}
              : { agentAccessEnabled: input.agentAccessEnabled }),
            ...(input.enabled === undefined
              ? {}
              : { hostStatus: input.enabled ? "ready" : "disabled" }),
          })),
        ),
        open: Effect.fn("DeviceApiMemory.open")(({ threadId, hostId, deviceId, platform }) => {
          const session: DeviceSession = {
            threadId: threadId,
            hostId: hostIdOf(hostId),
            deviceId: DeviceId.make(deviceId),
            platform,
            openedAt: "2026-11-27T00:00:00.000Z",
          };
          return bump((state) => ({
            ...state,
            sessions: [...state.sessions, session],
            devices: state.devices.map((device) =>
              device.hostId === hostId && device.id === deviceId
                ? { ...device, booted: true }
                : device,
            ),
          })).pipe(Effect.as(session));
        }),
        close: Effect.fn("DeviceApiMemory.close")(({ threadId, hostId, deviceId, shutdown }) =>
          bump((state) => ({
            ...state,
            sessions: state.sessions.filter(
              (session) =>
                !(
                  session.threadId === threadId &&
                  session.hostId === hostId &&
                  session.deviceId === deviceId
                ),
            ),
            devices: state.devices.map((device) =>
              shutdown && device.hostId === hostId && device.id === deviceId
                ? { ...device, booted: false }
                : device,
            ),
          })),
        ),
        shutdown: Effect.fn("DeviceApiMemory.shutdown")(({ hostId, deviceId }) =>
          bump((state) => ({
            ...state,
            devices: state.devices.map((device) =>
              device.hostId === hostId && device.id === deviceId
                ? { ...device, booted: false }
                : device,
            ),
          })),
        ),
        detail: Effect.fn("DeviceApiMemory.detail")((target) => Effect.succeed(detail(target))),
        action: Effect.fn("DeviceApiMemory.action")((input) =>
          Effect.succeed(detail({ deviceId: input.deviceId, hostId: input.hostId ?? "local" })),
        ),
        hubAccess: Effect.fn("DeviceApiMemory.hubAccess")(() =>
          Effect.succeed({
            httpBase: "http://localhost/api/device-hub",
            wsBase: "ws://localhost/api/device-hub",
            query: {},
            credentials: true,
          }),
        ),
      });
    }),
  );

export const layerMemory = makeMemory();
