import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { hostRequestCode } from "@t3tools/shared/hostRequest";
import * as RelayClient from "@t3tools/shared/relayClient";
import { AuthRelayConfigureScope } from "@t3tools/contracts";
import { RelayEnvironmentLinkResponse } from "@t3tools/contracts/relay";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as HostEnrollment from "../cloud/HostEnrollment.ts";
import { parseManagedEndpointLocalOrigin } from "../cloud/linkChecks.ts";
import { hasCloudPublicConfig, relayUrlConfig } from "../cloud/publicConfig.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags } from "./config.ts";
import { acquireRelayClientForLink, requireConnectAllowed, runCloudCommand } from "./connect.ts";
import { resolveHostCliHint } from "./invocation.ts";
import * as RunningServer from "./runningServer.ts";
import * as CliService from "./service.ts";

const ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const ALREADY_LINKED = "This machine is already linked to T3 Connect. Nothing changed.";
const ALREADY_LINKED_JSON = JSON.stringify({ status: "already_linked", message: ALREADY_LINKED });

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print one JSON object for scripts and agents."),
  Flag.withDefault(false),
);

export const hostRequestFlags = {
  for: Flag.String("for").pipe(
    Flag.withDescription(
      "Ask to add this machine to the T3 account with this verified email. Someone signed in to that account approves it from another device. This machine never receives the account's sign-in.",
    ),
    Flag.optional,
  ),
  grant: Flag.String("grant").pipe(
    Flag.withDescription(
      "Link this machine with a single-use grant from the T3 relay that provisioned it. The running server links at once, with no approval.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
} as const;

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: "host-request", userMessage: message }));

const layerSigningKey = EnvironmentKeys.layer.pipe(Layer.provide(NodeCrypto.layer));

const codeOf = (record: HostEnrollment.LocalHostRequest) =>
  hostRequestCode({ requestId: record.requestId, hostKeyThumbprint: record.hostKeyThumbprint });

/** The structured result agents read. Never contains a secret or the full address. */
const toJson = (record: HostEnrollment.LocalHostRequest, extra?: Record<string, unknown>) =>
  JSON.stringify(
    {
      requestId: record.requestId,
      status: record.status,
      code: codeOf(record),
      for: record.maskedAddress,
      expiresAt: record.expiresAt,
      lastError: record.lastError,
      ...extra,
    },
    null,
    2,
  );

/** Makes sure something runs the enrollment poller after this command exits. */
const ensureBackgroundServer = Effect.fn("cli.connect.request_service")(function* (
  baseDir: Option.Option<string>,
) {
  const serveCommand = yield* resolveHostCliHint("serve", baseDir);
  return yield* (yield* BootService.BootService).status.pipe(
    Effect.flatMap((service) =>
      service.supported
        ? CliService.reconcileService().pipe(
            Effect.map((result) =>
              result.changed
                ? CliService.formatServiceChange(result)
                : "Background service running.",
            ),
          )
        : Effect.succeed(
            `No background service on this machine. Keep \`${serveCommand}\` running so it can link after approval.`,
          ),
    ),
    Effect.catch((error) =>
      Effect.succeed(
        `Background service not ready: ${error.message} Start \`${serveCommand}\` to finish linking.`,
      ),
    ),
  );
});

/**
 * `t3 connect --for <email>`: files a request, makes sure the background server runs, and exits.
 * The server links after approval, even across restarts.
 */
export const requestHostEnrollment = Effect.fn("cli.connect.request_host")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly address: string;
  readonly json: boolean;
}) {
  if (!hasCloudPublicConfig) return yield* fail("T3 Connect is unavailable in this build.");
  yield* requireConnectAllowed;
  const address = flags.address.trim();
  if (!ADDRESS_PATTERN.test(address)) return yield* fail("Enter a valid email address.");
  // An existing link stays. Unlinking first is an explicit choice.
  if (yield* HostEnrollment.isLinkedLocally) {
    return yield* Console.log(flags.json ? ALREADY_LINKED_JSON : ALREADY_LINKED);
  }

  const installed = yield* acquireRelayClientForLink(
    yield* RelayClient.RelayClient,
    () => Effect.succeed(true),
    () => Effect.void,
  );
  if (Option.isNone(installed)) return yield* fail("Could not install the T3 relay client.");

  const record = yield* HostEnrollment.createHostRequest({
    relayUrl: yield* relayUrlConfig,
    address,
    reported: yield* HostEnrollment.hostReported(packageJson.version),
  }).pipe(
    Effect.provide(layerSigningKey),
    Effect.catchTags({
      HostEnrollmentRefusedError: (error) => fail(error.message),
      HostEnrollmentUnavailableError: (error) => fail(error.message),
    }),
  );
  const service = yield* ensureBackgroundServer(flags.baseDir);
  const statusCommand = yield* resolveHostCliHint("connect request status", flags.baseDir);
  yield* Console.log(
    flags.json
      ? toJson(record, { service })
      : [
          `Asked to add this machine to the T3 account for ${record.maskedAddress}.`,
          "",
          `  Verification code  ${codeOf(record)}`,
          `  Expires            ${record.expiresAt}`,
          "",
          "On a device signed in to that account, open T3 Connect, check that the code matches, and add the machine.",
          "It connects by itself after approval, even after a restart. This command can exit now.",
          service,
          `Check: \`${statusCommand}\``,
        ].join("\n"),
  );
});

const GRANT_LINK_TIMEOUT = Duration.seconds(40);
const linkedJson = (environmentId: string) => JSON.stringify({ status: "linked", environmentId });
const GRANT_LINK_REQUEST = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  managedTunnelsEnabled: true,
} as const;

/** Posts a proof over a grant to the relay and decodes the link. */
const postGrantLink = Effect.fn("cli.connect.post_grant_link")(function* (
  relayUrl: string,
  proof: string,
) {
  const http = yield* HttpClient.HttpClient;
  const response = yield* HttpClientRequest.post(`${relayUrl}/v1/host/environment-links`).pipe(
    HttpClientRequest.bodyJson({ proof, ...GRANT_LINK_REQUEST }),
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

const requireRecord = HostEnrollment.readLocalHostRequest.pipe(
  Effect.filterOrElse(
    (record): record is HostEnrollment.LocalHostRequest => record !== null,
    () => fail("No T3 Connect request on this machine."),
  ),
);

const describeStatus = (record: HostEnrollment.LocalHostRequest) => {
  switch (record.status) {
    case "pending":
      return record.lastError
        ? `Waiting for approval. Last check: ${record.lastError}`
        : "Waiting for approval.";
    case "approved":
      return record.lastError
        ? `Approved. Linking failed and will retry: ${record.lastError}`
        : "Approved. Linking now.";
    case "linked":
      return "Linked. This machine is on T3 Connect.";
    case "cancelled":
      return record.lastError ? `Cancelled. ${record.lastError}` : "Cancelled.";
    case "rejected":
    case "expired":
    case "failed":
      return `${record.status[0]!.toUpperCase()}${record.status.slice(1)}. ${
        record.lastError ?? "Run `t3 connect --for <email>` to ask again."
      }`;
  }
};

const requestStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show this machine's T3 Connect request."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        // The background server keeps this record current. Only expiry is derived here.
        const saved = yield* requireRecord;
        const expired =
          HostEnrollment.isActiveHostRequestStatus(saved.status) &&
          saved.expiresAt <= DateTime.formatIso(yield* DateTime.now);
        const record = expired ? { ...saved, status: "expired" as const, lastError: null } : saved;
        yield* Console.log(
          flags.json
            ? toJson(record)
            : [
                `T3 Connect request for ${record.maskedAddress}`,
                `  Status             ${describeStatus(record)}`,
                `  Verification code  ${codeOf(record)}`,
                `  Expires            ${record.expiresAt}`,
              ].join("\n"),
        );
      }),
      { quietLogs: true },
    ),
  ),
);

const requestCancelCommand = Command.make("cancel", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Cancel this machine's T3 Connect request."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const record = yield* requireRecord;
        let next = record;
        if (HostEnrollment.isActiveHostRequestStatus(record.status)) {
          const status = yield* HostEnrollment.cancelHostRequest(record).pipe(
            Effect.provide(layerSigningKey),
            Effect.map((view) => view.status),
            Effect.catchTags({
              HostEnrollmentRefusedError: (error) =>
                error.status !== null
                  ? Effect.succeed(error.status)
                  : error.code === "host_request_not_found"
                    ? Effect.succeed("expired" as const)
                    : fail(error.message),
              HostEnrollmentUnavailableError: (error) => fail(error.message),
            }),
          );
          // A spent approval stays with the server, which finishes linking.
          if (status !== "linked") {
            next =
              (yield* HostEnrollment.updateHostRequestIfCurrent(record.requestId, { status })) ??
              record;
          } else {
            next = { ...record, status };
          }
        }
        yield* Console.log(
          flags.json
            ? toJson(next)
            : next.status === "cancelled"
              ? "Request cancelled. It cannot be approved now."
              : `The request was already ${next.status}.`,
        );
      }),
      { quietLogs: true },
    ),
  ),
);

export const connectRequestCommand = Command.make("request").pipe(
  Command.withDescription("Check or cancel a request made with `t3 connect --for`."),
  Command.withSubcommands([requestStatusCommand, requestCancelCommand]),
);
