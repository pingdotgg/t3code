// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off globalJsonInEffect:off - A host-side check that prints a table.
//
// Asks a server (a linked machine's, such as the Mac mini) to check each of its installed agents for a newer
// version, as a provider card's "Check for updates" does (`server.checkProviderUpdate`), and prints what it
// found. It installs nothing and changes no setting; each check is a version lookup on that machine (npm, brew,
// mise or the vendor's channel), and the agent's card then offers Update if one is newer.
//
// It signs in with a pairing link, which is single-use and names a new client on that server
// ("provider update check"); revoke it afterwards in that server's Settings. The link is read from the
// environment or a file and never printed:
//
//   INVAPP_PAIRING_URL='https://mini.example:7480/#token=…' node apps/server/scripts/fork-provider-update-check.ts
//   node apps/server/scripts/fork-provider-update-check.ts --pairing-file ~/pairing.txt [--list-only]
//
// Mint a link on that machine with its server's `pair` command (from a checkout: `node apps/server/src/bin.ts pair`).
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Socket } from "effect/socket";
import { RpcClient, RpcSerialization } from "effect/rpc";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  WsRpcGroup,
  type ServerProvider,
} from "@t3tools/contracts";
import { scrubFeedbackText } from "../src/feedback/scrubFeedback.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "pairing-file": { type: "string" },
    "list-only": { type: "boolean", default: false },
  },
});
const pairing = (
  values["pairing-file"]
    ? NodeFS.readFileSync(values["pairing-file"], "utf8")
    : (process.env.INVAPP_PAIRING_URL ?? "")
).trim();
if (!pairing) {
  console.error("Give a pairing link in INVAPP_PAIRING_URL or a file named by --pairing-file.");
  process.exit(2);
}
const link = new URL(pairing);
const token =
  new URLSearchParams(link.hash.slice(1)).get("token") ?? link.searchParams.get("token");
if (!token) {
  console.error("The pairing link holds no token (expected …#token=…).");
  process.exit(2);
}
const origin = link.origin;

const exchanged = await fetch(`${origin}/oauth/token`, {
  method: "POST",
  body: new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: token,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    scope: `${AuthOrchestrationReadScope} ${AuthProvidersManageScope}`,
    client_label: "provider update check",
  }),
});
if (!exchanged.ok) {
  // Only the OAuth error, scrubbed and capped: an error body can echo the token it refused.
  const body: unknown = await exchanged.json().catch(() => null);
  const said =
    typeof body === "object" && body !== null
      ? [Reflect.get(body, "error"), Reflect.get(body, "error_description")].filter(
          (part): part is string => typeof part === "string",
        )
      : [];
  const reason = said.length > 0 ? scrubFeedbackText(said.join(": "), [token], 200).text : "";
  console.error(`${origin} refused the pairing link: ${exchanged.status} ${reason}`.trimEnd());
  process.exit(1);
}
const { access_token } = Schema.decodeUnknownSync(Schema.Struct({ access_token: Schema.String }))(
  await exchanged.json(),
);
const ticketResponse = await fetch(`${origin}/api/auth/websocket-ticket`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${access_token}`,
    [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
  },
});
if (!ticketResponse.ok) {
  console.error(`${origin} gave no WebSocket ticket: ${ticketResponse.status}`);
  process.exit(1);
}
const { ticket } = Schema.decodeUnknownSync(Schema.Struct({ ticket: Schema.String }))(
  await ticketResponse.json(),
);
const layerProtocol = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(
    Socket.layerWebSocket(
      `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
    ).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
  ),
  Layer.provide(RpcSerialization.layerJson),
);

const row = (provider: ServerProvider, note = "") => {
  const advisory = provider.versionAdvisory;
  return {
    instance: provider.instanceId,
    driver: provider.driver,
    current: advisory?.currentVersion ?? provider.version ?? "-",
    latest: advisory?.latestVersion ?? "-",
    status: advisory?.status ?? "-",
    canUpdate: advisory?.canUpdate ?? false,
    command: advisory?.updateCommand ?? "-",
    note,
  };
};

const rows = await Effect.gen(function* () {
  const client = yield* RpcClient.make(WsRpcGroup);
  const { providers } = yield* client["server.refreshProviders"]({});
  const installed = providers.filter((provider) => provider.enabled && provider.installed);
  if (values["list-only"]) return installed.map((provider) => row(provider, "not checked"));
  return yield* Effect.forEach(installed, (provider) =>
    client["server.checkProviderUpdate"]({
      provider: provider.driver,
      instanceId: provider.instanceId,
    }).pipe(
      Effect.map(({ providers: checked }) => {
        const found = checked.find((each) => each.instanceId === provider.instanceId);
        return found ? row(found) : row(provider, "not in the reply");
      }),
      // An older server doesn't know the method: it is answered as an error, never ignored.
      Effect.catchCause((cause) =>
        Effect.succeed(row(provider, `check failed: ${String(cause).split("\n")[0]}`)),
      ),
    ),
  );
}).pipe(Effect.scoped, Effect.provide(layerProtocol), Effect.runPromise);

console.log(`${origin}: ${rows.length} installed agent(s)`);
console.table(rows);
process.exit(0);
