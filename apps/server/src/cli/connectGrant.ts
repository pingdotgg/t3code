import { AuthRelayConfigureScope } from "@t3tools/contracts";
import { RelayApi } from "@t3tools/contracts/relay";
import * as RelayClient from "@t3tools/shared/relayClient";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClientError } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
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

// Per-phase budgets stay within Daytona's 45 s LINK_TIMEOUT while keeping post-redemption errors distinct.
const PROOF_TIMEOUT = Duration.seconds(10);
const REDEEM_TIMEOUT = Duration.seconds(15);
const APPLY_TIMEOUT = Duration.seconds(15);

const linkedJson = (environmentId: string) => JSON.stringify({ status: "linked", environmentId });

/** Posts a proof over a grant to the relay via the typed RelayApi client. */
export const postGrantLink = Effect.fn("cli.connect.post_grant_link")(function* (
  relayUrl: string,
  proof: string,
) {
  const client = yield* HttpApiClient.make(RelayApi, {
    baseUrl: relayUrl,
  });
  return yield* client.hostEnrollment
    .linkEnvironmentWithGrant({
      payload: {
        proof,
        notificationsEnabled: true,
        liveActivitiesEnabled: true,
        managedTunnelsEnabled: true,
      },
    })
    .pipe(
      withRelayClientTracing,
      Effect.catch((error) => {
        if (HttpClientError.isHttpClientError(error)) {
          if (error.reason._tag === "StatusCodeError") {
            return fail(`T3 Connect refused the link (HTTP ${error.reason.response.status}).`);
          }
          return fail("Could not reach T3 Connect. Check this machine's network connection.");
        }
        if (typeof error === "object" && error !== null && "message" in error) {
          const message = String(error.message).slice(0, 500);
          return fail(`T3 Connect refused the link: ${message}`);
        }
        return fail("T3 Connect returned an unexpected response.");
      }),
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
  const installed = yield* acquireRelayClientForLink(
    yield* RelayClient.RelayClient,
    () => Effect.succeed(true),
    () => Effect.void,
  );
  if (Option.isNone(installed)) return yield* fail("Could not install the T3 relay client.");
  const relayUrl = yield* relayUrlConfig;
  const link = yield* Effect.gen(function* () {
    const server = yield* RunningServer.serverClient(origin, [AuthRelayConfigureScope]);
    const proof = yield* server.connect
      .linkProof({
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
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: PROOF_TIMEOUT,
          orElse: () => fail("Timed out waiting for the local T3 server to sign the link proof."),
        }),
      );
    const link = yield* postGrantLink(relayUrl, proof).pipe(
      Effect.timeoutOrElse({
        duration: REDEEM_TIMEOUT,
        orElse: () => fail("Timed out waiting for T3 Connect to redeem the grant."),
      }),
    );
    yield* server.connect
      .relayConfig({
        headers: {},
        payload: {
          relayUrl,
          relayIssuer: link.relayIssuer,
          cloudUserId: link.cloudUserId,
          environmentCredential: link.environmentCredential,
          cloudMintPublicKey: link.cloudMintPublicKey,
          endpointRuntime: link.endpointRuntime,
        },
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: APPLY_TIMEOUT,
          orElse: () =>
            fail(
              "The relay redeemed the grant, but applying the link to the local T3 server timed out.",
            ),
        }),
        Effect.catchIf(
          (error) => !CliError.isCliError(error),
          (error) =>
            fail(
              `The relay redeemed the grant, but applying the link to the local T3 server failed: ${error.message}`,
            ),
        ),
      );
    return link;
  }).pipe(
    Effect.scoped,
    Effect.catchIf(
      (error) => !CliError.isCliError(error),
      (error) => fail(`Could not link this machine: ${error.message}`),
    ),
  );
  yield* Console.log(
    flags.json ? linkedJson(link.environmentId) : "Linked. This machine is on T3 Connect.",
  );
});
