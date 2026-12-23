import { AuthRevokePairingLinkInput, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { authScopesFlag } from "./authScopes.ts";
import { authLocationFlags } from "./serverFlags.ts";
import { DurationFromString } from "./durationFlag.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./auth.ts"));

const ttlFlag = Flag.String("ttl").pipe(
  Flag.withSchema(DurationFromString),
  Flag.withDescription("TTL, for example `5m`, `1h`, `30d`, or `15 minutes`."),
  Flag.optional,
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const labelFlag = Flag.String("label").pipe(
  Flag.withDescription("Optional human-readable label."),
  Flag.optional,
);

const subjectFlag = Flag.String("subject").pipe(
  Flag.withDescription("Optional session subject."),
  Flag.optional,
);

const baseUrlFlag = Flag.String("base-url").pipe(
  Flag.withSchema(
    Schema.URLFromString.pipe(
      Schema.check(
        Schema.makeFilter((url) => url.protocol === "http:" || url.protocol === "https:", {
          expected: "an http:// or https:// URL",
        }),
      ),
    ),
  ),
  Flag.withDescription("Optional public base URL used to print a ready `/pair#token=...` link."),
  Flag.optional,
);

const tokenOnlyFlag = Flag.Boolean("token-only").pipe(
  Flag.withDescription("Print only the issued bearer token."),
  Flag.withDefault(false),
);

const pairingCreateFlags = {
  ...authLocationFlags,
  scopes: authScopesFlag(AuthStandardClientScopes),
  ttl: ttlFlag,
  label: labelFlag,
  baseUrl: baseUrlFlag,
  json: jsonFlag,
};
export type CreatePairingFlags = Command.Command.Config.Infer<typeof pairingCreateFlags>;

const pairingCreateCommand = Command.make("create", pairingCreateFlags).pipe(
  Command.withDescription("Issue a new client pairing token."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.createPairing(flags))),
);

const pairingListFlags = {
  ...authLocationFlags,
  json: jsonFlag,
};
export type ListPairingsFlags = Command.Command.Config.Infer<typeof pairingListFlags>;

const pairingListCommand = Command.make("list", pairingListFlags).pipe(
  Command.withDescription("List active client pairing tokens without revealing their secrets."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.listPairings(flags))),
);

const pairingRevokeFlags = {
  ...authLocationFlags,
  id: Argument.String("id").pipe(
    Argument.withDescription("Pairing credential id to revoke."),
    // Same schema the server applies, so both paths revoke the same id.
    Argument.withSchema(AuthRevokePairingLinkInput.fields.id),
  ),
};
export type RevokePairingFlags = Command.Command.Config.Infer<typeof pairingRevokeFlags>;

const pairingRevokeCommand = Command.make("revoke", pairingRevokeFlags).pipe(
  Command.withDescription("Revoke an active client pairing token."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.revokePairing(flags))),
);

const pairingCommand = Command.make("pairing").pipe(
  Command.withDescription("Manage one-time client pairing tokens."),
  Command.withSubcommands([pairingCreateCommand, pairingListCommand, pairingRevokeCommand]),
);

const connectDeviceListFlags = {
  ...authLocationFlags,
  json: jsonFlag,
};
export type ListConnectDevicesFlags = Command.Command.Config.Infer<typeof connectDeviceListFlags>;

const connectDeviceListCommand = Command.make("list", connectDeviceListFlags).pipe(
  Command.withDescription(
    "List T3 Connect devices waiting for approval and those already trusted.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.listConnectDevices(flags)),
  ),
);

const verificationCodeArgument = Argument.String("code").pipe(
  Argument.withDescription("The code the device shows, such as `K7QM-2XFD`."),
);

const connectDeviceApproveFlags = {
  ...authLocationFlags,
  code: verificationCodeArgument,
};
export type ApproveConnectDeviceFlags = Command.Command.Config.Infer<
  typeof connectDeviceApproveFlags
>;

const connectDeviceApproveCommand = Command.make("approve", connectDeviceApproveFlags).pipe(
  Command.withDescription("Approve the waiting T3 Connect device that shows this code."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.approveConnectDevice(flags)),
  ),
);

const connectDeviceRevokeFlags = {
  ...authLocationFlags,
  code: verificationCodeArgument,
};
export type RevokeConnectDeviceFlags = Command.Command.Config.Infer<
  typeof connectDeviceRevokeFlags
>;

const connectDeviceRevokeCommand = Command.make("revoke", connectDeviceRevokeFlags).pipe(
  Command.withDescription("Stop trusting a T3 Connect device and end its sessions."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.revokeConnectDevice(flags)),
  ),
);

const connectDeviceCommand = Command.make("connect-device").pipe(
  Command.withDescription("Approve and revoke devices that reach this host through T3 Connect."),
  Command.withSubcommands([
    connectDeviceListCommand,
    connectDeviceApproveCommand,
    connectDeviceRevokeCommand,
  ]),
);

const sessionIssueFlags = {
  ...authLocationFlags,
  scopes: authScopesFlag(AuthStandardClientScopes),
  ttl: ttlFlag,
  label: labelFlag,
  subject: subjectFlag,
  tokenOnly: tokenOnlyFlag,
  json: jsonFlag,
};
export type IssueSessionFlags = Command.Command.Config.Infer<typeof sessionIssueFlags>;

const sessionIssueCommand = Command.make("issue", sessionIssueFlags).pipe(
  Command.withDescription("Issue a scoped bearer access token for headless or remote clients."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.issueSession(flags))),
);

const sessionListFlags = {
  ...authLocationFlags,
  json: jsonFlag,
};
export type ListSessionsFlags = Command.Command.Config.Infer<typeof sessionListFlags>;

const sessionListCommand = Command.make("list", sessionListFlags).pipe(
  Command.withDescription("List active sessions without revealing bearer tokens."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.listSessions(flags))),
);

const sessionRevokeFlags = {
  ...authLocationFlags,
  sessionId: Argument.String("session-id").pipe(
    Argument.withDescription("Session id to revoke."),
    Argument.withSchema(AuthSessionId),
  ),
};
export type RevokeSessionFlags = Command.Command.Config.Infer<typeof sessionRevokeFlags>;

const sessionRevokeCommand = Command.make("revoke", sessionRevokeFlags).pipe(
  Command.withDescription(
    "Revoke an active session. A T3 Connect device's session takes the device's trust and other sessions with it; if approval for new devices is off, the device can connect again on its own.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.revokeSession(flags))),
);

const sessionCommand = Command.make("session").pipe(
  Command.withDescription("Manage bearer sessions."),
  Command.withSubcommands([sessionIssueCommand, sessionListCommand, sessionRevokeCommand]),
);

export const authCommand = Command.make("auth").pipe(
  Command.withDescription("Manage the local auth control plane for headless deployments."),
  Command.withSubcommands([pairingCommand, sessionCommand, connectDeviceCommand]),
);
