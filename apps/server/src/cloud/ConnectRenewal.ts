// During a T3 Connect outage this host decides alone whether a device it knows may come back in. It
// asks for everything the relay would. See docs/internals/06_t3-connect.md.
import * as ManagedLimits from "../policy/managedLimits.ts";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ConnectRenewal from "../auth/ConnectRenewal.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountSignIn from "./AccountSignIn.ts";
import { CLOUD_LINKED_USER_ID, CLOUD_LINK_REVOKED, RELAY_URL_SECRET } from "./config.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";

// Counts from the relay's own approval, which a renewal never moves. The last renewal lasts up to an
// hour, so nobody stays in for more than a day without the relay.
const RENEWAL_LIMIT = Duration.hours(23);
const RELAY_ANSWER_TIMEOUT = "4 seconds";

const make = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const endpointRuntime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const accountSignIn = yield* AccountSignIn.AccountSignIn;
  const httpClient = yield* HttpClient.HttpClient;

  const readText = (name: string) =>
    secrets.get(name).pipe(
      Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
      Effect.mapError(
        (cause) => new EnvironmentAuth.ServerAuthLinkedCloudAccountReadError({ cause }),
      ),
    );

  /**
   * Whether the machine is still in the account. Removing it deletes its tunnel right away, and the
   * tunnel doesn't depend on the relay, so this holds without asking the relay.
   */
  const isStillLinked = Effect.gen(function* () {
    if (Option.isSome(yield* readText(CLOUD_LINK_REVOKED))) return false;
    return ((yield* endpointRuntime.inspectConnector)?.readyConnections ?? 0) > 0;
  });

  /** While the relay answers, only the relay lets devices in. */
  const relayIsOut = Effect.gen(function* () {
    const saved = yield* readText(RELAY_URL_SECRET);
    const relayUrl = Option.isSome(saved) ? normalizeSecureRelayUrl(saved.value) : null;
    if (relayUrl === null) return false;
    return yield* httpClient.get(new URL("/health", relayUrl)).pipe(
      Effect.map((response) => response.status >= 500),
      Effect.timeout(RELAY_ANSWER_TIMEOUT),
      Effect.orElseSucceed(() => true),
    );
  });

  const refuse = (diagnostic: string) =>
    new EnvironmentAuth.ServerAuthInvalidCredentialError({ diagnostic });

  return {
    renew: Effect.fn("ConnectRenewal.renew")(function* (
      request: ConnectRenewal.ConnectRenewalRequest,
    ) {
      const { accessToken, accountToken, proofKeyThumbprint } = request;
      const readApproval = sessions
        .readConnectApproval(accessToken, proofKeyThumbprint)
        .pipe(Effect.mapError(EnvironmentAuth.toSessionVerificationError));

      const connectApproval = yield* readApproval;
      const age = (yield* DateTime.now).epochMilliseconds - connectApproval.approvedAt;
      if (age >= Duration.toMillis(RENEWAL_LIMIT)) return yield* refuse("approved too long ago");
      if (!ManagedLimits.allowsConnect(policy)) return yield* refuse("T3 Connect is not allowed");
      // Before anything leaves this machine, so a repeated request can't cause more.
      yield* request.consumeProof;
      if (!(yield* isStillLinked)) return yield* refuse("this machine's tunnel is down");
      const [signIn, isOut] = yield* Effect.all([accountSignIn.verify(accountToken), relayIsOut], {
        concurrency: 2,
      });
      if (!isOut) return yield* refuse("T3 Connect is answering");
      const linkedAccount = yield* readText(CLOUD_LINKED_USER_ID);
      if (
        Option.isNone(signIn) ||
        Option.isNone(linkedAccount) ||
        signIn.value.accountId !== linkedAccount.value ||
        signIn.value.signInId !== connectApproval.signInId
      ) {
        return yield* refuse("the device's account sign-in is not live");
      }
      // Those answers took time, in which the link may have been removed.
      if (!(yield* isStillLinked)) return yield* refuse("this machine's tunnel is down");

      // From here on this is an ordinary T3 Connect sign-in.
      const { requireConnectDeviceApproval } = yield* settings.getSettings.pipe(
        Effect.mapError((cause) => new EnvironmentAuth.ServerAuthConnectDevicesError({ cause })),
      );
      const { credential } = yield* auth
        .issueConnectCredential({
          proofKeyThumbprint,
          requireApproval: requireConnectDeviceApproval,
          // The device may have been revoked meanwhile.
          onlyIf: readApproval,
        })
        .pipe(
          Effect.catchTags({
            ManagedPolicyRefusedError: () => refuse("T3 Connect is not allowed"),
          }),
        );
      return yield* auth.exchangeBootstrapCredentialForAccessToken(
        credential,
        undefined,
        request.requestMetadata,
        {
          proofKeyThumbprint,
          connectApproval,
          ...(request.includeRpcWebSocketTicket ? { includeRpcWebSocketTicket: true } : {}),
        },
      );
    }),
  };
});

export const layer = Layer.effect(ConnectRenewal.ConnectRenewal, make);
