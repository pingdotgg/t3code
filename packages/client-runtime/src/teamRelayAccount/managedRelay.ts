import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import {
  TEAM_RELAY_CONNECT_PATH,
  TEAM_RELAY_TUNNEL_ENVIRONMENTS_PATH,
  TeamRelayConnectResponse,
  type TeamRelayTunnelEnvironment,
  TeamRelayTunnelEnvironments,
} from "@t3tools/contracts/teamRelayTunnel";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import type { TeamRelayAccount } from "./account.ts";
import { isInactiveKeyError, signedJsonRequest, TeamRelayRequestError } from "./request.ts";

/** Session "token" for callers that expect one: every request is signed by the account's key. */
export const TEAM_RELAY_SESSION_TOKEN = "team-relay-signed-requests";

export interface TeamRelayManagedRelayOptions {
  readonly relayUrl: string;
  /** Read on every request, so a sign-out applies at once. */
  readonly account: Effect.Effect<TeamRelayAccount | null>;
  /** The relay said this account's key is revoked or its person is inactive. */
  readonly onInactive: (account: TeamRelayAccount) => Effect.Effect<void>;
}

const endpointOf = (environment: TeamRelayTunnelEnvironment): RelayManagedEndpoint => ({
  httpBaseUrl: environment.httpBaseUrl,
  wsBaseUrl: environmentEndpointUrl(environment.httpBaseUrl, "/ws").replace(/^http/, "ws"),
  providerKind: "manual",
});

const requestFailed =
  (action: ManagedRelay.ManagedRelayRequestAction) => (cause: TeamRelayRequestError) =>
    new ManagedRelay.ManagedRelayRequestFailedError({
      action,
      cause,
      transportFailed: cause.reason === "network" || cause.reason === "timeout",
      ...(cause.status === undefined ? {} : { status: cause.status }),
    });

/** T3 Connect's client, answered by the Team Relay: docs/internals/23_mobile-account.md. */
const makeManagedRelay = Effect.fn("teamRelayAccount.makeManagedRelay")(function* (
  options: TeamRelayManagedRelayOptions,
) {
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const services = yield* Effect.context<HttpClient.HttpClient | SecureRandom.SecureRandom>();

  const signedOut = new TeamRelayRequestError({ reason: "refused", status: 401 });
  const requireAccount = options.account.pipe(
    Effect.filterOrFail(
      (account): account is TeamRelayAccount => account !== null,
      () => signedOut,
    ),
  );

  // One screen asks for the list and then each environment's status; that is one request. Keyed by
  // the key itself, so one account's answer can never be given to the next.
  const lists = yield* Cache.makeWith(
    (secretKey: string) =>
      signedJsonRequest({
        secretKey,
        method: "GET",
        url: new URL(TEAM_RELAY_TUNNEL_ENVIRONMENTS_PATH, options.relayUrl).toString(),
        response: TeamRelayTunnelEnvironments,
      }).pipe(
        Effect.map((response) => response.environments),
        Effect.provideContext(services),
      ),
    {
      capacity: 2,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.seconds(2) : Duration.zero),
    },
  );

  const listFor = (account: TeamRelayAccount) =>
    Cache.get(lists, account.secretKey).pipe(
      Effect.tapError((error) =>
        isInactiveKeyError(error) ? options.onInactive(account) : Effect.void,
      ),
    );

  const find = Effect.fnUntraced(function* (
    account: TeamRelayAccount,
    environmentId: EnvironmentId,
  ) {
    const environments = yield* listFor(account);
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) return yield* new TeamRelayRequestError({ reason: "refused", status: 404 });
    return environment;
  });

  const unsupported = () =>
    Effect.fail(new ManagedRelay.ManagedRelayUrlInvalidError({ relayUrl: options.relayUrl }));

  return ManagedRelay.ManagedRelayClient.of({
    relayUrl: options.relayUrl,
    listEnvironments: Effect.fn("teamRelayAccount.listEnvironments")(
      function* () {
        const environments = yield* listFor(yield* requireAccount);
        return environments.map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.label,
          endpoint: endpointOf(environment),
          linkedAt: environment.linkedAt,
        }));
      },
      Effect.mapError(requestFailed("list relay-managed environments")),
    ),
    getEnvironmentStatus: Effect.fn("teamRelayAccount.getEnvironmentStatus")(
      function* (input: { readonly environmentId: EnvironmentId }) {
        const environment = yield* find(yield* requireAccount, input.environmentId);
        return {
          environmentId: input.environmentId,
          endpoint: endpointOf(environment),
          status: environment.online ? ("online" as const) : ("offline" as const),
          checkedAt: DateTime.formatIso(yield* DateTime.now),
        };
      },
      Effect.mapError(requestFailed("get relay environment status")),
    ),
    connectEnvironment: Effect.fn("teamRelayAccount.connectEnvironment")(function* (input: {
      readonly environmentId: EnvironmentId;
    }) {
      const clientProofKeyThumbprint = yield* signer.thumbprint;
      return yield* Effect.gen(function* () {
        const account = yield* requireAccount;
        const environment = yield* find(account, input.environmentId);
        const response = yield* signedJsonRequest({
          secretKey: account.secretKey,
          method: "POST",
          url: environmentEndpointUrl(environment.httpBaseUrl, TEAM_RELAY_CONNECT_PATH),
          payload: { environmentId: input.environmentId, clientProofKeyThumbprint },
          response: TeamRelayConnectResponse,
        }).pipe(
          Effect.provideContext(services),
          Effect.tapError((error) =>
            isInactiveKeyError(error) ? options.onInactive(account) : Effect.void,
          ),
        );
        return { ...response, endpoint: endpointOf(environment) };
      }).pipe(Effect.mapError(requestFailed("connect relay environment")));
    }),
    unlinkEnvironment: Effect.fn("teamRelayAccount.unlinkEnvironment")(
      function* (input: { readonly environmentId: EnvironmentId }) {
        const account = yield* requireAccount;
        yield* signedJsonRequest({
          secretKey: account.secretKey,
          method: "DELETE",
          url: new URL(
            `${TEAM_RELAY_TUNNEL_ENVIRONMENTS_PATH}/${encodeURIComponent(input.environmentId)}`,
            options.relayUrl,
          ).toString(),
          response: Schema.Unknown,
        }).pipe(
          Effect.provideContext(services),
          Effect.tapError((error) =>
            isInactiveKeyError(error) ? options.onInactive(account) : Effect.void,
          ),
        );
        yield* Cache.invalidate(lists, account.secretKey);
        return { ok: true as const };
      },
      Effect.mapError(requestFailed("unlink relay environment")),
    ),
    listDevices: Effect.fn("teamRelayAccount.listDevices")(() => Effect.succeed([])),
    listHostRequests: Effect.fn("teamRelayAccount.listHostRequests")(() => Effect.succeed([])),
    resetTokenCache: Cache.invalidateAll(lists),
    createEnvironmentLinkChallenge: unsupported,
    linkEnvironment: unsupported,
    getT3ChatLink: unsupported,
    approveHostRequest: unsupported,
    rejectHostRequest: unsupported,
    createT3ChatLinkRequest: unsupported,
    unlinkT3Chat: unsupported,
    registerDevice: unsupported,
    unregisterDevice: unsupported,
    registerLiveActivity: unsupported,
    getAgentActivitySnapshot: unsupported,
  });
});

export const layerManagedRelay = (options: TeamRelayManagedRelayOptions) =>
  Layer.effect(ManagedRelay.ManagedRelayClient, makeManagedRelay(options));
