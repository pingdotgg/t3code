import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import {
  type DeviceActionInput,
  type DeviceConfigureInput,
  type DeviceDetail,
  DeviceHostId,
  DeviceId,
  type DeviceListInput,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSession,
} from "@t3tools/contracts/device";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { failureReason } from "../lib/failureReason.ts";
import * as T3Rpc from "./T3Rpc.ts";

export interface DeviceTarget {
  readonly hostId: string;
  readonly deviceId: string;
}

class DeviceRequestError extends Schema.TaggedError<DeviceRequestError>()("DeviceRequestError", {
  operation: Schema.Literals([
    "subscribeState",
    "list",
    "configure",
    "open",
    "close",
    "shutdown",
    "detail",
    "action",
    "hubAccess",
  ]),
  hostId: Schema.optional(Schema.String),
  deviceId: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.deviceId === undefined
      ? `Device request '${this.operation}' failed.`
      : `Device request '${this.operation}' failed for ${this.deviceId}.`;
  }
}

/** Device hub access needs a browser page to reach the hub from. */
class DeviceHubNoBrowserError extends Schema.TaggedError<DeviceHubNoBrowserError>()(
  "DeviceHubNoBrowserError",
  { hostId: Schema.String },
) {
  override get message(): string {
    return "No browser";
  }
}

type DeviceError = DeviceRequestError | DeviceHubNoBrowserError;

/** What the device panels show for a failure: the server's own reason, as apps/web shows it. */
export const deviceErrorText = (error: DeviceError): string =>
  error._tag === "DeviceRequestError" ? failureReason(error.cause) : error.message;

export class DeviceApi extends Context.Service<
  DeviceApi,
  {
    /** The environment's device hosts, devices and sessions, followed across reconnects. */
    readonly state: Stream.Stream<DeviceServiceState, DeviceRequestError>;
    /** Probes the hosts (never installs or starts helpers), or retries one failed host. */
    readonly list: (input: DeviceListInput) => Effect.Effect<void, DeviceRequestError>;
    readonly configure: (input: DeviceConfigureInput) => Effect.Effect<void, DeviceRequestError>;
    readonly open: (
      input: DeviceTarget & { readonly threadId: ThreadId; readonly platform: DevicePlatform },
    ) => Effect.Effect<DeviceSession, DeviceRequestError>;
    readonly close: (
      input: DeviceTarget & { readonly threadId: ThreadId; readonly shutdown: boolean },
    ) => Effect.Effect<void, DeviceRequestError>;
    readonly shutdown: (
      input: DeviceTarget & { readonly platform: DevicePlatform },
    ) => Effect.Effect<void, DeviceRequestError>;
    readonly detail: (input: DeviceTarget) => Effect.Effect<DeviceDetail, DeviceRequestError>;
    readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceRequestError>;
    /** Where a host's video, input and helper endpoints live, minted fresh for each connection. */
    readonly hubAccess: (input: {
      readonly hostId: string;
      readonly hubBasePath: string;
    }) => Effect.Effect<DeviceHubAccess, DeviceError>;
  }
>()("@t3tools/web-effect/services/DeviceApi") {}

export const hostIdOf = (hostId: string) => DeviceHostId.make(hostId);

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const client = rpc.client;
  const call = <A, E>(
    target: Pick<DeviceRequestError, "operation" | "hostId" | "deviceId">,
    run: (c: Effect.Success<typeof client>) => Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(client, run).pipe(
      Effect.mapError((cause) => new DeviceRequestError({ ...target, cause })),
    );
  return DeviceApi.of({
    state: rpc
      .follow((c) => c[WS_METHODS.subscribeDeviceState]({}))
      .pipe(
        Stream.mapError((cause) => new DeviceRequestError({ operation: "subscribeState", cause })),
      ),
    list: Effect.fn("DeviceApi.list")((input) =>
      call({ operation: "list" }, (c) => c[WS_METHODS.deviceList](input)).pipe(Effect.asVoid),
    ),
    configure: Effect.fn("DeviceApi.configure")((input) =>
      call({ operation: "configure" }, (c) => c[WS_METHODS.deviceConfigure](input)).pipe(
        Effect.asVoid,
      ),
    ),
    open: Effect.fn("DeviceApi.open")(({ threadId, hostId, deviceId, platform }) =>
      call({ operation: "open", hostId, deviceId }, (c) =>
        c[WS_METHODS.deviceOpen]({
          threadId: threadId,
          hostId: hostIdOf(hostId),
          deviceId: DeviceId.make(deviceId),
          platform,
        }),
      ),
    ),
    close: Effect.fn("DeviceApi.close")(({ threadId, hostId, deviceId, shutdown }) =>
      call({ operation: "close", hostId, deviceId }, (c) =>
        c[WS_METHODS.deviceClose]({
          threadId: threadId,
          hostId: hostIdOf(hostId),
          deviceId: DeviceId.make(deviceId),
          shutdown,
        }),
      ).pipe(Effect.asVoid),
    ),
    shutdown: Effect.fn("DeviceApi.shutdown")(({ hostId, deviceId, platform }) =>
      call({ operation: "shutdown", hostId, deviceId }, (c) =>
        c[WS_METHODS.deviceShutdown]({
          hostId: hostIdOf(hostId),
          deviceId: DeviceId.make(deviceId),
          platform,
        }),
      ).pipe(Effect.asVoid),
    ),
    detail: Effect.fn("DeviceApi.detail")(({ hostId, deviceId }) =>
      call({ operation: "detail", hostId, deviceId }, (c) =>
        c[WS_METHODS.deviceDetail]({
          hostId: hostIdOf(hostId),
          deviceId: DeviceId.make(deviceId),
        }),
      ),
    ),
    action: Effect.fn("DeviceApi.action")((input) =>
      call({ operation: "action", hostId: input.hostId, deviceId: input.deviceId }, (c) =>
        c[WS_METHODS.deviceAction](input),
      ),
    ),
    // The page's own server takes its session cookie; another environment's hub, a ticket
    // minted over its prepared connection, as apps/web's device hub access.
    hubAccess: Effect.fn("DeviceApi.hubAccess")(function* ({ hostId, hubBasePath }) {
      if (typeof window === "undefined") return yield* new DeviceHubNoBrowserError({ hostId });
      const access = yield* rpc
        .mediaAccess(hubBasePath.replace(/\/$/, ""))
        .pipe(
          Effect.mapError(
            (cause) => new DeviceRequestError({ operation: "hubAccess", hostId, cause }),
          ),
        );
      return { ...access, query: { ...access.query, hostId } };
    }),
  });
});

export const layer = Layer.effect(DeviceApi, make);

export const host = (
  id: string,
  label: string,
  kind: "local" | "ssh",
  ios: boolean,
): DeviceServiceState["hosts"][number] => ({
  id: hostIdOf(id),
  label,
  kind,
  platforms: [
    { platform: "ios", available: ios, ...(ios ? {} : { reason: "Xcode is not installed." }) },
    { platform: "android", available: true },
  ],
  hubInstalled: true,
  agentDeviceInstalled: true,
});
