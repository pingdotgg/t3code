import * as Command from "effect/ui/Command";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import {
  EnvironmentCloudLinkStateResult,
  EnvironmentConnectReachability,
} from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  RelayClientDeviceRecord,
  RelayClientEnvironmentRecord,
  RelayHostRequest,
  RelayManagedEndpointProviderKind,
  RelayT3ChatLinkResponse,
} from "@t3tools/contracts/relay";
import { MarkedText } from "@t3tools/client-runtime/errors";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CloudAuth from "../../services/CloudAuth.ts";
import * as T3Connect from "../../services/T3Connect.ts";

// The queries and commands every T3 Connect surface shares. Failures arrive as marked text
// (msg() sentences) that the view resolves with resolveMarkedText.

export const MarkedTextSchema = MarkedText;

/** An environment's link state; reconcile and reachability checks invalidate it. */
export const CloudLinkTag = Query.Tag("t3-connect/cloud-link");
/** The signed-in account's relay data: environments, devices, the T3 Chat link. */
export const RelayAccountTag = Query.Tag("t3-connect/relay-account");

/** Subscribes `key` to the Clerk session, each change as `toMessage(state)`. */
export const cloudAuthSubscription = <M>(
  key: string,
  toMessage: (state: CloudAuth.CloudAuthState) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(CloudAuth.CloudAuth), (auth) =>
        auth.state.pipe(Stream.map(toMessage)),
      ),
    ),
  );

/** One relay-listed environment, as the discovery reports it. */
export const RelayDiscoveredEnvironment = Schema.Struct({
  environment: RelayClientEnvironmentRecord,
  availability: Schema.Literals(["checking", "online", "offline", "error"]),
  offlineReason: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type RelayDiscoveredEnvironment = typeof RelayDiscoveredEnvironment.Type;

export const RelayDiscoveryView = Schema.Struct({
  environments: Schema.Array(RelayDiscoveredEnvironment),
  listed: Schema.Boolean,
  refreshing: Schema.Boolean,
  offline: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type RelayDiscoveryView = typeof RelayDiscoveryView.Type;

const errorText = (error: Option.Option<{ readonly message: string }>) =>
  Option.match(error, { onNone: () => null, onSome: (value) => value.message });

/** Subscribes `key` to the relay's environment discovery. */
export const relayDiscoverySubscription = <M>(
  key: string,
  toMessage: (view: RelayDiscoveryView) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
        connect.discovery.pipe(
          Stream.map((state): RelayDiscoveryView => ({
            environments: [...state.environments.values()].map((entry) => ({
              environment: entry.environment,
              availability: entry.availability,
              offlineReason: Option.getOrNull(
                Option.flatMap(entry.status, (status) =>
                  Option.fromUndefinedOr(status.offlineReason),
                ),
              ),
              error: errorText(entry.error),
            })),
            listed: state.listed,
            refreshing: state.refreshing,
            offline: state.offline,
            error: errorText(state.error),
          })),
          Stream.map(toMessage),
        ),
      ),
    ),
  );

/** The relay's endpoint kind for `environmentId`, as apps/web's controller reads it. */
export const relayProviderKind = (
  discovery: RelayDiscoveryView | null,
  environmentId: EnvironmentId | null,
): RelayManagedEndpointProviderKind | undefined =>
  environmentId === null
    ? undefined
    : discovery?.environments.find((entry) => entry.environment.environmentId === environmentId)
        ?.environment.endpoint.providerKind;

export class GetCloudLinkState extends Query.Service<GetCloudLinkState>()(
  "t3-connect/GetCloudLinkState",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.NullOr(EnvironmentCloudLinkStateResult),
    error: MarkedTextSchema,
    staleTime: "5 seconds",
    // The server rechecks reachability when the tunnel's 30 s readiness poll changes.
    refetchInterval: "30 seconds",
    tags: [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId }) =>
        connect.linkState(environmentId).pipe(Effect.mapError((error) => error.i18nMessage));
    }),
  );
}

export const CloudLinkAccess = Schema.Struct({
  canReadRelay: Schema.Boolean,
  canWriteRelay: Schema.Boolean,
  canConfigureRelay: Schema.Boolean,
  canManageAccess: Schema.Boolean,
  managedPolicy: Schema.NullOr(ManagedPolicySummary),
});
export type CloudLinkAccess = typeof CloudLinkAccess.Type;

export class GetCloudLinkAccess extends Query.Service<GetCloudLinkAccess>()(
  "t3-connect/GetCloudLinkAccess",
  {
    args: { environmentId: EnvironmentId },
    success: CloudLinkAccess,
    staleTime: "30 seconds",
    tags: [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId }) => connect.access(environmentId);
    }),
  );
}

export class ReconcileCloudLink extends Command.Service<ReconcileCloudLink>()(
  "t3-connect/ReconcileCloudLink",
  {
    args: {
      environmentId: EnvironmentId,
      managedTunnel: Schema.Boolean,
      publish: Schema.Boolean,
      holdWebhooksWhileOffline: Schema.optional(Schema.Boolean),
      /** This client reaches the environment through the tunnel that goes away. */
      throughTunnel: Schema.optional(Schema.Boolean),
    },
    success: T3Connect.CloudLinkOutcome,
    mode: "queue",
    invalidates: () => [CloudLinkTag, RelayAccountTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId, managedTunnel, publish, holdWebhooksWhileOffline, throughTunnel }) =>
        connect.reconcile(environmentId, {
          managedTunnel,
          publish,
          ...(holdWebhooksWhileOffline === undefined ? {} : { holdWebhooksWhileOffline }),
          ...(throughTunnel === undefined ? {} : { throughTunnel }),
        });
    }),
  );
}

export class CheckCloudReachability extends Command.Service<CheckCloudReachability>()(
  "t3-connect/CheckCloudReachability",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Struct({
      reachability: Schema.NullOr(EnvironmentConnectReachability),
      error: Schema.NullOr(MarkedTextSchema),
    }),
    invalidates: () => [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId }) =>
        connect.checkReachability(environmentId).pipe(
          Effect.map((reachability) => ({ reachability, error: null })),
          Effect.catchTags({
            CloudEnvironmentLinkError: (error) =>
              Effect.succeed({ reachability: null, error: error.i18nMessage }),
          }),
        );
    }),
  );
}

/** apps/web's useT3ConnectAuthPrompt. */
export class OpenCloudSignIn extends Command.Service<OpenCloudSignIn>()(
  "t3-connect/OpenCloudSignIn",
  {},
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const auth = yield* CloudAuth.CloudAuth;
      return () => auth.openSignIn;
    }),
  );
}

export class SignOutOfCloud extends Command.Service<SignOutOfCloud>()(
  "t3-connect/SignOutOfCloud",
  {},
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const auth = yield* CloudAuth.CloudAuth;
      return () => auth.signOut;
    }),
  );
}

/** The failure of a relay account query: its text, and its trace ID when the relay sent one. */
export const RelayQueryError = Schema.Struct({
  text: MarkedTextSchema,
  traceId: Schema.NullOr(Schema.String),
});
export type RelayQueryError = typeof RelayQueryError.Type;

export const relayQueryError = (error: T3Connect.T3ConnectRequestError): RelayQueryError => ({
  text: error.text,
  traceId: error.traceId,
});

export class GetRelayEnvironments extends Query.Service<GetRelayEnvironments>()(
  "t3-connect/GetRelayEnvironments",
  {
    args: { accountId: Schema.String },
    success: Schema.Array(RelayClientEnvironmentRecord),
    error: RelayQueryError,
    staleTime: "15 seconds",
    tags: [RelayAccountTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => connect.environments.pipe(Effect.mapError(relayQueryError));
    }),
  );
}

export const HostRequestsTag = Query.Tag("t3-connect/host-requests");

/** Lists the machine requests again, as apps/web's Retry does. */
export class RefreshHostRequests extends Command.Service<RefreshHostRequests>()(
  "t3-connect/RefreshHostRequests",
  { invalidates: () => [HostRequestsTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.void));
}

/** apps/web's useManagedRelayHostRequests: machines asking to join, polled while shown. */
export class GetRelayHostRequests extends Query.Service<GetRelayHostRequests>()(
  "t3-connect/GetRelayHostRequests",
  {
    args: { accountId: Schema.String },
    success: Schema.Array(RelayHostRequest),
    error: RelayQueryError,
    staleTime: "5 seconds",
    refetchInterval: "10 seconds",
    tags: [RelayAccountTag, HostRequestsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => connect.hostRequests.pipe(Effect.mapError(relayQueryError));
    }),
  );
}

/** Adds a machine waiting to join, for the key the user was shown, or rejects it. */
export class DecideHostRequest extends Command.Service<DecideHostRequest>()(
  "t3-connect/DecideHostRequest",
  {
    args: { request: RelayHostRequest, decision: Schema.Literals(["approve", "reject"]) },
    success: Schema.Void,
    error: RelayQueryError,
    invalidates: () => [RelayAccountTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ request, decision }) =>
        connect.decideHostRequest(request, decision).pipe(Effect.mapError(relayQueryError));
    }),
  );
}

export class GetRelayDevices extends Query.Service<GetRelayDevices>()(
  "t3-connect/GetRelayDevices",
  {
    args: { accountId: Schema.String },
    success: Schema.Array(RelayClientDeviceRecord),
    error: RelayQueryError,
    staleTime: "15 seconds",
    tags: [RelayAccountTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => connect.devices.pipe(Effect.mapError(relayQueryError));
    }),
  );
}

export class GetT3ChatLink extends Query.Service<GetT3ChatLink>()("t3-connect/GetT3ChatLink", {
  args: { accountId: Schema.String },
  success: RelayT3ChatLinkResponse,
  error: RelayQueryError,
  staleTime: "15 seconds",
  tags: [RelayAccountTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => connect.t3ChatLink.pipe(Effect.mapError(relayQueryError));
    }),
  );
}

/** Reruns the relay's environment discovery, as apps/web's relayEnvironmentDiscovery.refresh. */
export class RefreshRelayDiscovery extends Command.Service<RefreshRelayDiscovery>()(
  "t3-connect/RefreshRelayDiscovery",
  { invalidates: () => [RelayAccountTag] },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => connect.refreshDiscovery;
    }),
  );
}
