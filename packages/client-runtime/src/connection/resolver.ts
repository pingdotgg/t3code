import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import {
  appendClientAnalyticsParams,
  currentClientAnalyticsParams,
  rpcSocketUrl,
} from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  SshConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  credentialMissingError,
  environmentMismatchError,
  mapRemoteEnvironmentError,
  profileMissingError,
} from "./errors.ts";
import {
  PullRequestRoutingPermissions,
  pullRequestRoutingConnectionKey,
} from "./pullRequestRoutingPermissions.ts";
import type {
  BearerConnectionTarget,
  ConnectionTarget,
  PreparedConnection,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import {
  appendOrchestrationProtocol,
  orchestrationProtocolCompatibilityError,
} from "./compatibility.ts";
import { credentialConnectionId } from "./routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export interface ConnectionPrepareOptions {
  /** Attempt-scoped descriptor already verified by a route check (never persisted for plain HTTP). */
  readonly verifiedDescriptor?: ExecutionEnvironmentDescriptor;
  /** Force fresh descriptor verification and fresh ticket minting (disables direct WS headers and RAM caches). */
  readonly bypassFastPath?: boolean;
  /** Primary bearer token rejected by the host, triggering `PrimaryEnvironmentAuth.refreshBearerToken`. */
  readonly rejectedPrimaryBearerToken?: string;
  /** Records which pre-WS HTTP shortcuts this preparation took. */
  readonly onFastPath?: (usage: RemoteEnvironmentAuthorization.AuthorizationFastPathUsage) => void;
}

export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    readonly prepare: (
      entry: ConnectionCatalogEntry,
      options?: ConnectionPrepareOptions,
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
    /**
     * Authorizes a socket without the orchestration protocol gate, for hosts
     * too old to connect normally. Only update RPCs may run over it.
     */
    readonly prepareForUpdate: (entry: ConnectionCatalogEntry) => Effect.Effect<
      {
        readonly prepared: PreparedConnection;
        readonly descriptor: ExecutionEnvironmentDescriptor;
      },
      ConnectionAttemptError
    >;
  }
>()("@t3tools/client-runtime/connection/resolver/ConnectionResolver") {}

const isBearerProfile = Schema.is(BearerConnectionProfile);
const isSshProfile = Schema.is(SshConnectionProfile);
const isBearerCredential = Schema.is(BearerConnectionCredential);

const authOptionsFromPrepare = (
  options?: ConnectionPrepareOptions,
): RemoteEnvironmentAuthorization.AuthorizationRequestOptions => ({
  fastPath: options?.bypassFastPath !== true,
  ...(options?.bypassFastPath === true ? { bypassFastPath: true } : {}),
  ...(options?.verifiedDescriptor === undefined
    ? {}
    : { verifiedDescriptor: options.verifiedDescriptor }),
  ...(options?.onFastPath === undefined ? {} : { onFastPath: options.onFastPath }),
});

const makePrimaryBroker = Effect.fn("clientRuntime.connection.broker.makePrimary")(function* () {
  const auth = yield* ClientCapabilities.PrimaryEnvironmentAuth;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.primary")(function* (
    target: PrimaryConnectionTarget,
    options?: ConnectionPrepareOptions,
  ) {
    const rejectedToken = options?.rejectedPrimaryBearerToken;
    const bearerToken =
      rejectedToken !== undefined
        ? auth.refreshBearerToken === undefined
          ? Option.none<string>()
          : yield* auth.refreshBearerToken(rejectedToken)
        : yield* auth.bearerToken;
    if (rejectedToken !== undefined) {
      if (Option.isNone(bearerToken) || bearerToken.value === rejectedToken) {
        return yield* new ConnectionBlockedError({
          reason: "authentication",
          ...translatableDetail(msg("The environment credential is invalid.")),
          hop: "server",
          via: "direct",
        });
      }
    }
    if (Option.isNone(bearerToken)) {
      const url = rpcSocketUrl(target.wsBaseUrl);
      yield* appendClientAnalyticsParams(url, presentation.metadata, "direct");
      return {
        environmentId: target.environmentId,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: url.toString(),
        httpAuthorization: null,
        target,
      } satisfies PreparedConnection;
    }

    const authorizeWithToken = (
      token: string,
      authOptions: RemoteEnvironmentAuthorization.AuthorizationRequestOptions,
    ) =>
      remote.authorizeBearer({
        expectedEnvironmentId: target.environmentId,
        httpBaseUrl: target.httpBaseUrl,
        wsBaseUrl: target.wsBaseUrl,
        bearerToken: token,
        connectionMethod: "direct",
        ...authOptions,
      });

    const authorized = yield* authorizeWithToken(
      bearerToken.value,
      authOptionsFromPrepare(options),
    ).pipe(
      Effect.catchIf(
        (error) =>
          rejectedToken === undefined &&
          auth.refreshBearerToken !== undefined &&
          error._tag === "ConnectionBlockedError" &&
          (error.reason === "authentication" || error.reason === "permission"),
        (authError) =>
          Effect.gen(function* () {
            yield* (
              remote.evictConnectionCaches?.({
                environmentId: target.environmentId,
                httpBaseUrl: target.httpBaseUrl,
              }) ?? Effect.void
            );
            const refreshed = yield* auth.refreshBearerToken!(bearerToken.value);
            if (Option.isNone(refreshed) || refreshed.value === bearerToken.value) {
              return yield* authError;
            }
            return yield* authorizeWithToken(refreshed.value, {
              fastPath: false,
              bypassFastPath: true,
              ...(options?.onFastPath === undefined ? {} : { onFastPath: options.onFastPath }),
            });
          }),
      ),
    );
    return {
      ...authorized,
      target,
    } satisfies PreparedConnection;
  });
});

const makeBearerBroker = Effect.fn("clientRuntime.connection.broker.makeBearer")(function* () {
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.bearer")(function* (
    entry: ConnectionCatalogEntry & { readonly target: BearerConnectionTarget },
    options?: ConnectionPrepareOptions,
  ) {
    const target = entry.target;
    const profile = yield* Effect.fromOption(entry.profile, () =>
      profileMissingError(target.connectionId),
    );
    if (!isBearerProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg`Connection profile ${{ connectionId: target.connectionId }} is not a bearer connection.`,
        ),
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    const authOptions = authOptionsFromPrepare(options);
    if (profile.authorization === "t3-connect") {
      const authorized = yield* remote.authorizeDpop({
        expectedEnvironmentId: target.environmentId,
        directEndpoint: { httpBaseUrl: profile.httpBaseUrl, wsBaseUrl: profile.wsBaseUrl },
        ...authOptions,
      });
      return { ...authorized, target } satisfies PreparedConnection;
    }
    const credential = yield* credentials.get(credentialConnectionId(target.connectionId)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(credentialMissingError(target.connectionId)),
          onSome: Effect.succeed,
        }),
      ),
    );
    const authorized =
      credential._tag === "DpopConnectionCredential"
        ? yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: target.environmentId,
            connectionId: credentialConnectionId(target.connectionId),
            httpBaseUrl: profile.httpBaseUrl,
            wsBaseUrl: profile.wsBaseUrl,
            ...authOptions,
          })
        : yield* remote.authorizeBearer({
            expectedEnvironmentId: target.environmentId,
            httpBaseUrl: profile.httpBaseUrl,
            wsBaseUrl: profile.wsBaseUrl,
            bearerToken: credential.token,
            connectionMethod: "direct",
            ...authOptions,
          });
    return {
      ...authorized,
      target,
    } satisfies PreparedConnection;
  });
});

const makeRelayBroker = Effect.fn("clientRuntime.connection.broker.makeRelay")(function* () {
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fnUntraced(
    function* (target: RelayConnectionTarget, options?: ConnectionPrepareOptions) {
      const authorized = yield* remote.authorizeDpop({
        expectedEnvironmentId: target.environmentId,
        ...authOptionsFromPrepare(options),
      });
      return {
        ...authorized,
        target,
      } satisfies PreparedConnection;
    },
    Effect.withSpan("clientRuntime.connection.broker.relay"),
    withRelayClientTracing,
  );
});

const makeSshBroker = Effect.fn("clientRuntime.connection.broker.makeSsh")(function* () {
  const profiles = yield* ConnectionProfileStore.ConnectionProfileStore;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.ssh")(function* (
    entry: ConnectionCatalogEntry & { readonly target: SshConnectionTarget },
    options?: ConnectionPrepareOptions,
  ) {
    const target = entry.target;
    const profile = yield* Effect.fromOption(entry.profile, () =>
      profileMissingError(target.connectionId),
    );
    if (!isSshProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg`Connection profile ${{ connectionId: target.connectionId }} is not an SSH connection.`,
        ),
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    // Each pairing adds a session on the host, so connects reuse the saved token.
    const saved = Option.getOrUndefined(yield* credentials.get(target.connectionId));
    const savedToken = saved !== undefined && isBearerCredential(saved) ? saved.token : undefined;
    const prepared = yield* ssh.prepare({
      connectionId: target.connectionId,
      expectedEnvironmentId: target.environmentId,
      target: profile.target,
      ...(savedToken === undefined ? {} : { bearerToken: savedToken }),
    });
    if (prepared.bearerToken !== savedToken) {
      yield* credentials.put(
        target.connectionId,
        new BearerConnectionCredential({ token: prepared.bearerToken }),
      );
    }
    const preparedProfile = new SshConnectionProfile({
      connectionId: profile.connectionId,
      environmentId: profile.environmentId,
      label: profile.label,
      target: prepared.bootstrap.target,
    });
    if (
      pullRequestRoutingConnectionKey(entry) !==
      pullRequestRoutingConnectionKey({ ...entry, profile: Option.some(preparedProfile) })
    ) {
      const permissions = yield* PullRequestRoutingPermissions;
      yield* permissions.forget(target.environmentId);
    }
    yield* profiles.put(preparedProfile);
    const authorized = yield* remote.authorizeBearer({
      expectedEnvironmentId: target.environmentId,
      httpBaseUrl: prepared.bootstrap.httpBaseUrl,
      wsBaseUrl: prepared.bootstrap.wsBaseUrl,
      bearerToken: prepared.bearerToken,
      connectionMethod: "ssh",
      ...authOptionsFromPrepare(options),
    });
    return {
      ...authorized,
      target,
    } satisfies PreparedConnection;
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const primary = yield* makePrimaryBroker();
  const bearer = yield* makeBearerBroker();
  const relay = yield* makeRelayBroker();
  const ssh = yield* makeSshBroker();
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const httpClient = yield* HttpClient.HttpClient;

  const authorize = Effect.fn("clientRuntime.connection.broker.authorize")(function* (
    entry: ConnectionCatalogEntry,
    options?: ConnectionPrepareOptions,
  ) {
    const target: ConnectionTarget = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
    });
    const authorized: PreparedConnection & {
      readonly descriptor?: ExecutionEnvironmentDescriptor;
    } = yield* (() => {
      switch (target._tag) {
        case "PrimaryConnectionTarget":
          return primary(target, options);
        case "BearerConnectionTarget":
          return bearer({ ...entry, target }, options);
        case "RelayConnectionTarget":
          return relay(target, options);
        case "SshConnectionTarget":
          return ssh({ ...entry, target }, options);
      }
    })();
    const { descriptor: authorizedDescriptor, ...prepared } = authorized;
    // Same-origin cookie Primary already talks to the origin that served the page (no Bearer/DPoP
    // credential in headers or URL), so it can safely reuse its verified descriptor across reconnects.
    const isSameOriginCookiePrimary =
      target._tag === "PrimaryConnectionTarget" &&
      (prepared.httpAuthorization === null || prepared.httpAuthorization === undefined);
    const canReuseVerifiedDescriptor =
      prepared.httpBaseUrl.startsWith("https:") || isSameOriginCookiePrimary;
    let descriptor = authorizedDescriptor;
    if (descriptor === undefined) {
      if (
        options?.verifiedDescriptor !== undefined &&
        options.verifiedDescriptor.environmentId === target.environmentId
      ) {
        descriptor = options.verifiedDescriptor;
      } else if (options?.bypassFastPath !== true && canReuseVerifiedDescriptor) {
        const cached = yield* (
          remote.lookupVerifiedHttpsDescriptor?.({
            expectedEnvironmentId: target.environmentId,
            httpBaseUrl: prepared.httpBaseUrl,
            ...(isSameOriginCookiePrimary ? { allowSameOriginCookiePrimary: true } : {}),
          }) ?? Effect.succeedNone
        );
        if (Option.isSome(cached)) {
          descriptor = cached.value;
          options?.onFastPath?.({
            usedCachedDescriptor: true,
            usedCachedTicket: false,
            usedDirectHeaders: false,
          });
        }
      }
      if (descriptor === undefined) {
        descriptor = yield* fetchRemoteEnvironmentDescriptor({
          httpBaseUrl: prepared.httpBaseUrl,
        }).pipe(
          Effect.mapError(mapRemoteEnvironmentError),
          Effect.provideService(HttpClient.HttpClient, httpClient),
        );
      }
      if (descriptor.environmentId !== target.environmentId) {
        return yield* environmentMismatchError({
          expected: target.environmentId,
          actual: descriptor.environmentId,
        });
      }
      if (canReuseVerifiedDescriptor) {
        yield* (
          remote.rememberVerifiedHttpsDescriptor?.({
            expectedEnvironmentId: target.environmentId,
            httpBaseUrl: prepared.httpBaseUrl,
            descriptor,
            ...(isSameOriginCookiePrimary ? { allowSameOriginCookiePrimary: true } : {}),
          }) ?? Effect.void
        );
      }
    } else if (descriptor.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: descriptor.environmentId,
      });
    }
    // The descriptor fetch takes time, and the user can turn telemetry off during it.
    const socketUrl = yield* currentClientAnalyticsParams(prepared.socketUrl);
    return { prepared: { ...prepared, socketUrl }, descriptor };
  });

  const prepare = Effect.fn("clientRuntime.connection.broker.prepare")(function* (
    entry: ConnectionCatalogEntry,
    options?: ConnectionPrepareOptions,
  ) {
    const { prepared, descriptor } = yield* authorize(entry, options);
    const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
    if (compatibilityError !== null) {
      return yield* compatibilityError;
    }
    return {
      ...prepared,
      descriptor,
      socketUrl: appendOrchestrationProtocol(prepared.socketUrl),
    };
  });

  const prepareForUpdate = (entry: ConnectionCatalogEntry) =>
    authorize(entry, { bypassFastPath: true });

  return ConnectionResolver.of({ prepare, prepareForUpdate });
});

export const layer = Layer.effect(ConnectionResolver, make);
