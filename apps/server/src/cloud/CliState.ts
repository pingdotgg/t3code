import {
  RelayEnvironmentLinkChallengeResponse,
  RelayListEnvironmentsResponse,
} from "@t3tools/contracts/relay";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import { filterRelayResponse, relayRequestError } from "./relayResponse.ts";

export const CLOUD_CLI_DESIRED_LINK_SECRET = "cloud-cli-desired-link";

export type CliDesiredLinkMode = "managed" | "publish_only";

const MANAGED_BYTES = new TextEncoder().encode("managed");
const PUBLISH_ONLY_BYTES = new TextEncoder().encode("publish_only");

export const readCliDesiredCloudLink = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return Option.isSome(yield* secrets.get(CLOUD_CLI_DESIRED_LINK_SECRET));
});

export const readCliDesiredLinkMode = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const value = yield* secrets.get(CLOUD_CLI_DESIRED_LINK_SECRET);
  if (Option.isNone(value)) {
    return "managed" as CliDesiredLinkMode;
  }
  return new TextDecoder().decode(value.value) === "publish_only"
    ? ("publish_only" as CliDesiredLinkMode)
    : ("managed" as CliDesiredLinkMode);
});

export const setCliDesiredCloudLink = Effect.fn("cloud.cli_state.set_desired")(function* (
  desired: boolean,
  mode: CliDesiredLinkMode = "managed",
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (desired) {
    yield* secrets.set(
      CLOUD_CLI_DESIRED_LINK_SECRET,
      mode === "publish_only" ? PUBLISH_ONLY_BYTES : MANAGED_BYTES,
    );
  } else {
    yield* secrets.remove(CLOUD_CLI_DESIRED_LINK_SECRET);
  }
});

/**
 * Asks the CLI sign-in's account about the stored link, never through the environment credential
 * the relay briefly caches. The account comes from a relay-signed challenge: tokens may be opaque.
 * A listed link returns its `linkedAt`; `removed` marks the link revoked; `unconfirmed` (no
 * sign-in, other account) proves nothing.
 */
export const checkStoredCloudLink = Effect.fn("cloud.cli_state.check_stored_link")(
  function* (input: {
    readonly relayUrl: string;
    readonly accessToken: string | undefined;
    readonly environmentId: string;
  }) {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const [credential, linkedUserId, revoked] = yield* Effect.all([
      secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      secrets.get(CLOUD_LINKED_USER_ID),
      secrets.get(CLOUD_LINK_REVOKED),
    ]);
    if (Option.isNone(credential) || Option.isNone(linkedUserId)) return "no-link" as const;
    if (Option.isSome(revoked)) return "removed" as const;
    const accessToken = input.accessToken;
    if (accessToken === undefined) return "unconfirmed" as const;
    const httpClient = yield* HttpClient.HttpClient;
    const relayRead = <A, I>(
      request: HttpClientRequest.HttpClientRequest,
      schema: Schema.Codec<A, I>,
    ) =>
      request.pipe(
        HttpClientRequest.bearerToken(accessToken),
        httpClient.execute,
        Effect.flatMap(filterRelayResponse),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.timeout("10 seconds"),
        Effect.mapError(relayRequestError),
        withRelayClientTracing,
      );
    const { challenge } = yield* relayRead(
      HttpClientRequest.post(`${input.relayUrl}/v1/client/environment-link-challenges`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          notificationsEnabled: false,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: false,
        }),
      ),
      RelayEnvironmentLinkChallengeResponse,
    );
    const claims = yield* decodeRelayJwt(challenge).pipe(Effect.option);
    const linkedUser = new TextDecoder().decode(linkedUserId.value);
    if (Option.isNone(claims) || claims.value.sub !== linkedUser) return "unconfirmed" as const;
    const { environments } = yield* relayRead(
      HttpClientRequest.get(`${input.relayUrl}/v1/environments`),
      RelayListEnvironmentsResponse,
    );
    const listed = environments.find(
      (environment) => environment.environmentId === input.environmentId,
    );
    if (listed !== undefined) return { linkedAt: listed.linkedAt };
    yield* secrets.set(CLOUD_LINK_REVOKED, new TextEncoder().encode("true"));
    return "removed" as const;
  },
);

export const dropRevokedCloudLink = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (Option.isNone(yield* secrets.get(CLOUD_LINK_REVOKED))) {
    return false;
  }
  yield* Effect.all(
    [
      secrets.remove(CLOUD_LINKED_USER_ID),
      secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      secrets.remove(CLOUD_MINT_PUBLIC_KEY),
      secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
    ],
    { concurrency: "unbounded" },
  );
  // Last, so a failed removal above leaves the mark for the next attempt.
  yield* secrets.remove(CLOUD_LINK_REVOKED);
  return true;
});

export const clearPersistedCloudLink = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* Effect.all(
    [
      secrets.remove(CLOUD_CLI_DESIRED_LINK_SECRET),
      secrets.remove(CLOUD_LINKED_USER_ID),
      secrets.remove(RELAY_URL_SECRET),
      secrets.remove(RELAY_ISSUER_SECRET),
      secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      secrets.remove(CLOUD_MINT_PUBLIC_KEY),
      secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
      secrets.remove(PUBLISH_AGENT_ACTIVITY_SECRET),
      secrets.remove(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET),
      secrets.remove(CLOUD_LINK_REVOKED),
    ],
    { concurrency: "unbounded" },
  );
});
