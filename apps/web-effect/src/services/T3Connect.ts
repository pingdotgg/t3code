import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  hasRelayRoute,
  presentConnectionState,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  findErrorTraceId,
  errorI18nMessage,
  MarkedText as MarkedTextSchema,
  type MarkedText,
} from "@t3tools/client-runtime/errors";
import { Discovery, ManagedRelay, relayFailureText } from "@t3tools/client-runtime/relay";
import { type TunnelUse, tunnelUse } from "@t3tools/client-runtime/access-settings";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import {
  linkableMachines,
  type LinkableMachine,
  type LinkMintAccess,
} from "@t3tools/client-runtime/link-request";
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { executeAuthenticatedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import {
  type EnvironmentCloudLinkStateResult,
  type EnvironmentConnectReachability,
} from "@t3tools/contracts/environmentHttp";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import type {
  RelayClientDeviceRecord,
  RelayClientEnvironmentRecord,
  RelayHostRequest,
  RelayT3ChatLinkResponse,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg, type Msg } from "gt-i18n";

import {
  checkCloudReachability,
  CloudEnvironmentLinkError,
  type CloudLinkChange,
  type CloudLinkHost,
  linkEnvironmentToCloud,
  readCloudLinkState,
  reconcileCloudLink,
  unlinkEnvironmentFromCloud,
  updateCloudPreferences,
} from "@t3tools/client-runtime/cloud-link";
import * as CloudAuth from "./CloudAuth.ts";
import * as Environments from "./Environments.ts";
import * as RelayClientInstall from "./RelayClientInstall.ts";

// The T3 Connect work apps/web spreads over useCloudLinkController, managedRelayState and
// managedAuth: linking and publishing an environment, the account's relay data, and dropping
// relay environments when the signed-in account changes.

export interface CloudLinkDesiredState {
  readonly managedTunnel: boolean;
  readonly publish: boolean;
  readonly holdWebhooksWhileOffline?: boolean;
  /** This client reaches the environment through the tunnel that goes away. */
  readonly throughTunnel?: boolean;
}

/** What a reconcile left behind, as apps/web's controller reports it. */
export const CloudLinkOutcome = Schema.Struct({
  ok: Schema.Boolean,
  /** The row's status line (marked text). */
  error: Schema.NullOr(MarkedTextSchema),
  /** The error toast's description (marked text). */
  reason: Schema.NullOr(MarkedTextSchema),
  traceId: Schema.NullOr(Schema.String),
  /** The account's tunnel cap when the relay refused a new tunnel for being at it. */
  tunnelLimit: Schema.NullOr(Schema.Number),
});
export type CloudLinkOutcome = typeof CloudLinkOutcome.Type;

/** What this client's session may do with T3 Connect on an environment. */
export interface CloudLinkAccess {
  readonly canReadRelay: boolean;
  readonly canWriteRelay: boolean;
  readonly canConfigureRelay: boolean;
  readonly canManageAccess: boolean;
  readonly managedPolicy: ManagedPolicySummary | null;
}

/** The environment's access list did not name this client's session. */
class T3ConnectSessionUnknownError extends Schema.TaggedError<T3ConnectSessionUnknownError>()(
  "T3ConnectSessionUnknownError",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return "Could not tell what this session may do on the environment.";
  }
}

/** A relay request's failure as marked text, with its trace ID when it has one. */
export class T3ConnectRequestError extends Schema.TaggedError<T3ConnectRequestError>()(
  "T3ConnectRequestError",
  {
    operation: Schema.Literals([
      "environments",
      "devices",
      "t3chat-link",
      "link-t3chat",
      "unlink-t3chat",
      "deregister",
      "unregister-device",
      "host-requests",
      "decide-host-request",
    ]),
    text: MarkedTextSchema,
    traceId: Schema.NullOr(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `T3 Connect ${this.operation} request failed.`;
  }
}

export class T3Connect extends Context.Service<
  T3Connect,
  {
    readonly linkState: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<EnvironmentCloudLinkStateResult | null, CloudEnvironmentLinkError>;
    readonly checkReachability: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<EnvironmentConnectReachability, CloudEnvironmentLinkError>;
    readonly access: (environmentId: EnvironmentId) => Effect.Effect<CloudLinkAccess>;
    /** apps/web's reconcileCloudState: link, relink, unlink or change preferences. */
    readonly reconcile: (
      environmentId: EnvironmentId,
      desired: CloudLinkDesiredState,
    ) => Effect.Effect<CloudLinkOutcome>;
    /** Whether this client's connection to the environment depends on its tunnel. */
    readonly tunnelUse: (environmentId: EnvironmentId) => Effect.Effect<TunnelUse>;
    readonly discovery: Stream.Stream<Discovery.RelayEnvironmentDiscoveryState>;
    readonly refreshDiscovery: Effect.Effect<void>;
    readonly environments: Effect.Effect<
      ReadonlyArray<RelayClientEnvironmentRecord>,
      T3ConnectRequestError
    >;
    readonly devices: Effect.Effect<ReadonlyArray<RelayClientDeviceRecord>, T3ConnectRequestError>;
    readonly t3ChatLink: Effect.Effect<RelayT3ChatLinkResponse, T3ConnectRequestError>;
    /** The T3 Chat page where the signed-in user confirms the link. */
    readonly createT3ChatLinkRequest: Effect.Effect<string, T3ConnectRequestError>;
    readonly unlinkT3Chat: Effect.Effect<void, T3ConnectRequestError>;
    /** Removes the link the user saw (`linkedAt`), never one the machine made since then. */
    readonly deregisterEnvironment: (
      environmentId: EnvironmentId,
      linkedAt: string,
    ) => Effect.Effect<void, T3ConnectRequestError>;
    readonly unregisterDevice: (deviceId: string) => Effect.Effect<void, T3ConnectRequestError>;
    /** Pending and approved requests from machines joining through `t3 connect --for`. */
    readonly hostRequests: Effect.Effect<ReadonlyArray<RelayHostRequest>, T3ConnectRequestError>;
    /** Approves for the exact key the user was shown, or rejects. */
    readonly decideHostRequest: (
      request: RelayHostRequest,
      decision: "approve" | "reject",
    ) => Effect.Effect<void, T3ConnectRequestError>;
    /** Saved environments that already have a T3 Connect route in the catalog. */
    readonly relayManaged: Stream.Stream<ReadonlyArray<EnvironmentId>>;
    /** Saves a T3 Connect route: a new environment, or a fallback route for a saved one. */
    readonly connectRelayEnvironment: (
      environmentId: EnvironmentId,
      label: string,
    ) => Effect.Effect<void, CloudEnvironmentLinkError>;
    /**
     * The machines the primary environment can link to: every saved one, then those only the
     * T3 Connect account knows (client-runtime's linkableMachines). `linked` is always false.
     */
    readonly linkableMachines: Effect.Effect<ReadonlyArray<LinkableMachine>>;
    /** `linkableMachines` other than `environmentId`, marking those its `links` already reach. */
    readonly linkableMachinesFor: (input: {
      readonly environmentId: EnvironmentId;
      readonly links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "status">>;
    }) => Effect.Effect<ReadonlyArray<LinkableMachine>>;
    /**
     * Each saved machine as a link dialog waits on it: whether it is on, its connection, and
     * whether this client's session there may create its pairing code once connected.
     */
    readonly linkMachineStates: Stream.Stream<ReadonlyArray<LinkMachineState>>;
    /** Whether this client may mint a link code on `environmentId` with its own session. */
    readonly canMintPeerPairingCode: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /** A fresh one-use code minted on `environmentId`, for linking with `access`. */
    readonly mintPeerPairingCode: (
      environmentId: EnvironmentId,
      access: AuthMcpClientAccess,
    ) => Effect.Effect<string, CloudEnvironmentLinkError>;
  }
>()("@t3tools/web-effect/services/T3Connect") {}

export interface LinkMachineState {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly connection: EnvironmentConnectionPresentation;
  readonly access: LinkMintAccess;
}

const isManagedRelayRequestFailedError = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isCloudEnvironmentLinkError = Schema.is(CloudEnvironmentLinkError);

const textOf = (cause: unknown): MarkedText =>
  errorI18nMessage(cause) ??
  (cause instanceof Error && cause.message
    ? [cause.message]
    : [msg("Could not update T3 Connect access.")]);

function failure(cause: unknown, reason?: MarkedText): CloudLinkOutcome {
  const traceId =
    (isCloudEnvironmentLinkError(cause) ? cause.traceId : undefined) ?? findErrorTraceId(cause);
  const text = textOf(cause);
  return {
    ok: false,
    error: traceId ? [msg`${{ message: text.join(" ") }} Trace ID: ${{ traceId }}`] : text,
    reason: reason ?? relayFailureText(cause) ?? text,
    traceId: traceId ?? null,
    tunnelLimit: null,
  };
}

const refusal = (text: string | Msg) => failure(CloudEnvironmentLinkError.of([text]));

/** client-runtime's reconcile answer as the rows read it. */
const outcomeOf = (change: CloudLinkChange): CloudLinkOutcome => {
  switch (change.kind) {
    case "saved":
      return SUCCESS;
    case "interrupted":
      return refusal(msg("The connection dropped before this finished."));
    case "tunnel-limit":
      // The caller shows an upgrade prompt instead of an error.
      return { ...SUCCESS, ok: false, tunnelLimit: change.maxTunnels };
    case "failed":
      return failure(change.cause, change.reason === undefined ? undefined : [change.reason]);
  }
};

const NO_TUNNEL_USE: TunnelUse = { throughTunnel: false, needsTunnel: false };

const NOT_CONFIGURED = msg`${{ name: "T3 Connect" }} is not configured.`;

const SUCCESS: CloudLinkOutcome = {
  ok: true,
  error: null,
  reason: null,
  traceId: null,
  tunnelLimit: null,
};

const make = Effect.gen(function* () {
  const cloudAuth = yield* CloudAuth.CloudAuth;
  const environments = yield* Environments.Environments;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const discovery = yield* Discovery.RelayEnvironmentDiscovery;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const remoteAuthorization = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const hostRequestState: {
    lastListed: ReadonlyArray<RelayHostRequest>;
    readonly rejected: Set<string>;
    readonly followUps: Map<string, number>;
  } = { lastListed: [], rejected: new Set(), followUps: new Map() };
  const context = yield* Effect.context<
    | EnvironmentRegistry.EnvironmentRegistry
    | ManagedRelay.ManagedRelayClient
    | RelayClientInstall.RelayClientInstall
    | Effect.Services<ReturnType<typeof readCloudLinkState>>
  >();
  const provide = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | EnvironmentRegistry.EnvironmentRegistry
      | ManagedRelay.ManagedRelayClient
      | RelayClientInstall.RelayClientInstall
      | Effect.Services<ReturnType<typeof readCloudLinkState>>
    >,
  ) => Effect.provideContext(effect, context);
  const host: CloudLinkHost = {
    relayUrl: relay.relayUrl,
    prepareTunnel: (environmentId) =>
      RelayClientInstall.ensureRelayClientAvailable(environmentId).pipe(
        Effect.provideService(
          RelayClientInstall.RelayClientInstall,
          Context.get(context, RelayClientInstall.RelayClientInstall),
        ),
      ),
  };
  /** Runs one of client-runtime's link writes as the atom command its reconcile expects. */
  const command = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | EnvironmentRegistry.EnvironmentRegistry
      | ManagedRelay.ManagedRelayClient
      | RelayClientInstall.RelayClientInstall
      | Effect.Services<ReturnType<typeof readCloudLinkState>>
    >,
  ) => Effect.runPromiseExitWith(context)(effect).then(AsyncResult.fromExit);

  // apps/web's createCloudAccountService: a different account (or none) must not keep the
  // previous one's relay environments or relay tokens.
  if (cloudAuth.enabled) {
    yield* cloudAuth.state.pipe(
      Stream.filter((state) => state.status === "signed-in" || state.status === "signed-out"),
      Stream.map((state) => state.account?.accountId ?? null),
      Stream.changes,
      Stream.drop(1),
      Stream.runForEach(() =>
        Effect.all([registry.removeRelayEnvironments(), relay.resetTokenCache], {
          concurrency: "unbounded",
          discard: true,
        }).pipe(
          Effect.andThen(discovery.refresh),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not clean up the previous T3 Connect account.", { cause }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }

  // A read while the environment is still connecting fails; retried, so the rows don't show the
  // unlinked state until the next 30 s poll.
  const linkState = (environmentId: EnvironmentId) =>
    provide(readCloudLinkState({ target: { environmentId } })).pipe(
      Effect.retry({ times: 8, schedule: Schedule.spaced("1 second") }),
    );

  const access = Effect.fn("T3Connect.access")(function* (environmentId: EnvironmentId) {
    // The session's own entry in the environment's access list says what it may do; it comes
    // over the environment's RPC, which also reaches machines this page is not served from.
    const fromAccessList = environments
      .rpc(environmentId)
      .follow((client) => client[WS_METHODS.subscribeAuthAccess]({}))
      .pipe(
        Stream.filter((event) => event.type === "snapshot"),
        Stream.runHead,
        Effect.timeout("10 seconds"),
        Effect.flatMap((event) => {
          const current = Option.getOrNull(event)?.payload.clientSessions.find((s) => s.current);
          if (current === undefined || current === null) {
            return Effect.fail(new T3ConnectSessionUnknownError({ environmentId }));
          }
          const grants: Environments.SessionGrants = {
            authenticated: true,
            scopes: AUTH_SCOPE_OPTIONS.flatMap(({ scope }) =>
              sessionGrantsScope({ ...current, authenticated: true }, scope) ? [scope] : [],
            ),
          };
          return Effect.succeed(grants);
        }),
      );
    const grants = yield* environments.sessionGrants(environmentId).pipe(
      Effect.catch(() => fromAccessList),
      // A read during a reconnect fails; reporting no permission then would flip the rows.
      Effect.retry({ times: 4, schedule: Schedule.spaced("1 second") }),
      Effect.orElseSucceed((): Environments.SessionGrants => ({
        authenticated: false,
        scopes: [],
      })),
    );
    const config = yield* servers.config(environmentId).pipe(
      Stream.filter((value) => value !== null),
      Stream.runHead,
      Effect.timeoutOption("5 seconds"),
      Effect.map((value) => Option.getOrNull(Option.flatten(value))),
    );
    return {
      canReadRelay: grants.scopes.includes(AuthRelayReadScope),
      canWriteRelay: grants.scopes.includes(AuthRelayWriteScope),
      canConfigureRelay: grants.scopes.includes(AuthRelayConfigureScope),
      canManageAccess: grants.scopes.includes(AuthAccessWriteScope),
      managedPolicy: config?.managedPolicy ?? null,
    };
  });

  const relayProviderKind = (environmentId: EnvironmentId) =>
    SubscriptionRef.get(discovery.state).pipe(
      Effect.map(
        (state) => state.environments.get(environmentId)?.environment.endpoint.providerKind,
      ),
    );

  const reconcile = Effect.fn("T3Connect.reconcile")(function* (
    environmentId: EnvironmentId,
    desired: CloudLinkDesiredState,
  ) {
    const permitted = yield* access(environmentId);
    // client-runtime's reconcile reads the link state as it goes; it is read here, retried.
    const current =
      permitted.canReadRelay && permitted.canWriteRelay
        ? Option.getOrNull(yield* linkState(environmentId).pipe(Effect.option))
        : null;
    const providerKind = yield* relayProviderKind(environmentId);
    const { throughTunnel, ...wanted } = desired;
    const change = yield* Effect.promise(() =>
      reconcileCloudLink(
        {
          environmentId,
          desired: wanted,
          relayProviderKind: providerKind,
          ...(throughTunnel === undefined ? {} : { throughTunnel }),
        },
        {
          hasScope: (scope) =>
            scope === AuthRelayReadScope ? permitted.canReadRelay : permitted.canWriteRelay,
          canConfigureRelay: () => permitted.canConfigureRelay,
          readState: () => current,
          // The writes' commands invalidate the link state once they answer.
          refreshState: () => {},
          // Signed out reads as no token; any other failure is the token read's own.
          readClerkToken: () =>
            Effect.runPromiseWith(context)(
              cloudAuth.relayToken.pipe(
                Effect.map((token): string | null => token),
                Effect.catchIf(
                  (error) => error.reason === "signed-out",
                  () => Effect.succeed(null),
                ),
                Effect.result,
              ),
            ).then((token) => {
              if (token._tag === "Failure") throw token.failure;
              return token.success;
            }),
          link: ({ target, clerkToken, mode }) =>
            command(
              linkEnvironmentToCloud(host, {
                target,
                clerkToken,
                ...(mode === undefined ? {} : { mode }),
              }),
            ),
          unlink: (input) => command(unlinkEnvironmentFromCloud(host, input)),
          updatePreferences: (input) => command(updateCloudPreferences(input)),
          refreshRelayEnvironments: () =>
            command(
              discovery.refresh.pipe(
                Effect.andThen(SubscriptionRef.get(discovery.state)),
                Effect.flatMap((state) =>
                  Option.isSome(state.error) ? Effect.fail(state.error.value) : Effect.void,
                ),
              ),
            ),
          onTunnelsChanged: () => {},
        },
      ),
    );
    return outcomeOf(change);
  });

  const withToken = <A>(
    operation: T3ConnectRequestError["operation"],
    run: (clerkToken: string) => Effect.Effect<A, ManagedRelay.ManagedRelayClientError>,
  ): Effect.Effect<A, T3ConnectRequestError> =>
    cloudAuth.relayToken.pipe(
      Effect.mapError(
        (cause) =>
          new T3ConnectRequestError({
            operation,
            text:
              cause.reason === "signed-out"
                ? [msg("Sign in to T3 Connect before loading relay data.")]
                : [msg("The T3 Connect session token is unavailable.")],
            traceId: null,
            cause,
          }),
      ),
      Effect.flatMap((clerkToken) =>
        run(clerkToken).pipe(
          Effect.mapError(
            (cause) =>
              new T3ConnectRequestError({
                operation,
                text: (isManagedRelayRequestFailedError(cause) ? relayFailureText(cause) : null) ??
                  errorI18nMessage(cause) ?? [msg("Could not load T3 Connect data.")],
                traceId: findErrorTraceId(cause) ?? null,
                cause,
              }),
          ),
        ),
      ),
    );

  const machinesFor = Effect.fn("T3Connect.linkableMachines")(function* ({
    environmentId: threadEnvironmentId,
    links,
  }: {
    readonly environmentId: EnvironmentId | null;
    readonly links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "status">>;
  }) {
    const entries = yield* SubscriptionRef.get(registry.entries);
    const discovered = yield* SubscriptionRef.get(discovery.state);
    const presented = yield* Effect.forEach(
      [...entries].filter(([, entry]) => entry.target._tag !== "PrimaryConnectionTarget"),
      ([environmentId, entry]) =>
        Effect.gen(function* () {
          const state = yield* registry.state(environmentId).pipe(Effect.option);
          const config = yield* servers.config(environmentId).pipe(
            Stream.filter((value) => value !== null),
            Stream.runHead,
            Effect.timeoutOption("300 millis"),
            Effect.map((value) => Option.getOrNull(Option.flatten(value))),
          );
          return {
            environmentId,
            entry,
            serverConfig: config,
            refusedRouteIds: [],
            connection: Option.match(state, {
              onNone: () => ({ phase: "available" as const, error: null, traceId: null }),
              onSome: presentConnectionState,
            }),
          };
        }),
      { concurrency: "unbounded" },
    );
    return linkableMachines({
      environments: presented,
      threadEnvironmentId,
      links,
      connect: discovered.environments,
    });
  });

  const canMintPeerPairingCode = Effect.fn("T3Connect.canMintPeerPairingCode")(function* (
    environmentId: EnvironmentId,
  ) {
    const prepared = yield* registry
      .run(
        environmentId,
        Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
          SubscriptionRef.get(supervisor.prepared),
        ),
      )
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(prepared)) return false;
    if (prepared.value.descriptor?.capabilities.peerLinkPairingCodes !== true) return false;
    const grants = yield* environments.sessionGrants(environmentId).pipe(
      Effect.orElseSucceed((): Environments.SessionGrants => ({
        authenticated: false,
        scopes: [],
      })),
    );
    return grants.scopes.includes(AuthAccessWriteScope);
  });

  // Each machine's mint check runs once per connection, so a reconnect checks again.
  const linkMachineState = (environmentId: EnvironmentId, enabled: boolean) =>
    registry.stateChanges(environmentId).pipe(
      Stream.map(presentConnectionState),
      Stream.changesWith(
        (a, b) =>
          a.phase === b.phase &&
          a.error === b.error &&
          a.awaitingApproval === b.awaitingApproval &&
          a.signInMissing === b.signInMissing,
      ),
      Stream.switchMap((connection): Stream.Stream<LinkMachineState> =>
        connection.phase !== "connected"
          ? Stream.make({ environmentId, enabled, connection, access: "pending" as const })
          : Stream.concat(
              Stream.make({ environmentId, enabled, connection, access: "pending" as const }),
              Stream.fromEffect(
                canMintPeerPairingCode(environmentId).pipe(
                  Effect.map((mintable): LinkMachineState => ({
                    environmentId,
                    enabled,
                    connection,
                    access: mintable ? "granted" : "denied",
                  })),
                ),
              ),
            ),
      ),
      Stream.catch(() => Stream.empty),
    );

  const linkMachineStates: Stream.Stream<ReadonlyArray<LinkMachineState>> = SubscriptionRef.changes(
    registry.entries,
  ).pipe(
    Stream.map((entries) =>
      [...entries]
        .filter(([, entry]) => entry.target._tag !== "PrimaryConnectionTarget")
        .map(([environmentId, entry]) => ({ environmentId, enabled: entry.enabled })),
    ),
    Stream.changesWith(
      (a, b) =>
        a.length === b.length &&
        a.every(
          (each, index) =>
            each.environmentId === b[index]?.environmentId && each.enabled === b[index]?.enabled,
        ),
    ),
    Stream.switchMap((saved) =>
      Stream.mergeAll(
        saved.map(({ environmentId, enabled }, index) =>
          linkMachineState(environmentId, enabled).pipe(Stream.map((state) => ({ index, state }))),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.scan(
          (): ReadonlyArray<LinkMachineState | null> => saved.map(() => null),
          (states, { index, state }) => states.with(index, state),
        ),
        Stream.map((states) => states.filter((state) => state !== null)),
      ),
    ),
  );

  return T3Connect.of({
    linkState,
    checkReachability: Effect.fn("T3Connect.checkReachability")(function* (environmentId) {
      return yield* provide(checkCloudReachability({ target: { environmentId } }));
    }),
    access,
    reconcile,
    tunnelUse: Effect.fn("T3Connect.tunnelUse")(function* (environmentId) {
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
      if (entry === undefined) return NO_TUNNEL_USE;
      return tunnelUse(entry, Option.getOrNull(yield* environments.prepared(environmentId)));
    }),
    discovery: SubscriptionRef.changes(discovery.state),
    refreshDiscovery: discovery.refresh,
    environments: withToken("environments", (clerkToken) => relay.listEnvironments({ clerkToken })),
    devices: withToken("devices", (clerkToken) => relay.listDevices({ clerkToken })),
    t3ChatLink: withToken("t3chat-link", (clerkToken) => relay.getT3ChatLink({ clerkToken })),
    createT3ChatLinkRequest: withToken("link-t3chat", (clerkToken) =>
      relay.createT3ChatLinkRequest({ clerkToken }).pipe(Effect.map((response) => response.url)),
    ),
    unlinkT3Chat: withToken("unlink-t3chat", (clerkToken) =>
      relay.unlinkT3Chat({ clerkToken }).pipe(Effect.asVoid),
    ),
    deregisterEnvironment: Effect.fn("T3Connect.deregisterEnvironment")(
      function* (environmentId, linkedAt) {
        const { ok } = yield* withToken("deregister", (clerkToken) =>
          relay.unlinkEnvironment({ clerkToken, environmentId, linkedAt }),
        );
        if (!ok) {
          return yield* new T3ConnectRequestError({
            operation: "deregister",
            text: [
              msg("It was already removed or linked again. Check the updated list and try again."),
            ],
            traceId: null,
          });
        }
      },
    ),
    relayManaged: SubscriptionRef.changes(registry.entries).pipe(
      Stream.map((entries) =>
        [...entries].filter(([, entry]) => hasRelayRoute(entry)).map(([id]) => id),
      ),
      Stream.changesWith((a, b) => a.length === b.length && a.every((id, i) => id === b[i])),
    ),
    connectRelayEnvironment: Effect.fn("T3Connect.connectRelayEnvironment")(
      function* (environmentId, label) {
        yield* registry
          .register(
            new RelayConnectionRegistration({
              target: new RelayConnectionTarget({ environmentId, label }),
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              CloudEnvironmentLinkError.of(
                errorI18nMessage(cause) ??
                  (cause.message
                    ? [cause.message]
                    : [msg("Could not connect the T3 Connect environment.")]),
                {
                  cause,
                  ...(findErrorTraceId(cause) ? { traceId: findErrorTraceId(cause) ?? "" } : {}),
                },
              ),
            ),
          );
      },
    ),
    linkableMachines: machinesFor({ environmentId: null, links: [] }),
    linkableMachinesFor: machinesFor,
    linkMachineStates,
    canMintPeerPairingCode,
    mintPeerPairingCode: Effect.fn("T3Connect.mintPeerPairingCode")(
      function* (environmentId, access) {
        const failed = (cause: unknown, reason: "not_allowed" | "unavailable") =>
          CloudEnvironmentLinkError.of(
            [
              reason === "not_allowed"
                ? msg(
                    "Your session there cannot create pairing codes. Paste a code from there instead.",
                  )
                : msg("Could not get a pairing code from there. Paste a code from there instead."),
            ],
            { cause },
          );
        const prepared = yield* registry
          .run(
            environmentId,
            Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
              SubscriptionRef.get(supervisor.prepared),
            ),
          )
          .pipe(Effect.mapError((cause) => failed(cause, "unavailable")));
        if (Option.isNone(prepared)) return yield* failed(null, "unavailable");
        const minted = yield* provide(
          executeAuthenticatedEnvironmentHttpRequest({
            prepared: prepared.value,
            signer: Option.some(signer),
            remoteAuthorization: Option.some(remoteAuthorization),
            group: "auth",
            method: "POST",
            url: (urls) => urls.pairingCredential(),
            timeoutMs: 8_000,
            request: ({ client, headers }) =>
              client.pairingCredential({
                headers,
                // oxlint-disable-next-line t3code/no-untranslated-copy -- the code's label on the server, as apps/web sends it
                payload: { label: "T3 Code link", access, purpose: "peer-link" },
              }),
          }),
        ).pipe(
          Effect.mapError((cause) =>
            failed(
              cause,
              cause._tag === "EnvironmentScopeRequiredError" ||
                cause._tag === "EnvironmentOperationForbiddenError"
                ? "not_allowed"
                : "unavailable",
            ),
          ),
        );
        if (minted.purpose !== "peer-link" || minted.access !== access) {
          return yield* failed(null, "unavailable");
        }
        return minted.credential;
      },
    ),
    unregisterDevice: Effect.fn("T3Connect.unregisterDevice")(function* (deviceId) {
      yield* withToken("unregister-device", (clerkToken) =>
        relay.unregisterDevice({ clerkToken, deviceId }),
      );
    }),
    hostRequests: Effect.gen(function* () {
      const requests = yield* withToken("host-requests", (clerkToken) =>
        relay.listHostRequests({ clerkToken }),
      );
      // A claim removes the request before the machine finishes joining, sometimes between
      // listings; a cancellation elsewhere looks the same, so the follow-up reads are bounded.
      const ids = new Set(requests.map((request) => request.requestId));
      for (const request of hostRequestState.lastListed) {
        if (!ids.has(request.requestId) && !hostRequestState.rejected.has(request.requestId)) {
          hostRequestState.followUps.set(request.environmentId, HOST_LINK_FOLLOW_UP_LISTINGS + 1);
        }
      }
      hostRequestState.lastListed = requests;
      if (hostRequestState.followUps.size > 0) {
        const listed = yield* SubscriptionRef.get(discovery.state);
        for (const [id, remaining] of hostRequestState.followUps) {
          if (remaining <= 1 || listed.environments.has(id)) hostRequestState.followUps.delete(id);
          else hostRequestState.followUps.set(id, remaining - 1);
        }
        yield* discovery.refresh.pipe(Effect.forkDetach);
      }
      return requests;
    }),
    decideHostRequest: Effect.fn("T3Connect.decideHostRequest")(function* (request, decision) {
      const { requestId, hostKeyThumbprint } = request;
      if (decision === "approve") {
        yield* withToken("decide-host-request", (clerkToken) =>
          relay.approveHostRequest({ clerkToken, requestId, hostKeyThumbprint }),
        );
        return;
      }
      yield* withToken("decide-host-request", (clerkToken) =>
        relay.rejectHostRequest({ clerkToken, requestId }),
      );
      hostRequestState.rejected.add(requestId);
    }),
  });
});

// apps/web polls machine requests every 10 seconds; a joining host provisions for two minutes.
const HOST_LINK_FOLLOW_UP_LISTINGS = 12;

export const layer = Layer.effect(T3Connect, make).pipe(
  Layer.provideMerge(RelayClientInstall.layer),
);

/** Tests: no T3 Connect; reads fail or come back empty, writes refuse. */
export const layerUnavailable = Layer.succeed(
  T3Connect,
  T3Connect.of({
    linkState: Effect.fn("T3Connect.linkState")(function* () {
      return yield* CloudEnvironmentLinkError.of([NOT_CONFIGURED]);
    }),
    checkReachability: Effect.fn("T3Connect.checkReachability")(function* () {
      return yield* CloudEnvironmentLinkError.of([NOT_CONFIGURED]);
    }),
    access: Effect.fn("T3Connect.access")(function* () {
      return yield* Effect.succeed({
        canReadRelay: false,
        canWriteRelay: false,
        canConfigureRelay: false,
        canManageAccess: false,
        managedPolicy: null,
      });
    }),
    reconcile: Effect.fn("T3Connect.reconcile")(function* () {
      return yield* Effect.succeed(refusal(NOT_CONFIGURED));
    }),
    tunnelUse: Effect.fn("T3Connect.tunnelUse")(function* () {
      return yield* Effect.succeed(NO_TUNNEL_USE);
    }),
    discovery: Stream.make(Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE),
    refreshDiscovery: Effect.void,
    environments: Effect.succeed([]),
    devices: Effect.succeed([]),
    t3ChatLink: Effect.succeed({ available: false, link: null }),
    createT3ChatLinkRequest: Effect.fail(
      new T3ConnectRequestError({
        operation: "link-t3chat",
        text: [NOT_CONFIGURED],
        traceId: null,
      }),
    ),
    unlinkT3Chat: Effect.void,
    deregisterEnvironment: Effect.fn("T3Connect.deregisterEnvironment")(function* () {}),
    unregisterDevice: Effect.fn("T3Connect.unregisterDevice")(function* () {}),
    hostRequests: Effect.succeed([]),
    decideHostRequest: Effect.fn("T3Connect.decideHostRequest")(function* () {}),
    relayManaged: Stream.make([]),
    connectRelayEnvironment: Effect.fn("T3Connect.connectRelayEnvironment")(function* () {
      return yield* CloudEnvironmentLinkError.of([NOT_CONFIGURED]);
    }),
    linkableMachines: Effect.succeed([]),
    linkableMachinesFor: Effect.fn("T3Connect.linkableMachinesFor")(() => Effect.succeed([])),
    linkMachineStates: Stream.make([]),
    canMintPeerPairingCode: Effect.fn("T3Connect.canMintPeerPairingCode")(function* () {
      return yield* Effect.succeed(false);
    }),
    mintPeerPairingCode: Effect.fn("T3Connect.mintPeerPairingCode")(function* () {
      return yield* CloudEnvironmentLinkError.of([NOT_CONFIGURED]);
    }),
  }),
);
