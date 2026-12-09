import { AuthRelayConfigureScope } from "@t3tools/contracts";
import { RelayEnvironmentLinkResponse } from "@t3tools/contracts/relay";
import * as RelayClient from "@t3tools/shared/relayClient";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import { Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { parseManagedEndpointLocalOrigin } from "../cloud/linkChecks.ts";
import { hasCloudPublicConfig, relayUrlConfig } from "../cloud/publicConfig.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { acquireRelayClientForLink, requireConnectAllowed } from "./connect.ts";
import * as RunningServer from "./runningServer.ts";

export const grantFlag = Flag.String("grant").pipe(
  Flag.withDescription(
    "Link this machine with a single-use grant from the T3 relay that provisioned it. The running server links at once, with no approval.",
  ),
  Flag.optional,
);

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: "grant-link", userMessage: message }));

const GRANT_LINK_TIMEOUT = Duration.seconds(40);

const linkedJson = (environmentId: string) => JSON.stringify({ status: "linked", environmentId });

/** Posts a proof over a grant to the relay and decodes the link. */
const postGrantLink = Effect.fn("cli.connect.post_grant_link")(function* (
  relayUrl: string,
  proof: string,
) {
  const http = yield* HttpClient.HttpClient;
  const response = yield* HttpClientRequest.post(`${relayUrl}/v1/host/environment-links`).pipe(
    HttpClientRequest.bodyJson({
      proof,
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
    }),
    Effect.flatMap(http.execute),
    withRelayClientTracing,
    Effect.catch(() =>
      fail("Could not reach T3 Connect. Check this machine's network connection."),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    return yield* fail(
      `T3 Connect refused the link (HTTP ${response.status}): ${body.slice(0, 500)}`,
    );
  }
  return yield* HttpClientResponse.schemaBodyJson(RelayEnvironmentLinkResponse)(response).pipe(
    Effect.catch(() => fail("T3 Connect returned an unexpected response.")),
  );
});

/**
 * `t3 connect --grant <grant>`: links the running server with a grant from the relay that
 * provisioned this machine, the way a signed-in client links an environment: the server signs a
 * proof over the grant, the relay links, and the server installs the link and starts its tunnel.
 */
export const linkWithGrant = Effect.fn("cli.connect.link_grant")(function* (flags: {
  readonly grant: string;
  readonly json: boolean;
}) {
  if (!hasCloudPublicConfig) return yield* fail("T3 Connect is unavailable in this build.");
  yield* requireConnectAllowed;
  const installed = yield* acquireRelayClientForLink(
    yield* RelayClient.RelayClient,
    () => Effect.succeed(true),
    () => Effect.void,
  );
  if (Option.isNone(installed)) return yield* fail("Could not install the T3 relay client.");
  const config = yield* ServerConfig.ServerConfig;
  const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(running)) {
    return yield* fail("No T3 server runs on this machine. Start it, then link again.");
  }
  const origin = running.value.origin;
  const local = yield* Effect.try({
    try: () => parseManagedEndpointLocalOrigin(origin),
    catch: () =>
      new CliError.UserError({
        cause: "grant-link",
        userMessage: `The running server's address ${origin} cannot be linked.`,
      }),
  });
  const relayUrl = yield* relayUrlConfig;
  const link = yield* Effect.gen(function* () {
    const server = yield* RunningServer.serverClient(origin, [AuthRelayConfigureScope]);
    const proof = yield* server.connect.linkProof({
      headers: {},
      payload: {
        challenge: flags.grant,
        relayIssuer: relayUrl,
        endpoint: {
          httpBaseUrl: local.httpBaseUrl,
          wsBaseUrl: local.wsBaseUrl,
          providerKind: "cloudflare_tunnel",
        },
        origin: local.origin,
      },
    });
    const link = yield* postGrantLink(relayUrl, proof);
    yield* server.connect.relayConfig({
      headers: {},
      payload: {
        relayUrl,
        relayIssuer: link.relayIssuer,
        cloudUserId: link.cloudUserId,
        environmentCredential: link.environmentCredential,
        cloudMintPublicKey: link.cloudMintPublicKey,
        endpointRuntime: link.endpointRuntime,
      },
    });
    return link;
  }).pipe(
    Effect.scoped,
    Effect.timeout(GRANT_LINK_TIMEOUT),
    Effect.catchIf(
      (error) => !CliError.isCliError(error),
      (error) => fail(`Could not link this machine: ${error.message}`),
    ),
  );
  yield* Console.log(
    flags.json ? linkedJson(link.environmentId) : "Linked. This machine is on T3 Connect.",
  );
});
