import * as Command from "effect/ui/Command";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import {
  EnvironmentCloudLinkStateResult,
  EnvironmentConnectReachability,
} from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CloudAuth from "../../services/CloudAuth.ts";
import * as Environments from "../../services/Environments.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import {
  CloudLinkAccess,
  CloudLinkTag,
  MarkedTextSchema,
  RelayAccountTag,
} from "../cloud/t3ConnectCommands.ts";

// The T3 Connect reads the welcome page and the MCP wizard share. T3Connect is read optionally:
// play tests run without it, and a build without T3 Connect never mounts these readers anyway.

const NO_ACCESS: CloudLinkAccess = {
  canReadRelay: false,
  canWriteRelay: false,
  canConfigureRelay: false,
  canManageAccess: false,
  managedPolicy: null,
};

const optionalConnect = Effect.serviceOption(T3Connect.T3Connect);

/** An environment's link state, polled every `pollSeconds` while watched. */
export class WatchCloudLinkState extends Query.Service<WatchCloudLinkState>()(
  "t3-connect/WatchCloudLinkState",
  {
    args: { environmentId: EnvironmentId, pollSeconds: Schema.Number },
    success: Schema.NullOr(EnvironmentCloudLinkStateResult),
    error: MarkedTextSchema,
    staleTime: "5 seconds",
    refetchInterval: (_result, args) => `${Math.max(args.pollSeconds, 1)} seconds`,
    tags: [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* optionalConnect;
      return ({ environmentId }) =>
        Option.match(connect, {
          onNone: () => Effect.succeed(null),
          onSome: (service) =>
            service.linkState(environmentId).pipe(Effect.mapError((error) => error.i18nMessage)),
        });
    }),
  );
}

export class GetConnectAccess extends Query.Service<GetConnectAccess>()(
  "t3-connect/GetConnectAccess",
  {
    args: { environmentId: EnvironmentId },
    success: CloudLinkAccess,
    staleTime: "30 seconds",
    tags: [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* optionalConnect;
      return ({ environmentId }) =>
        Option.match(connect, {
          onNone: () => Effect.succeed(NO_ACCESS),
          onSome: (service) => service.access(environmentId),
        });
    }),
  );
}

/** Turns on the managed tunnel, keeping the environment's publish preference. */
export class TurnOnT3Connect extends Command.Service<TurnOnT3Connect>()(
  "t3-connect/TurnOnT3Connect",
  {
    args: { environmentId: EnvironmentId, publish: Schema.Boolean },
    success: T3Connect.CloudLinkOutcome,
    mode: "queue",
    invalidates: () => [CloudLinkTag, RelayAccountTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* optionalConnect;
      return ({ environmentId, publish }) =>
        Option.match(connect, {
          onNone: () =>
            Effect.succeed<T3Connect.CloudLinkOutcome>({
              ok: false,
              error: null,
              reason: null,
              traceId: null,
              tunnelLimit: null,
            }),
          onSome: (service) => service.reconcile(environmentId, { managedTunnel: true, publish }),
        });
    }),
  );
}

/** Runs the environment's reachability check now, then reads the link state it reports. */
export class RunReachabilityCheck extends Command.Service<RunReachabilityCheck>()(
  "t3-connect/RunReachabilityCheck",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Struct({
      reachability: Schema.NullOr(EnvironmentConnectReachability),
      /** The link state read after a failed check, or null when that failed too. */
      latest: Schema.NullOr(EnvironmentCloudLinkStateResult),
    }),
    invalidates: () => [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* optionalConnect;
      return ({ environmentId }) =>
        Option.match(connect, {
          onNone: () => Effect.succeed({ reachability: null, latest: null }),
          onSome: (service) =>
            service.checkReachability(environmentId).pipe(
              Effect.map((reachability) => ({ reachability, latest: null })),
              Effect.catchTags({
                CloudEnvironmentLinkError: () =>
                  service.linkState(environmentId).pipe(
                    Effect.map((latest) => ({ reachability: null, latest })),
                    Effect.orElseSucceed(() => ({ reachability: null, latest: null })),
                  ),
              }),
            ),
        });
    }),
  );
}

/** Subscribes `key` to the primary environment's id, once the registry names it. */
export const primaryEnvironmentSubscription = <M>(
  key: string,
  toMessage: (environmentId: EnvironmentId) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(Environments.Environments), (environments) =>
        Stream.fromEffect(environments.primaryId).pipe(Stream.map(toMessage)),
      ),
    ),
  );

/**
 * Opens Clerk's sign-in apart from the caller, so a dialog can close in the same step: Clerk's
 * modal is its own, and a modal dialog left open would make it inert.
 */
/** Opens Clerk's sign-in and reports once it is open, so a dialog can close behind it. */
export class OpenCloudSignInDetached extends Command.Service<OpenCloudSignInDetached>()(
  "t3-connect/OpenCloudSignInDetached",
  { success: Schema.Null },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const auth = yield* CloudAuth.CloudAuth;
      return () => Effect.as(auth.openSignIn, null);
    }),
  );
}
