import {
  type DeviceActionInput,
  type DeviceCloseInput,
  type DeviceConfigureInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceError,
  DeviceHostId,
  DeviceId,
  type DeviceOpenInput,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceShutdownInput,
  type DeviceSummary,
  type DeviceEasAccount,
  DeviceEasAccountError,
  type DeviceEasAccountInput,
  type DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  type DeviceSimlockIdentityInput,
  type DeviceHostConfig,
  type EasDeviceHostConfig,
  type SimlockDeviceHostConfig,
  type SshDeviceHostConfig,
  type DeviceHostSummary,
  type ThreadId,
} from "@t3tools/contracts";

import * as Context from "effect/Context";

import * as Effect from "effect/Effect";

import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Stream from "effect/Stream";

import * as DeviceHost from "./DeviceHost.ts";

import * as LazyResource from "../LazyResource.ts";

export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

export interface DeviceScreenshot {
  readonly device: DeviceSummary;
  readonly png: Uint8Array;
}

export interface DeviceReadiness extends DeviceHost.DeviceHostReady {
  readonly hostId: DeviceHostId;
}

export interface DeviceAgentReadiness extends DeviceReadiness {
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
}

const DeviceHostName = Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) });
const hostName = (host: typeof DeviceHostName.Type) => host.label ?? `host ${host.id}`;

export class DeviceHostAmbiguousError extends Schema.TaggedError<DeviceHostAmbiguousError>()(
  "DeviceHostAmbiguousError",
  { deviceId: DeviceId, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is on more than one host: ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceOnOtherHostError extends Schema.TaggedError<DeviceOnOtherHostError>()(
  "DeviceOnOtherHostError",
  { deviceId: DeviceId, host: DeviceHostName, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not on ${hostName(this.host)}. It is on ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly testHost: (
      config: SshDeviceHostConfig,
    ) => Effect.Effect<DeviceHostSummary, DeviceError>;
    readonly easAccount: (
      input: DeviceEasAccountInput,
    ) => Effect.Effect<DeviceEasAccount, DeviceEasAccountError>;
    readonly simlockIdentity: (
      input: DeviceSimlockIdentityInput,
    ) => Effect.Effect<DeviceSimlockIdentity, DeviceSimlockIdentityError>;
    readonly agentTarget: (input: {
      threadId: ThreadId;
      hostId: DeviceHostId;
      deviceId: DeviceId;
    }) => Effect.Effect<
      {
        readonly agentDeviceId: string | null;
        readonly session: string;
        readonly args: ReadonlyArray<string>;
        readonly installDirectory?: string | undefined;
      },
      DeviceError
    >;
    readonly agentLauncher: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
      readonly targetArgs: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<string>, DeviceError>;
    readonly state: Effect.Effect<DeviceServiceState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<DeviceServiceState>, never, Scope.Scope>;
    readonly configure: (
      input: DeviceConfigureInput,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly list: Effect.Effect<DeviceServiceState, DeviceError>;
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly inspect: Effect.Effect<DeviceServiceState>;
    readonly retryHost: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly open: (
      input: DeviceOpenInput,
      context?: DeviceHost.DeviceOpenContext,
    ) => Effect.Effect<DeviceSession, DeviceError>;
    readonly close: (input: DeviceCloseInput) => Effect.Effect<void, DeviceError>;
    readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
    readonly detail: (input: DeviceDetailInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly screenshot: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<DeviceScreenshot, DeviceError>;
    /**
     * The device an id names in the last listing. Ids are unique per host, not across hosts (an
     * Android AVD name can exist on two), so a hostId decides, and without one it must be on a
     * single host. Missing ids fall back to a lone running AVD unless Android discovery failed.
     */
    readonly locateDevice: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSummary>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError | DeviceListFailedError
    >;
    readonly locateSession: (input: {
      readonly threadId: ThreadId;
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSession>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    readonly readiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness, DeviceError>;
    readonly readinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceReadiness | null, DeviceError>;
    readonly agentReadinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceAgentReadiness | null, DeviceError>;
    readonly currentReadiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness | null>;
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Other threads' sessions on a device that were handed their own agent-device session, so
     * they may hold the daemon's claim on it. A session the host leases to every thread never is.
     */
    readonly agentClaims: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Retires `claim` only if it is still live and `idle` holds when checked under the lifecycle
     * lock. Returns whether it did. Run starts do not take this lock.
     */
    readonly releaseIdleClaim: (
      claim: DeviceSession,
      idle: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean, DeviceError>;
  }
>()("t3/device/DeviceService") {}

export interface AgentDeviceLaunchers {
  readonly bind: (input: {
    readonly session: string;
    readonly targetArgs: ReadonlyArray<string>;
  }) => Effect.Effect<string, DeviceError>;
  readonly prune: (live: ReadonlySet<string>) => Effect.Effect<void>;
  readonly release?: (launcher: string) => Effect.Effect<void>;
}

export const makeWithHosts = (
  ...args: Parameters<(typeof import("./DeviceServiceRuntime.ts"))["makeWithHosts"]>
) =>
  Effect.flatMap(
    Effect.promise(() => import("./DeviceServiceRuntime.ts")),
    (runtime) => runtime.makeWithHosts(...args),
  );

export const make = Effect.flatMap(
  Effect.promise(() => import("./DeviceServiceRuntime.ts")),
  (runtime) => runtime.make,
);

export const layer = LazyResource.layer(
  DeviceService,
  Effect.gen(function* () {
    const { get } = yield* LazyResource.makeLayer(
      DeviceService,
      Effect.map(
        Effect.promise(() => import("./DeviceServiceRuntime.ts")),
        (runtime) => runtime.layer,
      ),
    );
    return DeviceService.of({
      agentClaims: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.agentClaims(...args));
      }),
      releaseIdleClaim: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.releaseIdleClaim(...args));
      }),
      testHost: Effect.fnUntraced(function* (input) {
        return yield* Effect.flatMap(get, (service) => service.testHost(input));
      }),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      easAccount: (input) => Effect.flatMap(get, (service) => service.easAccount(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      simlockIdentity: (input) => Effect.flatMap(get, (service) => service.simlockIdentity(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      agentTarget: (input) => Effect.flatMap(get, (service) => service.agentTarget(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      agentLauncher: (input) => Effect.flatMap(get, (service) => service.agentLauncher(input)),
      state: Effect.flatMap(get, (service) => service.state),
      subscribe: Effect.flatMap(get, (service) => service.subscribe),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      configure: (input) => Effect.flatMap(get, (service) => service.configure(input)),
      list: Effect.flatMap(get, (service) => service.list),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      updateTool: (input) => Effect.flatMap(get, (service) => service.updateTool(input)),
      inspect: Effect.flatMap(get, (service) => service.inspect),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      retryHost: (input) => Effect.flatMap(get, (service) => service.retryHost(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      open: (input, context) => Effect.flatMap(get, (service) => service.open(input, context)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      close: (input) => Effect.flatMap(get, (service) => service.close(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      shutdown: (input) => Effect.flatMap(get, (service) => service.shutdown(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      detail: (input) => Effect.flatMap(get, (service) => service.detail(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      action: (input) => Effect.flatMap(get, (service) => service.action(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      screenshot: (input) => Effect.flatMap(get, (service) => service.screenshot(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      locateDevice: (input) => Effect.flatMap(get, (service) => service.locateDevice(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      locateSession: (input) => Effect.flatMap(get, (service) => service.locateSession(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      readiness: (input) => Effect.flatMap(get, (service) => service.readiness(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      readinessIfSupported: (input) =>
        Effect.flatMap(get, (service) => service.readinessIfSupported(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      agentReadinessIfSupported: (input) =>
        Effect.flatMap(get, (service) => service.agentReadinessIfSupported(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      currentReadiness: (input) =>
        Effect.flatMap(get, (service) => service.currentReadiness(input)),
      // @effect-diagnostics-next-line effectFnOpportunity:off -- forwarding stays lazy until a device operation is requested.
      sessionsForThread: (input) =>
        Effect.flatMap(get, (service) => service.sessionsForThread(input)),
    });
  }),
);

export const stateStream = (service: DeviceService["Service"]): Stream.Stream<DeviceServiceState> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* service.subscribe;
      const initial = yield* service.state;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.scoped);

export { DeviceEasAccountError, DeviceSimlockIdentityError };
export type { DeviceHostConfig, EasDeviceHostConfig, SimlockDeviceHostConfig, SshDeviceHostConfig };

export class DeviceListFailedError extends Schema.TaggedError<DeviceListFailedError>()(
  "DeviceListFailedError",
  {
    deviceId: DeviceId,
    hosts: Schema.Array(Schema.Struct({ ...DeviceHostName.fields, detail: Schema.String })),
  },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not in the last device list, and listing devices failed on ${this.hosts.map((host) => `${hostName(host)} (${host.detail})`).join(", ")}.`;
  }
}
export const isDeviceListFailedError = Schema.is(DeviceListFailedError);
