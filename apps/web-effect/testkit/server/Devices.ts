import {
  DeviceHostUnavailableError,
  DeviceId,
  type DeviceSession,
  type DeviceSummary,
  type DevicePlatformAvailability,
  type DeviceServiceState,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
} from "@t3tools/contracts/device";
import { WS_METHODS } from "@t3tools/contracts/rpc";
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
  /** This machine's simulators and emulators; none unless set. */
  readonly devices?: ReadonlyArray<Omit<DeviceSummary, "hostId">>;
  /** Whether the device setup was walked through; it was unless set. */
  readonly onboardingCompleted?: boolean;
  /** How each host's device tools are doing; none is installing, starting or failed unless set. */
  readonly hostStatuses?: DeviceServiceState["hostStatuses"];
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
  let onboardingCompleted = options.onboardingCompleted ?? true;
  let devices: ReadonlyArray<DeviceSummary> = (options.devices ?? []).map((device) => ({
    ...device,
    hostId: LOCAL_DEVICE_HOST_ID,
  }));
  let sessions: ReadonlyArray<DeviceSession> = [];
  const stateOf = (): DeviceServiceState => ({
    supportsEasHosts: true,
    supportsSimlockHosts: true,
    hostStatus: enabled() ? "ready" : "disabled",
    hostStatuses: options.hostStatuses ?? {},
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
    devices,
    sessions,
    onboardingCompleted,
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
    if (input.onboardingCompleted !== undefined) onboardingCompleted = input.onboardingCompleted;
    return change();
  });
  const change = () => {
    revision += 1;
    states.push([stateOf()]);
    return stateOf();
  };
  const boot = (deviceId: string, booted: boolean) => {
    devices = devices.map((device) => (device.id === deviceId ? { ...device, booted } : device));
  };
  // Opening a device boots it and gives the thread a session on it, as the hub does.
  const open = (input: Omit<DeviceSession, "openedAt">) => {
    const session: DeviceSession = { ...input, openedAt: "2026-11-27T00:00:00.000Z" };
    sessions = [...sessions, session];
    boot(input.deviceId, true);
    change();
    return session;
  };
  const opens = answer(
    ctx.host,
    WS_METHODS.deviceOpen,
    ({ threadId, hostId, deviceId, platform }) =>
      open({ threadId, hostId: hostId ?? LOCAL_DEVICE_HOST_ID, deviceId, platform }),
  );
  const close = (
    threadId: DeviceSession["threadId"],
    hostId: string | undefined,
    deviceId: string | undefined,
  ) => {
    sessions = sessions.filter(
      (session) =>
        !(
          session.threadId === threadId &&
          session.hostId === (hostId ?? LOCAL_DEVICE_HOST_ID) &&
          (deviceId === undefined || session.deviceId === deviceId)
        ),
    );
    change();
  };
  answer(ctx.host, WS_METHODS.deviceClose, ({ threadId, hostId, deviceId, shutdown }) => {
    if (shutdown === true && deviceId !== undefined) boot(deviceId, false);
    close(threadId, hostId, deviceId);
  });
  answer(ctx.host, WS_METHODS.deviceDetail, ({ hostId, deviceId }) => ({
    hostId: hostId ?? LOCAL_DEVICE_HOST_ID,
    deviceId,
    settings: { appearance: "light" as const, textSize: "default" as const, reduceMotion: false },
    foregroundApp: null,
    readAt: "2026-11-27T00:00:00.000Z",
  }));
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
  return {
    configures,
    hostTests,
    opens,
    /** An agent opens `deviceId` for `threadId`, as its device tool does. */
    agentOpens: (threadId: DeviceSession["threadId"], deviceId: string) => {
      const device = devices.find((entry) => entry.id === deviceId);
      if (device === undefined) throw new Error(`no device ${deviceId}`);
      open({
        threadId,
        hostId: device.hostId,
        deviceId: DeviceId.make(deviceId),
        platform: device.platform,
      });
    },
    /** The agent's session on `deviceId` ends. */
    agentCloses: (threadId: DeviceSession["threadId"], deviceId: string) =>
      close(threadId, undefined, deviceId),
  };
};

export type FakeDevices = ReturnType<typeof install>;
