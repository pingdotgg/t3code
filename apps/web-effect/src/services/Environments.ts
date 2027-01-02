import type { ServerConfigSubscriptionOptions } from "@t3tools/client-runtime/state/server";
import * as ClientState from "@t3tools/client-runtime/state/client-state";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import * as ThreadVisits from "@t3tools/client-runtime/state/thread-visits";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@t3tools/client-runtime/state/threads";
import {
  ClientCapabilities,
  type ConnectionPersistenceError,
} from "@t3tools/client-runtime/platform";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  Connection,
  ConnectionOnboarding,
  EnvironmentNotRegisteredError,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  canRemoveRoute,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
  environmentMcpUrl,
  hasRelayRoute,
  isLearned,
  isPairedOverConnect,
  isRelayLearnedRoute,
  signsInThroughConnect,
  presentConnectionDiagnosis,
  presentConnectionState,
  connectionCatalogDisplayUrl,
  hasSavedBearerRoute,
  connectionRouteKind,
  routeHttpBaseUrl,
  PullRequestRoutingPermissions,
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
  type ConnectionAttemptError,
  type ConnectionCatalogEntry,
  type PullRequestRoutingPermission,
  type ConnectionTarget,
  type SupervisorConnectionPhase,
  type SupervisorConnectionState,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { msg } from "gt-i18n";
import {
  isRpcClientError,
  type RpcSession,
  type WsRpcProtocolClient,
} from "@t3tools/client-runtime/rpc";
import {
  resolveDeviceHubAccess,
  type DeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import { fetchEnvironmentSessionState } from "@t3tools/client-runtime/state/session";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { ThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
  sessionHasLegacyPermissions,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DesktopSshEnvironmentTargetSchema } from "@t3tools/contracts/ipc";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { expectsPrimaryEnvironment, isLocalEnvironmentDisabled } from "../cloud/hostedApp.ts";
import { DesktopBridgeRef } from "../lib/desktop.ts";
import { storedMessages } from "../i18n/messages.ts";
import { hostEnvironmentId } from "./connection/desktop.ts";
import * as BackgroundActivityReporter from "./connection/backgroundActivityReporter.ts";
import * as IdleThreadPages from "./connection/idleThreadPages.ts";
import * as ConnectionPlatform from "./connection/platform.ts";
import type * as T3Rpc from "./T3Rpc.ts";
import { sparseSettingsReply } from "./serverSettingsWire.ts";

/** client-runtime's ConnectionDiagnosis, each string a marked `msg` the view resolves. */
export const ConnectionDiagnosisView = Schema.Struct({
  headline: Schema.String,
  hops: Schema.Array(
    Schema.Struct({
      hop: Schema.String,
      label: Schema.String,
      result: Schema.Literals(["ok", "failed", "unchecked"]),
    }),
  ),
  steps: Schema.Array(Schema.String),
  facts: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  moreInfoUrl: Schema.NullOr(Schema.String),
});
export type ConnectionDiagnosisView = typeof ConnectionDiagnosisView.Type;

/** One saved way to reach an environment, preferred first. */
export const EnvironmentRoute = Schema.Struct({
  routeId: Schema.String,
  /** A marked `msg`, as connectionRouteLabelText words it. */
  label: Schema.String,
  address: Schema.NullOr(Schema.String),
  learned: Schema.Boolean,
  inUse: Schema.Boolean,
  refused: Schema.Boolean,
  removable: Schema.Boolean,
  /** Paired with a code minted over T3 Connect, so a T3 Connect sign-out removes it. */
  pairedDirectly: Schema.optional(Schema.Boolean),
  /** An address T3 Connect found that this device can pair, over its live T3 Connect session. */
  directPairable: Schema.optional(Schema.Boolean),
  /** client-runtime's connectionRouteKind: relay, loopback, lan, tailnet, vpn, ssh or public. */
  kind: Schema.optional(
    Schema.Literals(["relay", "loopback", "lan", "tailnet", "vpn", "ssh", "public"]),
  ),
  /** The SSH host an SSH route reaches, with its port, so discovery leaves out only that one. */
  sshTarget: Schema.optional(DesktopSshEnvironmentTargetSchema),
  /** A Tailscale route over https, which the map names by its own label. */
  tailnetHttps: Schema.optional(Schema.Boolean),
});
export type EnvironmentRoute = typeof EnvironmentRoute.Type;

/** One registered environment as the UI shows it. */
export const EnvironmentEntry = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  primary: Schema.Boolean,
  /** This computer's own service, which stands in for the primary while Local is off. */
  host: Schema.optional(Schema.Boolean),
  /** The supervisor's phase: available, offline, connecting, backoff, connected or blocked. */
  phase: Schema.String,
  error: Schema.NullOr(Schema.String),
  /** The saved address, for environments this browser added. */
  address: Schema.NullOr(Schema.String),
  /** Whether the connection is switched on; the primary always is. */
  enabled: Schema.optional(Schema.Boolean),
  /** Pinned on this device, so pickers and lists show it ahead of the rest. */
  pinned: Schema.optional(Schema.Boolean),
  attempt: Schema.optional(Schema.Number),
  /** When the supervisor retries next, in epoch milliseconds, while it backs off. */
  retryAt: Schema.optional(Schema.NullOr(Schema.Number)),
  /** What failed on the way there; null while connected, off, or not yet failed. */
  diagnosis: Schema.optional(Schema.NullOr(ConnectionDiagnosisView)),
  routes: Schema.optional(Schema.Array(EnvironmentRoute)),
  mcpUrl: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * apps/web's environmentTransportLabel: how this device reaches the machine. `label` may be a
   * marked message (resolve it in the view); `via` wraps it as "via {route}".
   */
  transport: Schema.optional(Schema.Struct({ label: Schema.String, via: Schema.Boolean })),
  /** client-runtime's presented phase: available, offline, connecting, reconnecting, connected, unsupported or error. */
  connectionPhase: Schema.optional(
    Schema.Literals([
      "available",
      "offline",
      "connecting",
      "reconnecting",
      "connected",
      "error",
      "unsupported",
    ]),
  ),
  /** Reached only through T3 Connect, so its diagnosis offers "Add direct route". */
  relayOnly: Schema.optional(Schema.Boolean),
  /** Reached through an SSH tunnel, whose loopback address forwards only the server's API port. */
  ssh: Schema.optional(Schema.Boolean),
  /** The host waits for this device to be approved (apps/web's awaitingApproval). */
  awaitingApproval: Schema.optional(Schema.Boolean),
  /** This device's T3 Connect sign-in never loaded, so only a reload can reconnect. */
  signInMissing: Schema.optional(Schema.Boolean),
  /** The host refuses this client version; `blocked` when no saved bearer route can still reach it. */
  unsupported: Schema.optional(Schema.Boolean),
  /** The host refuses this client until its server is updated (apps/web's serverUpdateRequired). */
  serverUpdateRequired: Schema.optional(Schema.Boolean),
  blocked: Schema.optional(Schema.Boolean),
  /** The last failure's trace id, offered as "Copy trace ID" while it is failing. */
  traceId: Schema.optional(Schema.NullOr(Schema.String)),
  /** Whether a saved endpoint exists that pull request sharing can be granted for. */
  pullRequestRoutable: Schema.optional(Schema.Boolean),
  /** Its place in the registry's catalog, the order apps/web's Usage lists environments in. */
  catalogOrder: Schema.optional(Schema.Number),
});
export type EnvironmentEntry = typeof EnvironmentEntry.Type;

/**
 * apps/web's isLocalConnection: the server runs on this client's machine. An SSH tunnel also gives
 * a loopback URL, but only for the forwarded API port, so the provider's callback port on the
 * remote stays unreachable.
 */
export const isLocalEnvironment = (entry: EnvironmentEntry | undefined) =>
  entry !== undefined &&
  entry.ssh !== true &&
  entry.address !== null &&
  isLoopbackHost(new URL(entry.address).hostname);

export type PairingInput = (
  | { readonly pairingUrl: string }
  | { readonly host: string; readonly pairingCode: string }
) & {
  /** Pairing fails before spending the code when the address reaches another machine. */
  readonly expectedEnvironmentId?: EnvironmentId;
};

class EnvironmentNotConnectedError extends Schema.TaggedError<EnvironmentNotConnectedError>()(
  "EnvironmentNotConnectedError",
  { environmentId: EnvironmentId },
) {
  override get message(): string {
    return "The environment is not connected.";
  }
}

class RelayHttpUnsupportedError extends Schema.TaggedError<RelayHttpUnsupportedError>()(
  "RelayHttpUnsupportedError",
  { environmentId: EnvironmentId },
) {
  override get message(): string {
    return "T3 Connect environments are not supported here.";
  }
}

/** Memory layers stand in for an environment and have no RPC to reach. */
export class RpcUnavailableError extends Schema.TaggedError<RpcUnavailableError>()(
  "RpcUnavailableError",
  {},
) {
  override get message(): string {
    return "RPC is unavailable in memory mode";
  }
}

/** Why an environment's RPC client could not be had. */
export const ClientError = Schema.Union([
  EnvironmentNotConnectedError,
  EnvironmentNotRegisteredError,
  RpcUnavailableError,
]);
export type ClientError = typeof ClientError.Type;

export const isClientError = Schema.is(ClientError);

/** Why `T3Rpc.mediaAccess` could not reach a media path on the environment. */
export type MediaAccessError =
  | ClientError
  | Effect.Error<ReturnType<typeof resolveDeviceHubAccess>>;

type RegistryError<
  K extends "setEnabled" | "setPinned" | "remove" | "removeRoute" | "reorderRoutes",
> = Effect.Error<ReturnType<EnvironmentRegistry.EnvironmentRegistry["Service"][K]>>;

export class Environments extends Context.Service<
  Environments,
  {
    /** Every registered environment with its live connection state, primary first. */
    readonly entries: Stream.Stream<ReadonlyArray<EnvironmentEntry>>;
    /** The page origin's environment id, once the registry has it. */
    readonly primaryId: Effect.Effect<EnvironmentId>;
    /**
     * The environment the app root's own services reach: the primary, or on a client with none
     * (the hosted app, or a desktop with its local environment off) the first saved machine.
     */
    readonly rootId: Effect.Effect<EnvironmentId>;
    /** The RPC and HTTP clients for one environment; `null` is the page origin's, the primary. */
    readonly rpc: (environmentId: EnvironmentId | null) => T3Rpc.T3Rpc["Service"];
    readonly retry: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /** The supervisor's full state, for client-runtime's connection diagnosis wording. */
    readonly connectionState: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<SupervisorConnectionState, EnvironmentNotRegisteredError>;
    /** apps/web's "Disconnect server": switches the connection off (its threads hide) or back on. */
    readonly setEnabled: (
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<void, RegistryError<"setEnabled">>;
    /** Pins the environment on this device, which keeps it at the top of pickers and lists. */
    readonly setPinned: (
      environmentId: EnvironmentId,
      pinned: boolean,
    ) => Effect.Effect<void, RegistryError<"setPinned">>;
    readonly add: (
      input: PairingInput,
    ) => Effect.Effect<
      EnvironmentId,
      Effect.Error<
        ReturnType<ConnectionOnboarding.ConnectionOnboarding["Service"]["registerPairing"]>
      >
    >;
    /** Whether `host` answers this device as `environmentId`; nothing is sent but the question. */
    readonly reaches: (input: {
      readonly host: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<boolean>;
    readonly remove: (environmentId: EnvironmentId) => Effect.Effect<void, RegistryError<"remove">>;
    /** Each environment's pull request sharing permission on this device. */
    readonly pullRequestRouting: Stream.Stream<
      ReadonlyMap<EnvironmentId, PullRequestRoutingPermission>
    >;
    readonly setPullRequestRouting: (
      environmentId: EnvironmentId,
      permission: PullRequestRoutingPermission,
    ) => Effect.Effect<void, ConnectionAttemptError | EnvironmentNotRegisteredError>;
    /**
     * The environment's live connection, for client-runtime's environment HTTP helpers; none
     * while it is not connected.
     */
    readonly prepared: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PreparedConnection>>;
    /** Which scopes this client's session on the environment grants, read from the host. */
    /**
     * This browser's DPoP device key, which environments know its T3 Connect sessions by; null
     * while unknown, as client-runtime's deviceKeyAtom.
     */
    readonly deviceKey: Effect.Effect<string | null>;
    readonly sessionGrants: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<SessionGrants, SessionGrantsError>;
    /** Pairs a route T3 Connect found with a code minted over the live T3 Connect session. */
    readonly pairRouteDirectly: (
      environmentId: EnvironmentId,
      routeId: string,
    ) => Effect.Effect<void, ConnectionAttemptError | ConnectionPersistenceError>;
    /** Forgets one route; removing the last one removes the environment, as `remove` does. */
    readonly removeRoute: (
      environmentId: EnvironmentId,
      routeId: string,
    ) => Effect.Effect<void, RegistryError<"removeRoute">>;
    /** Saves the routes' preference order, preferred first. */
    readonly reorderRoutes: (
      environmentId: EnvironmentId,
      routeIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, RegistryError<"reorderRoutes">>;
    /** Renames the environment on its server, so every device shows the new name. */
    readonly setLabel: (
      environmentId: EnvironmentId,
      label: string,
    ) => Effect.Effect<
      void,
      | ClientError
      | Effect.Error<ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverUpdateSettings]>>
    >;
  }
>()("@t3tools/web-effect/services/Environments") {}

/** The scopes a session grants; `authenticated: false` when the host refused it. */
export interface SessionGrants {
  readonly authenticated: boolean;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  /** The session was paired before scoped permissions (contracts' `sessionHasLegacyPermissions`). */
  readonly legacyPermissions?: boolean;
}

export class SessionGrantsError extends Schema.TaggedError<SessionGrantsError>()(
  "SessionGrantsError",
  { environmentId: EnvironmentId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read this session's permissions.";
  }
}

const isNotConnected = Schema.is(EnvironmentNotConnectedError);

/**
 * apps/web's useEnvironmentScope: whether the session grants `scope` there, read once the
 * environment is connected. A read made while it still connects waits for it rather than failing,
 * as apps/web's session state fills in once the connection is up.
 */
export const sessionGrantsScopeOnceConnected = (
  environmentId: EnvironmentId,
  scope: AuthEnvironmentScope,
) =>
  Environments.use((environments) => environments.sessionGrants(environmentId)).pipe(
    // oxlint-disable-next-line t3code/no-unbounded-retry -- waits only while the environment is still connecting; any other error or interruption ends it
    Effect.retry({
      while: (error) => isNotConnected(error.cause),
      schedule: Schedule.spaced("500 millis"),
    }),
    Effect.map((grants) => grants.authenticated && grants.scopes.includes(scope)),
  );

/**
 * Whether each connected environment's session grants `orchestration:operate`, read again when
 * the connected set changes. An environment whose session could not be read is left out.
 */
export const operateGrants = Stream.unwrap(
  Effect.map(Environments, (environments) =>
    environments.entries.pipe(
      Stream.map((entries) =>
        entries.flatMap((entry) => (entry.phase === "connected" ? [entry.environmentId] : [])),
      ),
      Stream.changesWith((a, b) => a.length === b.length && a.every((id, i) => id === b[i])),
      Stream.switchMap((ids) =>
        Stream.fromEffect(
          Effect.forEach(ids, (id) =>
            environments.sessionGrants(id).pipe(
              Effect.map((grants): ReadonlyArray<readonly [EnvironmentId, boolean]> => [
                [id, grants.authenticated && grants.scopes.includes(AuthOrchestrationOperateScope)],
              ]),
              Effect.orElseSucceed(() => []),
            ),
          ),
        ),
      ),
      Stream.map((granted): ReadonlyMap<EnvironmentId, boolean> => new Map(granted.flat())),
    ),
  ),
);

/**
 * The scopes the host grants this session, read as apps/web's loadEnvironmentSessionState reads
 * them: a relay session signs its request, and an expired one renews.
 */
const readSessionGrants = Effect.fn("Environments.readSessionGrants")(function* (
  prepared: PreparedConnection,
  services: {
    readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
    readonly remoteAuthorization: Option.Option<
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
    >;
  },
) {
  const state = yield* fetchEnvironmentSessionState({ prepared, ...services });
  return {
    authenticated: state.authenticated,
    scopes: AUTH_SCOPE_OPTIONS.flatMap(({ scope }) =>
      sessionGrantsScope(state, scope) ? [scope] : [],
    ),
    legacyPermissions: sessionHasLegacyPermissions(state),
  } satisfies SessionGrants;
});

const CLIENT_WAIT = "20 seconds";

function entryAddress(entry: ConnectionCatalogEntry): string | null {
  const target = entry.target;
  if (target._tag === "PrimaryConnectionTarget") return target.httpBaseUrl;
  return Option.match(entry.profile, {
    onNone: () => null,
    onSome: (profile) => ("httpBaseUrl" in profile ? String(profile.httpBaseUrl) : null),
  });
}

/**
 * apps/web's settingsScopeEnvironmentLabel: the name, then its host when another environment
 * has the same name, so pickers can tell two machines called the same apart.
 */
export function environmentDisplayLabel(
  env: Pick<EnvironmentEntry, "environmentId" | "label" | "address">,
  all: ReadonlyArray<Pick<EnvironmentEntry, "environmentId" | "label" | "address">>,
): string {
  const hostOf = (address: string | null) => {
    if (address === null) return null;
    try {
      return new URL(address).host;
    } catch {
      return address;
    }
  };
  const duplicates = all.filter(
    (other) => other.environmentId !== env.environmentId && other.label === env.label,
  );
  if (duplicates.length === 0) return env.label;
  const host = hostOf(env.address);
  const secondary =
    host === null || duplicates.some((other) => hostOf(other.address) === host)
      ? env.environmentId
      : host;
  return `${env.label} · ${secondary}`;
}

// Diagnosis, route and failure wording stays marked for the view to resolve in its locale. A
// message naming the host is an object, so it is kept as stored text to fit the entry's schema.
const keepMarked = storedMessages;

const sshTargetText = (target: {
  readonly hostname: string;
  readonly username?: string | null | undefined;
  readonly port?: number | null | undefined;
}) => {
  const host =
    target.port && target.hostname.includes(":") ? `[${target.hostname}]` : target.hostname;
  const authority = target.username ? `${target.username}@${host}` : host;
  return target.port ? `${authority}:${target.port}` : authority;
};

const sshTargetOf = (route: ReturnType<typeof connectionRoutes>[number]) => {
  const profile =
    route.target._tag === "SshConnectionTarget" ? Option.getOrNull(route.profile) : null;
  return profile?._tag === "SshConnectionProfile" ? { sshTarget: profile.target } : {};
};

function transportOf(
  entry: ConnectionCatalogEntry,
  routes: ReturnType<typeof connectionRoutes>,
  activeRouteId: string | null,
): { readonly label: string; readonly via: boolean } {
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return { label: keepMarked(msg("This machine")), via: false };
  }
  if (routes.length > 1) {
    const active = routes.find((route) => connectionRouteId(route.target) === activeRouteId);
    return active === undefined
      ? { label: connectionRouteLabelText(routes[0]!, keepMarked), via: false }
      : { label: connectionRouteLabelText(active, keepMarked), via: true };
  }
  if (hasRelayRoute(entry)) return { label: "T3 Connect", via: false };
  if (
    entry.target._tag === "BearerConnectionTarget" &&
    entry.target.connectionId.startsWith("local:")
  ) {
    return { label: "WSL", via: false };
  }
  if (
    entry.target._tag === "SshConnectionTarget" &&
    Option.isSome(entry.profile) &&
    entry.profile.value._tag === "SshConnectionProfile"
  ) {
    return { label: `SSH ${sshTargetText(entry.profile.value.target)}`, via: false };
  }
  return {
    label: connectionCatalogDisplayUrl(entry) ?? keepMarked(msg("Remote link")),
    via: false,
  };
}

/** One catalog entry and its supervisor state, as the UI shows them; pure. */
export function presentEntry(
  environmentId: EnvironmentId,
  entry: ConnectionCatalogEntry,
  state: SupervisorConnectionState,
  activeTarget: Option.Option<ConnectionTarget>,
): EnvironmentEntry {
  const primary = entry.target._tag === "PrimaryConnectionTarget";
  const label = entry.target.label;
  const routes = connectionRoutes(entry);
  const activeRouteId =
    state.phase === "connected" && Option.isSome(activeTarget)
      ? connectionRouteId(activeTarget.value)
      : null;
  const activeSignsInThroughConnect = signsInThroughConnect(
    routes.find((route) => connectionRouteId(route.target) === activeRouteId),
  );
  const diagnosis =
    entry.enabled && state.phase !== "connected"
      ? presentConnectionDiagnosis(
          {
            hostLabel: label,
            state,
            via: routes.length === 1 && hasRelayRoute(entry) ? "relay" : "direct",
            relayStatus: null,
          },
          keepMarked,
        )
      : null;
  return {
    environmentId,
    label,
    primary,
    phase: state.phase as SupervisorConnectionPhase,
    error: diagnosis?.headline ?? (state.lastFailure === null ? null : state.lastFailure.detail),
    address: entryAddress(entry),
    transport: transportOf(entry, routes, activeRouteId),
    relayOnly: routes.length === 1 && hasRelayRoute(entry),
    ...(entry.target._tag === "SshConnectionTarget" ? { ssh: true } : {}),
    serverUpdateRequired: entry.serverUpdateRequired === true,
    ...((presentation) => ({
      connectionPhase: presentation.phase,
      traceId: presentation.traceId,
      awaitingApproval: presentation.awaitingApproval === true,
      ...(presentation.signInMissing === true ? { signInMissing: true } : {}),
      unsupported: presentation.phase === "unsupported",
      blocked: presentation.phase === "unsupported" && !hasSavedBearerRoute(entry),
    }))(presentConnectionState(state)),
    enabled: primary || entry.enabled,
    pinned: entry.pinned === true,
    attempt: state.attempt,
    retryAt: state.phase === "backoff" ? state.retryAt : null,
    diagnosis:
      diagnosis === null
        ? null
        : {
            headline: diagnosis.headline,
            hops: diagnosis.hops.map((hop) => ({ ...hop })),
            steps: [...diagnosis.steps],
            facts: diagnosis.facts.map(([factLabel, value]) => [factLabel, value] as const),
            moreInfoUrl: diagnosis.moreInfoUrl,
          },
    // The primary's own route draws its wire on the environments map.
    routes: routes.map((route) => {
      const routeId = connectionRouteId(route.target);
      return {
        routeId,
        label: connectionRouteLabelText(route, keepMarked),
        address: connectionRouteAddress(route),
        learned: isLearned(route),
        inUse: routeId === activeRouteId,
        refused: state.refusedRouteIds.includes(routeId),
        removable: canRemoveRoute(routes, route),
        pairedDirectly: isPairedOverConnect(route),
        directPairable: activeSignsInThroughConnect && isRelayLearnedRoute(route),
        kind: connectionRouteKind(route),
        ...sshTargetOf(route),
        tailnetHttps:
          connectionRouteKind(route) === "tailnet" &&
          routeHttpBaseUrl(route)?.startsWith("https:") === true,
      };
    }),
    pullRequestRoutable: pullRequestRoutingConnectionKey(entry) !== null,
    mcpUrl: primary
      ? null
      : environmentMcpUrl({
          entry,
          connectedTarget: Option.getOrNull(activeTarget),
        }),
  };
}

/** Pinned first, as client-runtime's orderPinnedEnvironmentsFirst; then the primary, then by label. */
export const sortEntries = (list: ReadonlyArray<EnvironmentEntry>) =>
  list.toSorted(
    (a, b) =>
      Number(b.pinned === true) - Number(a.pinned === true) ||
      Number(b.primary) - Number(a.primary) ||
      a.label.localeCompare(b.label),
  );

const values = <A, E, R>(self: Stream.Stream<Option.Option<A>, E, R>): Stream.Stream<A, E, R> =>
  self.pipe(
    Stream.filter(Option.isSome),
    Stream.map((option) => option.value),
  );

const sameIds = (a: ReadonlyArray<EnvironmentId>, b: ReadonlyArray<EnvironmentId>) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
  const mediaHttp = yield* HttpClient.HttpClient;
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const sameOriginHttp = mediaHttp.pipe(HttpClient.filterStatusOk);
  const { origin: pageOrigin } = yield* ConnectionPlatform.PageLocation;
  const desktop = yield* DesktopBridgeRef;
  const expectsPrimary = expectsPrimaryEnvironment(desktop);
  // The page's own server takes paths relative to the page.
  const pageOriginHttp = sameOriginHttp.pipe(
    HttpClient.mapRequest((request) =>
      request.url.startsWith("/") ? HttpClientRequest.prependUrl(request, pageOrigin) : request,
    ),
  );

  const catalog = SubscriptionRef.changes(registry.entries);
  const pullRequestRoutingPermissions = yield* PullRequestRoutingPermissions;

  // Waits for the registry to name the primary; the stream ends only with the app.
  const primaryId: Effect.Effect<EnvironmentId> = catalog.pipe(
    Stream.map((entries) => {
      for (const [id, entry] of entries) {
        if (entry.target._tag === "PrimaryConnectionTarget") return Option.some(id);
      }
      return Option.none<EnvironmentId>();
    }),
    values,
    Stream.runHead,
    Effect.flatMap(
      Option.match({ onNone: () => Effect.never, onSome: (id) => Effect.succeed(id) }),
    ),
  );

  // A desktop with its local environment off: this computer's own service, as apps/web's
  // localEnvironmentIdAtom.
  const hostId = yield* Effect.cached(
    desktop === undefined || expectsPrimary
      ? Effect.succeed(Option.none<EnvironmentId>())
      : hostEnvironmentId(desktop),
  );

  // With no primary (the hosted app, or a desktop with its local environment off), this
  // computer's service, else the first saved machine, fills the primary's place for the app
  // root's services; the UI still knows it is not a primary.
  const rootId: Effect.Effect<EnvironmentId> = expectsPrimary
    ? primaryId
    : Effect.flatMap(hostId, (host) =>
        catalog.pipe(
          Stream.map((entries) =>
            Option.isSome(host) && entries.has(host.value)
              ? host
              : Option.fromUndefinedOr(
                  [...entries]
                    .toSorted(
                      ([idA, a], [idB, b]) =>
                        a.target.label.localeCompare(b.target.label) || idA.localeCompare(idB),
                    )
                    .at(0)?.[0],
                ),
          ),
          values,
          Stream.runHead,
          Effect.flatMap(
            Option.match({ onNone: () => Effect.never, onSome: (id) => Effect.succeed(id) }),
          ),
        ),
      );

  const resolveId = (environmentId: EnvironmentId | null) =>
    environmentId === null ? rootId : Effect.succeed(environmentId);

  // One state stream per registered environment, re-paired only when the set of ids changes.
  const entries: Stream.Stream<ReadonlyArray<EnvironmentEntry>> = Stream.unwrap(
    Effect.map(hostId, (host) =>
      catalog.pipe(
        Stream.map((map) => [...map.keys()].toSorted()),
        Stream.changesWith(sameIds),
        Stream.switchMap((ids) =>
          ids.length === 0
            ? Stream.succeed([] as ReadonlyArray<EnvironmentEntry>)
            : Stream.mergeAll(
                ids.map((id) =>
                  Stream.zipLatest(
                    Stream.zipLatest(
                      catalog.pipe(
                        Stream.map((map) =>
                          Option.map(Option.fromUndefinedOr(map.get(id)), (entry) => ({
                            entry,
                            catalogOrder: [...map.keys()].indexOf(id),
                          })),
                        ),
                        values,
                      ),
                      // Removed between the id list and this read: the next id list drops it.
                      registry
                        .stateChanges(id)
                        .pipe(Stream.catchTag("EnvironmentNotRegisteredError", () => Stream.empty)),
                    ),
                    activeTargets(id),
                  ).pipe(
                    Stream.map(([[{ entry, catalogOrder }, state], active]) => ({
                      ...presentEntry(id, entry, state, active),
                      ...(Option.contains(host, id) ? { host: true } : {}),
                      catalogOrder,
                    })),
                  ),
                ),
                { concurrency: "unbounded" },
              ).pipe(
                Stream.mapAccum(
                  () => new Map<string, EnvironmentEntry>(),
                  (byId, entry) => {
                    const next = new Map(byId).set(entry.environmentId, entry);
                    return [
                      next,
                      next.size === ids.length ? [sortEntries([...next.values()])] : [],
                    ];
                  },
                ),
              ),
        ),
      ),
    ),
  );

  // The route the live connection uses, or none; a missing supervisor reads as none.
  const activeTargets = (id: EnvironmentId): Stream.Stream<Option.Option<ConnectionTarget>> =>
    Stream.concat(
      Stream.succeed(Option.none<ConnectionTarget>()),
      registry
        .runStream(
          id,
          Stream.unwrap(
            Effect.map(Effect.service(EnvironmentSupervisor.EnvironmentSupervisor), (supervisor) =>
              SubscriptionRef.changes(supervisor.prepared),
            ),
          ),
        )
        .pipe(
          Stream.map((prepared) => Option.map(prepared, (value) => value.target)),
          Stream.catchTag("EnvironmentNotRegisteredError", () => Stream.empty),
        ),
    ).pipe(
      Stream.changesWith((a, b) =>
        Option.isNone(a)
          ? Option.isNone(b)
          : Option.isSome(b) && connectionRouteId(a.value) === connectionRouteId(b.value),
      ),
    );

  // Runs under registry.run, which supplies the environment's supervisor.
  const currentPrepared = Effect.flatMap(
    Effect.service(EnvironmentSupervisor.EnvironmentSupervisor),
    (supervisor) => SubscriptionRef.get(supervisor.prepared),
  );

  // Runs under registry.runStream/followStream, which supply the environment's supervisor.
  const sessions = () =>
    Stream.unwrap(
      Effect.map(Effect.service(EnvironmentSupervisor.EnvironmentSupervisor), (supervisor) =>
        SubscriptionRef.changes(supervisor.session),
      ),
    );

  const rpc = (environmentId: EnvironmentId | null): T3Rpc.T3Rpc["Service"] => {
    const id = resolveId(environmentId);
    // Waits for the supervisor's session; the supervisor alone owns reconnecting.
    const client: Effect.Effect<WsRpcProtocolClient, ClientError> = id.pipe(
      Effect.flatMap((resolved) =>
        registry.runStream(resolved, sessions()).pipe(
          values,
          Stream.runHead,
          Effect.timeoutOption(CLIENT_WAIT),
          Effect.map(Option.flatten),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(new EnvironmentNotConnectedError({ environmentId: resolved })),
              onSome: (session) => Effect.succeed(session.client),
            }),
          ),
        ),
      ),
    );
    const followSession = <A, E>(
      run: (session: RpcSession) => Stream.Stream<A, E>,
    ): Stream.Stream<A, E> =>
      Stream.unwrap(
        Effect.map(id, (resolved) =>
          registry.followStream(resolved, sessions()).pipe(
            Stream.switchMap(
              Option.match({
                onNone: () => Stream.empty,
                onSome: (session) => {
                  // A dropped stream on a live session resubscribes; a replaced session
                  // interrupts this through switchMap.
                  const attempt: Stream.Stream<A, E> = run(session).pipe(
                    Stream.catchCause((cause) =>
                      cause.reasons.length > 0 &&
                      cause.reasons.every(
                        (reason) => reason._tag === "Fail" && isRpcClientError(reason.error),
                      )
                        ? Stream.fromEffect(Effect.sleep("2 seconds")).pipe(
                            Stream.drain,
                            Stream.concat(Stream.suspend(() => attempt)),
                          )
                        : Stream.failCause(cause),
                    ),
                  );
                  return attempt;
                },
              }),
            ),
          ),
        ),
      );
    const follow = <A, E>(
      run: (client: WsRpcProtocolClient) => Stream.Stream<A, E>,
    ): Stream.Stream<A, E> => followSession((session) => run(session.client));
    // In Electron the page's origin is the app protocol, so the primary goes through its
    // connection (and the desktop's bearer) like every other environment. With no primary the
    // page's origin serves no environment, and the stand-in is a saved machine.
    const onPage = environmentId === null && desktop === undefined && expectsPrimary;
    const http = onPage
      ? pageOriginHttp
      : sameOriginHttp.pipe(
          HttpClient.mapRequestEffect((request) =>
            Effect.gen(function* () {
              const resolved = yield* id;
              const current = yield* registry.run(resolved, currentPrepared);
              if (Option.isNone(current)) {
                return yield* new EnvironmentNotConnectedError({ environmentId: resolved });
              }
              const prepared = current.value;
              const authorization = prepared.httpAuthorization;
              if (authorization?._tag === "Dpop") {
                return yield* new RelayHttpUnsupportedError({ environmentId: resolved });
              }
              const based = HttpClientRequest.prependUrl(
                request,
                prepared.httpBaseUrl.replace(/\/$/, ""),
              );
              return authorization === null
                ? based
                : HttpClientRequest.bearerToken(based, authorization.token);
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ request, cause }),
                  }),
              ),
            ),
          ),
          // Saved environments authenticate by bearer token, never this origin's cookie.
          HttpClient.transformResponse(
            Effect.provideService(FetchHttpClient.RequestInit, { credentials: "omit" }),
          ),
        );
    const signedHttp = onPage
      ? pageOriginHttp
      : sameOriginHttp.pipe(
          HttpClient.mapRequestEffect((request) =>
            Effect.gen(function* () {
              const resolved = yield* id;
              const current = yield* registry.run(resolved, currentPrepared);
              if (Option.isNone(current)) {
                return yield* new EnvironmentNotConnectedError({ environmentId: resolved });
              }
              return HttpClientRequest.prependUrl(
                request,
                current.value.httpBaseUrl.replace(/\/$/, ""),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ request, cause }),
                  }),
              ),
            ),
          ),
          HttpClient.transformResponse(
            Effect.provideService(FetchHttpClient.RequestInit, { credentials: "omit" }),
          ),
        );
    const resolveUrl = (relativeUrl: string) =>
      onPage
        ? Effect.sync(() => new URL(relativeUrl, pageOrigin).href)
        : Effect.gen(function* () {
            const resolved = yield* id;
            const current = yield* registry.run(resolved, currentPrepared);
            if (Option.isNone(current)) {
              return yield* new EnvironmentNotConnectedError({ environmentId: resolved });
            }
            return new URL(relativeUrl, current.value.httpBaseUrl).href;
          });
    const mediaAccess = (basePath: string): Effect.Effect<DeviceHubAccess, MediaAccessError> =>
      onPage
        ? Effect.sync(() => {
            const httpBase = `${pageOrigin}${basePath}`;
            return {
              httpBase,
              wsBase: httpBase.replace(/^http/u, "ws"),
              query: {},
              credentials: true,
            };
          })
        : Effect.gen(function* () {
            const resolved = yield* id;
            const current = yield* registry.run(resolved, currentPrepared);
            if (Option.isNone(current)) {
              return yield* new EnvironmentNotConnectedError({ environmentId: resolved });
            }
            return yield* resolveDeviceHubAccess({
              prepared: current.value,
              hubBasePath: basePath,
            }).pipe(Effect.provideService(HttpClient.HttpClient, mediaHttp));
          });
    const tryRun = <A, E>(
      operation: Effect.Effect<
        A,
        E,
        EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
      >,
    ): Effect.Effect<A, E | ClientError> =>
      Effect.flatMap(id, (resolved) =>
        registry.run(resolved, Effect.provideService(operation, SecureRandom.SecureRandom, random)),
      );
    // A cached shell can show before the socket is up, so an operation waits for the session.
    const run = <A, E>(
      operation: Effect.Effect<
        A,
        E,
        EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
      >,
    ): Effect.Effect<A, E | ClientError> => Effect.andThen(client, () => tryRun(operation));
    return {
      environmentId: id,
      client,
      run,
      tryRun,
      follow,
      mediaAccess,
      http,
      signedHttp,
      resolveUrl,
      reset: id.pipe(Effect.flatMap((resolved) => registry.retryNow(resolved))),
    };
  };

  return Environments.of({
    entries,
    primaryId,
    rootId,
    rpc,
    retry: Effect.fn("Environments.retry")(function* (environmentId: EnvironmentId) {
      yield* registry.retryNow(environmentId);
    }),
    connectionState: (environmentId) => registry.stateChanges(environmentId),
    setEnabled: Effect.fn("Environments.setEnabled")(function* (
      environmentId: EnvironmentId,
      enabled: boolean,
    ) {
      yield* registry.setEnabled(environmentId, enabled);
    }),
    setPinned: Effect.fn("Environments.setPinned")(function* (
      environmentId: EnvironmentId,
      pinned: boolean,
    ) {
      yield* registry.setPinned(environmentId, pinned);
    }),
    add: Effect.fn("Environments.add")(function* (input: PairingInput) {
      const { expectedEnvironmentId, ...rest } = input;
      return yield* onboarding.registerPairing({
        ...rest,
        ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
      });
    }),
    reaches: Effect.fn("Environments.reaches")(function* ({ host, environmentId }) {
      return yield* onboarding.reaches({ host, environmentId });
    }),
    remove: Effect.fn("Environments.remove")(function* (environmentId: EnvironmentId) {
      yield* registry.remove(environmentId);
    }),
    pairRouteDirectly: Effect.fn("Environments.pairRouteDirectly")(function* (
      environmentId: EnvironmentId,
      routeId: string,
    ) {
      yield* onboarding.pairDirectly({ environmentId, routeId });
    }),
    removeRoute: Effect.fn("Environments.removeRoute")(function* (
      environmentId: EnvironmentId,
      routeId: string,
    ) {
      yield* registry.removeRoute(environmentId, routeId);
    }),
    reorderRoutes: Effect.fn("Environments.reorderRoutes")(function* (
      environmentId: EnvironmentId,
      routeIds: ReadonlyArray<string>,
    ) {
      yield* registry.reorderRoutes(environmentId, routeIds);
    }),
    setLabel: Effect.fn("Environments.setLabel")(function* (
      environmentId: EnvironmentId,
      label: string,
    ) {
      const client = yield* rpc(environmentId).client;
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: { environmentName: label.trim() },
        ...sparseSettingsReply,
      });
    }),
    pullRequestRouting: Stream.zipLatest(catalog, pullRequestRoutingPermissions.changes).pipe(
      Stream.map(
        ([map, permissions]) =>
          new Map(
            [...map].map(
              ([id, entry]) => [id, pullRequestRoutingPermissionFor(entry, permissions)] as const,
            ),
          ),
      ),
    ),
    setPullRequestRouting: Effect.fn("Environments.setPullRequestRouting")(function* (
      environmentId: EnvironmentId,
      permission: PullRequestRoutingPermission,
    ) {
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
      if (entry === undefined) return yield* new EnvironmentNotRegisteredError({ environmentId });
      yield* pullRequestRoutingPermissions.set(entry, permission);
    }),
    prepared: Effect.fn("Environments.prepared")(function* (environmentId: EnvironmentId) {
      return yield* registry
        .run(environmentId, currentPrepared)
        .pipe(Effect.orElseSucceed(() => Option.none<PreparedConnection>()));
    }),
    deviceKey: Option.match(signer, {
      onNone: () => Effect.succeed(null),
      onSome: (present): Effect.Effect<string | null> =>
        present.thumbprint.pipe(Effect.orElseSucceed(() => null)),
    }),
    sessionGrants: Effect.fn("Environments.sessionGrants")(function* (
      environmentId: EnvironmentId,
    ) {
      const fail = (cause: unknown) => new SessionGrantsError({ environmentId, cause });
      const prepared = yield* registry
        .run(environmentId, currentPrepared)
        .pipe(Effect.mapError(fail));
      if (Option.isNone(prepared)) {
        return yield* fail(new EnvironmentNotConnectedError({ environmentId }));
      }
      return yield* readSessionGrants(prepared.value, { signer, remoteAuthorization }).pipe(
        Effect.provideService(HttpClient.HttpClient, mediaHttp),
        Effect.mapError(fail),
      );
    }),
  });
});

/** Only this machine's environment feeds theme palettes, unless the desktop's local one is off. */
export const subscribesEnvironmentThemes = (target: ConnectionTarget) =>
  target._tag === "PrimaryConnectionTarget" || isLocalEnvironmentDisabled();

// The sessions' config subscription options; the server config state reuses that subscription.
export const serverConfigOptions = {
  keybindingsOverridesOnly: true,
  sparseSettings: true,
  environmentThemes: subscribesEnvironmentThemes,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
} satisfies ServerConfigSubscriptionOptions;

/**
 * The app runs `layer`, on the browser's connection platform and `fetch`. This is the same layer
 * on another platform, for Play tests: client-runtime's fake platform and a fetch to fake hosts.
 */
export const layerOnPlatform = <A, E, R>(
  platform: Layer.Layer<A, E, R>,
  fetch: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
) =>
  Layer.merge(
    Layer.effect(Environments, make),
    Layer.merge(ThreadVisits.layer, IdleThreadPages.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ClientState.layer(serverConfigOptions),
          // One ledger for the client: the visit tracker records opens that composer search ranks by.
          ThreadOpens.layer,
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          ShellSnapshotLoader.layer,
          BoundedThreadSnapshotLoader.layer,
          ThreadHistoryController.layer,
          PullRequestDiffLoader.layer,
        ),
      ),
    ),
  ).pipe(
    // client-runtime's registry, supervisors and authorization over this platform; T3 Connect
    // reads the registry, relay discovery and relay client too.
    Layer.provideMerge(
      BackgroundActivityReporter.layer.pipe(
        Layer.provideMerge(
          Connection.layerWithOptions({ ...serverConfigOptions, pingInterval: "10 seconds" }).pipe(
            Layer.provideMerge(Layer.merge(platform, BackgroundActivityReporter.layerObserver)),
          ),
        ),
      ),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
    // The timeline draws history gaps, so a long newest turn opens on its prompt and latest rows.
    Layer.provide(Layer.succeed(ClientCapabilities.TimelineHistoryGaps, true)),
    Layer.provide(fetch),
    // The page's own server takes its session cookie; saved environments answer CORS with `*`,
    // which a credentialed request fails, and authenticate by bearer token instead.
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: "same-origin" })),
    Layer.orDie,
  );

export const layer = layerOnPlatform(ConnectionPlatform.layer);
