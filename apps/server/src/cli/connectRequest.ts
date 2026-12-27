import { hostRequestCode, maskHostRequestAddress } from "@t3tools/shared/hostRequest";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as HostEnrollment from "../cloud/HostEnrollment.ts";
import { cliOidcSettings, hasCloudPublicConfig, relayUrlConfig } from "../cloud/publicConfig.ts";
import * as ServerConfig from "../config.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags } from "./config.ts";
import { acquireRelayClientForLink, requireConnectAllowed, runCloudCommand } from "./connect.ts";
import { resolveHostCliHint } from "./invocation.ts";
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
  json: jsonFlag,
} as const;

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: "host-request", userMessage: message }));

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
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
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
      // `t3 doctor` holds the ownership lock too, but only a server publishes a runtime record.
      readPersistedServerRuntimeState(serverRuntimeStatePath).pipe(
        Effect.map((record) =>
          Option.isSome(record) && isServerOwnershipHeld(serverRuntimeStatePath)
            ? "T3 Code is running here. Keep it running so it can link after approval."
            : `Start \`${serveCommand}\` to finish linking.`,
        ),
        Effect.map((nextStep) => `Background service not ready: ${error.message} ${nextStep}`),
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
  // `--json` prints the address masked, and masking a masked address changes nothing.
  if (address === maskHostRequestAddress(address)) {
    return yield* fail(`${address} is masked. Enter the full email address.`);
  }
  // An existing link stays. Unlinking first is an explicit choice.
  if (yield* HostEnrollment.isLinkedLocally) {
    return yield* Console.log(flags.json ? ALREADY_LINKED_JSON : ALREADY_LINKED);
  }

  if (yield* cliOidcSettings) {
    return yield* fail(
      "This relay uses OIDC sign-in and cannot verify email requests. Run t3 connect link on this machine instead.",
    );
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
    Effect.provide(EnvironmentKeys.layer),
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
            Effect.provide(EnvironmentKeys.layer),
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
