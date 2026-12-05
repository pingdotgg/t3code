import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import { CLOUD_LINK_REVOKED, CLOUD_LINKED_USER_ID } from "../cloud/config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as HostEnrollment from "../cloud/HostEnrollment.ts";
import { hasCloudPublicConfig, relayUrlConfig } from "../cloud/publicConfig.ts";
import { projectLocationFlags } from "./config.ts";
import { acquireRelayClientForLink, requireConnectAllowed, runCloudCommand } from "./connect.ts";
import { resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";

const MAX_INVITE_BYTES = 1_024;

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
  inviteFile: Flag.String("invite-file").pipe(
    Flag.withDescription(
      "Read a setup invite from this file, or from stdin with `-`. Links the request to the setup that made the invite. Also read from T3_CONNECT_INVITE.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
} as const;

/** The structured result agents read. Never contains a secret or the full address. */
const formatResultJson = (record: HostEnrollment.LocalHostRequest) =>
  JSON.stringify(
    {
      requestId: record.requestId,
      status: record.status,
      words: record.words,
      hostKeyThumbprint: record.hostKeyThumbprint,
      environmentId: record.environmentId,
      for: record.maskedAddress,
      expiresAt: record.expiresAt,
      lastError: record.lastError,
    },
    null,
    2,
  );

const ALREADY_LINKED = "This machine is already linked to T3 Connect. Nothing changed.";
const ALREADY_LINKED_JSON = JSON.stringify({ status: "already_linked", message: ALREADY_LINKED });

const readStdin = Effect.tryPromise({
  try: async () => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.byteLength;
      if (size > MAX_INVITE_BYTES) throw new Error("too large");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  },
  catch: () =>
    new HostEnrollment.HostEnrollmentInputError({
      message: "Could not read the invite from stdin.",
    }),
});

/** The invite stays out of argv, so other users on the machine cannot read it from the process list. */
const readInvite = Effect.fn("cli.connect.read_invite")(function* (
  inviteFile: Option.Option<string>,
) {
  const fromEnv = yield* Config.String("T3_CONNECT_INVITE").pipe(Config.option);
  if (Option.isNone(inviteFile)) {
    return Option.isSome(fromEnv) ? fromEnv.value.trim() : null;
  }
  if (inviteFile.value === "-") return (yield* readStdin).trim();
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(inviteFile.value).pipe(
    Effect.mapError(
      () =>
        new HostEnrollment.HostEnrollmentInputError({
          message: `Could not read the invite file ${inviteFile.value}.`,
        }),
    ),
  );
  return contents.trim();
});

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: "host-request", userMessage: message }));

const layerSigningKey = EnvironmentKeys.layer.pipe(Layer.provide(NodeCrypto.layer));

/**
 * `t3 connect --for <email>`: files a request, makes sure the background service runs so it can
 * link later, and exits. Nothing has to stay connected for the approval to land.
 */
export const requestHostEnrollment = Effect.fn("cli.connect.request_host")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly address: string;
  readonly inviteFile: Option.Option<string>;
  readonly json: boolean;
}) {
  if (!hasCloudPublicConfig) return yield* fail("T3 Connect is unavailable in this build.");
  yield* requireConnectAllowed;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const statusCommand = yield* resolveHostCliHint("connect request status", flags.baseDir);
  const print = (record: HostEnrollment.LocalHostRequest, text: string) =>
    Console.log(flags.json ? formatResultJson(record) : text);

  // An already linked machine keeps its link. Unlinking first is an explicit choice.
  const linked =
    Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID)) &&
    Option.isNone(yield* secrets.get(CLOUD_LINK_REVOKED));
  if (linked) {
    return yield* Console.log(flags.json ? ALREADY_LINKED_JSON : ALREADY_LINKED);
  }

  const address = yield* HostEnrollment.validateHostRequestAddress(flags.address);
  const invite = yield* readInvite(flags.inviteFile);
  if (invite !== null) yield* HostEnrollment.validateInviteCode(invite);

  const relayClient = yield* RelayClient.RelayClient;
  const installed = yield* acquireRelayClientForLink(
    relayClient,
    () => Effect.succeed(true),
    () => Effect.void,
  );
  if (Option.isNone(installed)) return yield* fail("Could not install the T3 relay client.");

  const record = yield* HostEnrollment.createHostRequest({
    relayUrl: yield* relayUrlConfig,
    address,
    inviteCode: invite,
    reported: yield* HostEnrollment.hostReported(packageJson.version),
  }).pipe(Effect.provide(layerSigningKey));

  const service = yield* (yield* BootService.BootService).status;
  const serviceNote = !service.supported
    ? `No background service on this machine. Keep \`${yield* resolveHostCliHint("serve", flags.baseDir)}\` running so it can link after approval.`
    : yield* CliService.reconcileService().pipe(
        Effect.map((result) =>
          result.changed ? CliService.formatServiceChange(result) : "Background service running.",
        ),
        Effect.catch((error) =>
          Effect.succeed(
            `Background service not ready: ${error.message} The request stays pending; start T3 Code to finish linking.`,
          ),
        ),
      );

  yield* print(
    record,
    [
      `Asked to add this machine to the T3 account for ${record.maskedAddress}.`,
      "",
      `  Verification words  ${record.words.join(" ")}`,
      `  Request             ${record.requestId}`,
      `  Expires             ${record.expiresAt}`,
      "",
      "On a device signed in to that account, open T3 Connect, check that the words match, and add the machine.",
      "It connects by itself after approval, even after a restart. This command can exit now.",
      serviceNote,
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
      return "Waiting for approval.";
    case "approved":
      return record.lastError
        ? `Approved. Linking failed and will retry: ${record.lastError}`
        : "Approved. Linking now.";
    case "linked":
      return "Linked. This machine is on T3 Connect.";
    case "rejected":
      return "Rejected. Run `t3 connect --for <email>` to ask again.";
    case "cancelled":
      return "Cancelled.";
    case "expired":
      return "Expired. Run `t3 connect --for <email>` to ask again.";
    case "superseded":
      return "Replaced by a newer request.";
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
        const record = yield* requireRecord;
        // Refresh from the relay when it answers; the stored state is the fallback.
        const view = yield* HostEnrollment.pollHostRequest(record).pipe(
          Effect.provide(layerSigningKey),
          Effect.option,
        );
        // Only the background service links, so a challenge in this answer is ignored.
        const current = Option.match(view, {
          onNone: () => record,
          onSome: (fresh) => ({ ...record, status: fresh.status, expiresAt: fresh.expiresAt }),
        });
        if (Option.isSome(view)) yield* HostEnrollment.writeLocalHostRequest(current);
        yield* Console.log(
          flags.json
            ? formatResultJson(current)
            : [
                `T3 Connect request ${current.requestId} for ${current.maskedAddress}`,
                `  Status              ${describeStatus(current)}`,
                `  Verification words  ${current.words.join(" ")}`,
                `  Expires             ${current.expiresAt}`,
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
        const view = yield* HostEnrollment.cancelHostRequest(record).pipe(
          Effect.provide(layerSigningKey),
        );
        const next = { ...record, status: view.status } satisfies HostEnrollment.LocalHostRequest;
        yield* HostEnrollment.writeLocalHostRequest(next);
        yield* Console.log(
          flags.json
            ? formatResultJson(next)
            : view.status === "cancelled"
              ? "Request cancelled. It cannot be approved now."
              : `The request was already ${view.status}.`,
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
