/**
 * TruSphere's MCP gateway with no setup (TSP-435): while bound through Kev, this server gets one
 * personal gateway client from `POST /api/v1/mcp-gateway/provision`, used by every bot without a
 * custom gateway. A personal client acts for its owner only; other askers' turns run without it.
 */
import * as NodeOS from "node:os";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { TRUSPHERE_GATEWAY_SECRET } from "./BotGateway.ts";
import * as KevBinding from "./KevBinding.ts";

const SWEEP_EVERY = "15 minutes";
const PROVISION_PATH = "/api/v1/mcp-gateway/provision";
const PROVISION_TIMEOUT = "15 seconds";
const RELAY_STATUS_TIMEOUT = "5 seconds";

const normalizeEmail = (email: string | null | undefined): string | undefined => {
  const trimmed = email?.trim().toLowerCase();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/** TruSphere's base URL rule: https, or http on this machine for development. */
const TruSphereUrl = Schema.String.check(
  Schema.isMaxLength(500),
  Schema.makeFilter((value) => KevBinding.truSphereBase(value) !== null),
);

const ProvisionReply = Schema.Struct({
  success: Schema.Literal(true),
  data: Schema.Struct({
    botId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
    clientId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)),
    clientSecret: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
    tokenUrl: TruSphereUrl,
    gatewayUrl: TruSphereUrl,
    subjectTokenType: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  }),
});
const decodeProvisionReply = Schema.decodeUnknownEffect(ProvisionReply);

const ProvisionBody = Schema.Struct({ deviceLabel: Schema.String });
const encodeProvisionBody = Schema.encodeEffect(Schema.fromJsonString(ProvisionBody));

export class TruSphereGateway extends Context.Service<
  TruSphereGateway,
  {
    /** Provisions this server's client if a bot would use it and none is held; never fails. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/bots/TruSphereGateway") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const binding = yield* KevBinding.KevBinding;
  const relay = yield* TeamRelay.TeamRelay;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;

  const currentBase = settings.getSettings.pipe(
    Effect.map((current) => KevBinding.truSphereBase(current.teamRelayTruSphereUrl)),
    Effect.orElseSucceed(() => null),
  );

  const drop = Effect.gen(function* () {
    yield* sql`DELETE FROM trusphere_gateway_client`;
    yield* secrets.remove(TRUSPHERE_GATEWAY_SECRET);
  });

  type RelayIdentityCheck =
    | { readonly state: "connected"; readonly email: string }
    | { readonly state: "signed-out" }
    | { readonly state: "unavailable" };

  const readRelayIdentity: Effect.Effect<RelayIdentityCheck> = relay.status.pipe(
    Effect.timeout(RELAY_STATUS_TIMEOUT),
    Effect.map((status): RelayIdentityCheck => {
      if (status.state === "connected") {
        const email = status.identity?.email?.trim() ?? "";
        return email === "" ? { state: "unavailable" } : { state: "connected", email };
      }
      if (status.state === "unbound" || status.state === "not-configured") {
        return { state: "signed-out" };
      }
      return { state: "unavailable" };
    }),
    Effect.orElseSucceed((): RelayIdentityCheck => ({ state: "unavailable" })),
  );

  const provision = Effect.fnUntraced(function* (base: string, ownerEmail: string) {
    const endpoint = `${base}${PROVISION_PATH}`;
    const body = new TextEncoder().encode(
      yield* encodeProvisionBody({ deviceLabel: NodeOS.hostname().trim().slice(0, 64) }),
    );
    const headers = yield* binding.authorize({ endpoint, body, bot: "trucode-gateway" });
    if (Option.isNone(headers)) return false;
    const response = yield* http
      .execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeaders(headers.value),
          HttpClientRequest.bodyUint8Array(body, "application/json"),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(PROVISION_TIMEOUT),
        Effect.option,
      );
    if (Option.isNone(response)) {
      yield* Effect.logWarning("the TruSphere gateway provision request failed");
      return false;
    }
    if (response.value.status < 200 || response.value.status >= 300) {
      yield* Effect.logWarning("the TruSphere gateway provision request was refused", {
        status: response.value.status,
      });
      return false;
    }
    const decoded = yield* response.value.json.pipe(
      Effect.flatMap(decodeProvisionReply),
      Effect.option,
    );
    if (Option.isNone(decoded)) {
      yield* Effect.logWarning("the TruSphere gateway provision reply was not usable", {
        status: response.value.status,
      });
      return false;
    }
    const reply = decoded.value.data;
    // The secret is sealed before the client is recorded, so no bot attaches one it can't use.
    yield* secrets.set(TRUSPHERE_GATEWAY_SECRET, new TextEncoder().encode(reply.clientSecret));
    yield* sql`
      INSERT OR REPLACE INTO trusphere_gateway_client (id, base_url, trusphere_bot_id, client_id,
        mcp_url, token_url, subject_token_type, owner_email, provisioned_at)
      VALUES (1, ${base}, ${reply.botId}, ${reply.clientId}, ${reply.gatewayUrl}, ${reply.tokenUrl},
        ${reply.subjectTokenType}, ${ownerEmail}, ${DateTime.formatIso(yield* DateTime.now)})
    `;
    return true;
  });

  const sweep: TruSphereGateway["Service"]["sweep"] = Effect.gen(function* () {
    const base = yield* currentBase;
    if (base === null) return yield* drop;
    const heldRows = yield* sql<{
      readonly base_url: string;
      readonly owner_email: string | null;
    }>`
      SELECT base_url, owner_email FROM trusphere_gateway_client WHERE id = 1
    `.pipe(NodeSqliteClient.readOnly);
    const held = heldRows[0];
    if (held !== undefined && held.base_url !== base) {
      yield* drop;
    }
    const identity = yield* readRelayIdentity;
    if (identity.state === "unavailable") return;
    const hasSecret = Option.isSome(yield* secrets.get(TRUSPHERE_GATEWAY_SECRET));
    const hasHeldForBase = held !== undefined && held.base_url === base && hasSecret;
    if (identity.state === "signed-out") {
      if (held !== undefined || hasSecret) yield* drop;
      return;
    }
    const heldEmail = hasHeldForBase ? normalizeEmail(held.owner_email) : undefined;
    const liveEmail = normalizeEmail(identity.email);
    if (hasHeldForBase && heldEmail !== undefined && heldEmail === liveEmail) {
      return;
    }
    const accountSwitched = hasHeldForBase && heldEmail !== undefined && heldEmail !== liveEmail;
    const wanted = yield* sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM bot WHERE enabled = 1 AND gateway_json IS NULL
    `.pipe(NodeSqliteClient.readOnly);
    if ((wanted[0]?.n ?? 0) === 0) {
      if (accountSwitched) yield* drop;
      return;
    }
    const updated = yield* provision(base, identity.email);
    if (!updated && accountSwitched) {
      // Never retain the previous signed-in account's client or secret after an account switch.
      yield* drop;
    }
  }).pipe(
    // Never log raw causes here: HTTP and schema errors can embed binding tokens or client secrets.
    Effect.catchCause(() => Effect.logWarning("the TruSphere gateway sweep failed")),
    Effect.withSpan("TruSphereGateway.sweep"),
  );

  return TruSphereGateway.of({ sweep });
});

export const layer = Layer.effect(TruSphereGateway, make);

/** Provisions at start and every 15 minutes, so a later sign-in or new bot needs no setup. */
export const layerSweeping = Layer.effectDiscard(
  Effect.gen(function* () {
    const gateway = yield* TruSphereGateway;
    yield* gateway.sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_EVERY)), Effect.forkScoped);
  }),
).pipe(Layer.provideMerge(layer));
