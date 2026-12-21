import {
  DeviceHostUnavailableError,
  type DevicePlatformAvailability,
  type DeviceServiceState,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** The machines and accounts the server's device hub reaches. */
export interface DevicesOptions {
  /** SSH targets that answer, with what each offers; any other target times out. */
  readonly sshTargets?: Readonly<
    Record<
      string,
      { readonly local?: boolean; readonly platforms: ReadonlyArray<DevicePlatformAvailability> }
    >
  >;
}

/** iOS simulators here, and no Android SDK. */
export const IOS_ONLY: ReadonlyArray<DevicePlatformAvailability> = [
  { platform: "ios", available: true },
  { platform: "android", available: false, reason: "No Android SDK" },
];

/**
 * The server's device hub, on as its settings say, this machine offering iOS. SSH hosts are
 * checked by their target, Expo accounts sign in as expo-dev with one app, and a Simlock token is
 * accepted as `agent` at the gateway this machine points at.
 */
export const install = (ctx: ServerContext, options: DevicesOptions = {}) => {
  const enabled = () => ctx.host.serverConfig.settings.enableDeviceSupport;
  let revision = 0;
  const stateOf = (): DeviceServiceState => ({
    supportsEasHosts: true,
    supportsSimlockHosts: true,
    hostStatus: enabled() ? "ready" : "disabled",
    hostStatuses: {},
    hosts: [
      {
        id: LOCAL_DEVICE_HOST_ID,
        label: LOCAL_DEVICE_HOST_LABEL,
        kind: "local",
        platforms: IOS_ONLY,
        hubInstalled: enabled(),
        agentDeviceInstalled: enabled(),
      },
    ],
    devices: [],
    sessions: [],
    onboardingCompleted: true,
    agentAccessEnabled: ctx.host.serverConfig.settings.enableAgentDeviceAccess,
    hubBasePath: "/api/devices/hub",
    revision,
  });
  const states = subscription(ctx.host, WS_METHODS.subscribeDeviceState, () => [stateOf()]);
  answer(ctx.host, WS_METHODS.deviceList, () => stateOf());
  const configures = answer(ctx.host, WS_METHODS.deviceConfigure, (input) => {
    // The server keeps the switches in its settings, which stream to every client.
    if (input.enabled !== undefined || input.agentAccessEnabled !== undefined) {
      const settings = {
        ...ctx.host.serverConfig.settings,
        ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
        ...(input.agentAccessEnabled === undefined
          ? {}
          : { enableAgentDeviceAccess: input.agentAccessEnabled }),
      };
      ctx.host.serverConfig = { ...ctx.host.serverConfig, settings };
      ctx.host.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings } });
    }
    revision += 1;
    states.push([stateOf()]);
    return stateOf();
  });
  const hostTests = answer(ctx.host, WS_METHODS.deviceTestHost, (host) => {
    const target = options.sshTargets?.[host.target];
    return target === undefined
      ? Effect.fail(
          new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason: "ssh: connect to host timed out",
          }),
        )
      : Effect.succeed({
          id: host.id,
          label: host.label,
          kind: target.local === true ? ("local" as const) : ("ssh" as const),
          platforms: target.platforms,
          hubInstalled: true,
          agentDeviceInstalled: true,
        });
  });
  answer(ctx.host, WS_METHODS.deviceEasAccount, () => ({
    signedInAs: "expo-dev",
    credentialSource: "settings" as const,
    apps: [{ id: "app-1", fullName: "@expo-dev/demo" }],
  }));
  answer(ctx.host, WS_METHODS.deviceSimlockIdentity, (input) => ({
    gatewayUrl: input.gatewayUrl ?? "https://gateway.example.ts.net:4700",
    signedInAs: "agent",
    tokenSource: input.agentToken === undefined ? ("env" as const) : ("entered" as const),
  }));
  return { configures, hostTests };
};

export type FakeDevices = ReturnType<typeof install>;
