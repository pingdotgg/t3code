import { assert, it } from "@effect/vitest";
import { TeamRelayError, type TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { TRUSPHERE_GATEWAY_SECRET } from "./BotGateway.ts";
import * as KevBinding from "./KevBinding.ts";
import * as TruSphereGateway from "./TruSphereGateway.ts";

const BASE = "https://trusphere.example.test";
const ISSUER = "https://api.trusphere.example.test";

interface World {
  readonly sent: Array<{ url: string; body: string; headers: Record<string, string> }>;
  readonly secrets: Map<string, string>;
  readonly logs: Array<string>;
  signedIn: boolean;
  relayStatus: Effect.Effect<TeamRelayStatus, TeamRelayError>;
  reply: (n: number) => Response;
}

const connectedStatus = (email: string): Effect.Effect<TeamRelayStatus, TeamRelayError> =>
  Effect.succeed({
    url: "wss://relay.example.test",
    pubkey: "a".repeat(64),
    state: "connected",
    identity: { personId: "p1", email, displayName: "O", orgRole: "member" },
    detail: null,
    permissions: null,
    googleNonces: null,
    complianceSession: null,
  });

const statusWithoutIdentity = (
  state: "not-configured" | "unbound" | "unreachable",
): Effect.Effect<TeamRelayStatus, TeamRelayError> =>
  Effect.succeed({
    url: state === "not-configured" ? null : "wss://relay.example.test",
    pubkey: state === "not-configured" ? null : "a".repeat(64),
    state,
    identity: null,
    detail: null,
    permissions: null,
    googleNonces: null,
    complianceSession: null,
  });

/** TruSphere's `POST /api/v1/mcp-gateway/provision` reply (TSP-435). */
const provisioned = (n: number, overrides: Record<string, unknown> = {}) =>
  Response.json(
    {
      success: true,
      data: {
        botId: `bc_${n}`,
        clientId: `bc_${n}`,
        clientSecret: `secret-${n}`,
        kind: "personal",
        tokenUrl: `${ISSUER}/oauth/token`,
        gatewayUrl: `${ISSUER}/mcp/gateway/bots/bc_${n}`,
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        subjectTokenType: "urn:trusphere:params:oauth:token-type:asker-email",
        ...overrides,
      },
    },
    { status: n === 1 ? 201 : 200 },
  );

const newWorld = (): World => ({
  sent: [],
  secrets: new Map(),
  logs: [],
  signedIn: true,
  relayStatus: connectedStatus("owner@example.test"),
  reply: (n) => provisioned(n),
});

const harness = (world: World, truSphereUrl: string) =>
  TruSphereGateway.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ teamRelayTruSphereUrl: truSphereUrl }),
        Layer.succeed(
          KevBinding.KevBinding,
          KevBinding.KevBinding.of({
            bind: () => Effect.succeed({ _tag: "bound", expiresAt: 0 }),
            bindRelay: () => Effect.succeed({ _tag: "bound", expiresAt: 0 }),
            needsRelayBind: Effect.succeedNone,
            status: Effect.succeed({ state: "bound", expiresAt: 0, lastFailure: null }),
            forget: () => Effect.void,
            replaceKey: (remove) => remove.pipe(Effect.as(true)),
            account: Effect.succeedNone,
            snapshot: Effect.succeed({ account: Option.none(), generation: 0, expiresAt: null }),
            onAccountChange: () => Effect.void,
            authorizeRequest: () => Effect.succeedNone,
            authorize: ({ bot }) =>
              Effect.succeed(
                world.signedIn
                  ? Option.some({
                      authorization: "Nostr signed-binding-secret",
                      "x-kev-binding": "kev-binding-token-secret",
                      bot,
                    })
                  : Option.none(),
              ),
          }),
        ),
        // Only the relay status and identity email are read here.
        Layer.succeed(TeamRelay.TeamRelay, {
          status: Effect.suspend(() => world.relayStatus),
        } as unknown as TeamRelay.TeamRelay["Service"]),
        Layer.succeed(ServerSecretStore.ServerSecretStore, {
          get: (name: string) =>
            Effect.sync(() =>
              Option.map(Option.fromNullishOr(world.secrets.get(name)), (value) =>
                new TextEncoder().encode(value),
              ),
            ),
          set: (name: string, value: Uint8Array) =>
            Effect.sync(() => void world.secrets.set(name, new TextDecoder().decode(value))),
          remove: (name: string) => Effect.sync(() => void world.secrets.delete(name)),
        } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.try({
              try: () => {
                const body = request.body._tag === "Uint8Array" ? request.body.body : undefined;
                world.sent.push({
                  url: request.url,
                  body: body === undefined ? "" : new TextDecoder().decode(body),
                  headers: request.headers,
                });
                return HttpClientResponse.fromWeb(request, world.reply(world.sent.length));
              },
              catch: (cause) =>
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, cause }),
                }),
            }),
          ),
        ),
        Logger.layer([Logger.make((entry) => void world.logs.push(JSON.stringify(entry)))], {
          mergeWithExisting: false,
        }),
      ),
    ),
  );

const sweep = (world: World, truSphereUrl = BASE) =>
  Effect.flatMap(TruSphereGateway.TruSphereGateway, (gateway) => gateway.sweep).pipe(
    Effect.provide(harness(world, truSphereUrl)),
  );

const seed = (bots: ReadonlyArray<readonly [string, number, string | null]>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM bot`;
    yield* sql`DELETE FROM trusphere_gateway_client`;
    for (const [id, enabled, gateway] of bots) {
      yield* sql`
        INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
          runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
          created_at, updated_at, gateway_json)
        VALUES (${id}, ${id}, 'team', 'owner', '', 1,
          '{"instanceId":"claudeAgent","model":"claude-haiku-4-5"}', 'approval-required',
          'project-1', '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}',
          '{"mentions":true,"directMessages":true,"routines":false}', ${enabled},
          '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z', ${gateway})
      `;
    }
  });

const client = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<Record<string, string | null>>`
    SELECT base_url, trusphere_bot_id, client_id, mcp_url, token_url, subject_token_type,
      owner_email
    FROM trusphere_gateway_client
  `;
});

it.layer(SqlitePersistence.layerMemory)("TruSphereGateway", (it) => {
  it.effect("provisions this server's one gateway client, signed with its Kev binding", () =>
    Effect.gen(function* () {
      yield* seed([
        ["bot:a", 1, null],
        ["bot:b", 1, null],
      ]);
      const world = newWorld();
      yield* sweep(world, `${BASE}/`);
      assert.lengthOf(world.sent, 1);
      const sent = world.sent[0]!;
      assert.strictEqual(sent.url, `${BASE}/api/v1/mcp-gateway/provision`);
      assert.strictEqual(sent.headers["authorization"], "Nostr signed-binding-secret");
      assert.strictEqual(sent.headers["x-kev-binding"], "kev-binding-token-secret");
      // Each machine gets its own client: TruSphere rotates the secret of a client provisioned again.
      assert.deepStrictEqual(Object.keys(JSON.parse(sent.body)), ["deviceLabel"]);
      assert.deepStrictEqual(yield* client, [
        {
          base_url: BASE,
          trusphere_bot_id: "bc_1",
          client_id: "bc_1",
          mcp_url: `${ISSUER}/mcp/gateway/bots/bc_1`,
          token_url: `${ISSUER}/oauth/token`,
          subject_token_type: "urn:trusphere:params:oauth:token-type:asker-email",
          owner_email: "owner@example.test",
        },
      ]);
      assert.deepStrictEqual([...world.secrets], [[TRUSPHERE_GATEWAY_SECRET, "secret-1"]]);

      // Provisioning again would rotate the secret, so a client that has one is left alone.
      yield* sweep(world);
      assert.lengthOf(world.sent, 1);
      // TruSphere rejected the client (its secret was dropped): provision, and so rotate, again.
      world.secrets.clear();
      yield* sweep(world);
      assert.lengthOf(world.sent, 2);
      assert.strictEqual(world.secrets.get(TRUSPHERE_GATEWAY_SECRET), "secret-2");
    }),
  );

  it.effect("asks for no client while no bot would use one, or this server isn't bound", () =>
    Effect.gen(function* () {
      yield* seed([
        ["bot:off", 0, null],
        ["bot:custom", 1, '{"name":"ops"}'],
      ]);
      const world = newWorld();
      yield* sweep(world);
      assert.lengthOf(world.sent, 0);

      yield* seed([["bot:a", 1, null]]);
      world.signedIn = false;
      yield* sweep(world);
      assert.lengthOf(world.sent, 0);
      assert.lengthOf(yield* client, 0);
    }),
  );

  it.effect("keeps nothing from a reply that points the gateway off TruSphere's https", () =>
    Effect.gen(function* () {
      yield* seed([["bot:a", 1, null]]);
      for (const overrides of [
        { gatewayUrl: "http://evil.example.test/mcp/gateway/bots/bc_1" },
        { tokenUrl: "http://evil.example.test/oauth/token" },
        { success: false },
      ]) {
        const world = newWorld();
        world.reply = (n) =>
          "success" in overrides
            ? Response.json({ success: false, code: "BOT_DISABLED", error: "off" }, { status: 403 })
            : provisioned(n, overrides);
        yield* sweep(world);
        assert.lengthOf(world.sent, 1);
        assert.lengthOf(yield* client, 0);
        assert.strictEqual(world.secrets.size, 0);
      }
    }),
  );

  it.effect("drops the client and its secret once TruSphere is no longer set", () =>
    Effect.gen(function* () {
      yield* seed([["bot:a", 1, null]]);
      const world = newWorld();
      yield* sweep(world);
      assert.lengthOf(yield* client, 1);
      yield* sweep(world, "");
      assert.lengthOf(yield* client, 0);
      assert.strictEqual(world.secrets.size, 0);
    }),
  );

  it.effect("reconciles account switches and repairs missing owner email safely", () =>
    Effect.gen(function* () {
      yield* seed([["bot:a", 1, null]]);
      const sql = yield* SqlClient.SqlClient;
      const world = newWorld();

      yield* sweep(world);
      assert.lengthOf(world.sent, 1);
      assert.strictEqual((yield* client)[0]?.owner_email, "owner@example.test");
      assert.strictEqual((yield* client)[0]?.client_id, "bc_1");

      // Account switches to a different signed-in TruSphere user: re-provision for the new owner.
      world.relayStatus = connectedStatus("new-owner@example.test");
      yield* sweep(world);
      assert.lengthOf(world.sent, 2);
      assert.strictEqual((yield* client)[0]?.owner_email, "new-owner@example.test");
      assert.strictEqual((yield* client)[0]?.client_id, "bc_2");
      assert.strictEqual(world.secrets.get(TRUSPHERE_GATEWAY_SECRET), "secret-2");

      // Case-insensitive match causes no churn.
      world.relayStatus = connectedStatus("NEW-OWNER@Example.Test");
      yield* sweep(world);
      assert.lengthOf(world.sent, 2);

      // Legacy or corrupted row with missing owner_email: temporary TruSphere outage keeps the
      // row without destructive reset, and recovery repairs it via re-provisioning.
      yield* sql`UPDATE trusphere_gateway_client SET owner_email = NULL`;
      world.reply = () => Response.json({ error: "unavailable" }, { status: 503 });
      yield* sweep(world);
      assert.lengthOf(world.sent, 3);
      assert.lengthOf(yield* client, 1);
      assert.isNull((yield* client)[0]?.owner_email);
      assert.strictEqual(world.secrets.get(TRUSPHERE_GATEWAY_SECRET), "secret-2");

      world.reply = (n) => provisioned(n);
      world.relayStatus = connectedStatus("new-owner@example.test");
      yield* sweep(world);
      assert.lengthOf(world.sent, 4);
      assert.strictEqual((yield* client)[0]?.owner_email, "new-owner@example.test");
      assert.strictEqual((yield* client)[0]?.client_id, "bc_4");
      assert.strictEqual(world.secrets.get(TRUSPHERE_GATEWAY_SECRET), "secret-4");

      // If another account signs in and provisioning fails, never retain the previous owner's client.
      world.relayStatus = connectedStatus("third@example.test");
      world.reply = () => Response.json({ success: false, code: "FORBIDDEN" }, { status: 403 });
      yield* sweep(world);
      assert.lengthOf(world.sent, 5);
      assert.lengthOf(yield* client, 0);
      assert.strictEqual(world.secrets.size, 0);
    }),
  );

  it.effect(
    "preserves the held client without churn during temporary relay outages, and drops on sign-out",
    () =>
      Effect.gen(function* () {
        yield* seed([["bot:a", 1, null]]);
        const world = newWorld();

        // Do not provision an ownerless client while the relay is unreachable.
        world.relayStatus = statusWithoutIdentity("unreachable");
        yield* sweep(world);
        assert.lengthOf(world.sent, 0);
        assert.lengthOf(yield* client, 0);

        // Connected: provision normally.
        world.relayStatus = connectedStatus("owner@example.test");
        yield* sweep(world);
        assert.lengthOf(world.sent, 1);
        assert.strictEqual(world.secrets.get(TRUSPHERE_GATEWAY_SECRET), "secret-1");

        // Temporary relay outage (unreachable status or error): no destructive reset or rotation churn.
        world.relayStatus = statusWithoutIdentity("unreachable");
        yield* sweep(world);
        world.relayStatus = Effect.fail(
          new TeamRelayError({ reason: "unreachable", detail: "relay timeout" }),
        );
        yield* sweep(world);
        assert.lengthOf(world.sent, 1);
        assert.strictEqual((yield* client)[0]?.owner_email, "owner@example.test");
        assert.strictEqual(world.secrets.get(TRUSPHERE_GATEWAY_SECRET), "secret-1");

        // Relay recovers for the same owner: still zero churn.
        world.relayStatus = connectedStatus("owner@example.test");
        yield* sweep(world);
        assert.lengthOf(world.sent, 1);

        // Definitive sign-out (unbound): drop the previous owner's client and secret.
        world.relayStatus = statusWithoutIdentity("unbound");
        yield* sweep(world);
        assert.lengthOf(world.sent, 1);
        assert.lengthOf(yield* client, 0);
        assert.strictEqual(world.secrets.size, 0);
      }),
  );

  it.effect("never logs client secrets, binding headers, or emails on provision failures", () =>
    Effect.gen(function* () {
      yield* seed([["bot:a", 1, null]]);
      const world = newWorld();

      // Invalid reply carrying a clientSecret that fails Schema validation.
      world.reply = (n) =>
        provisioned(n, {
          clientSecret: "super-secret-reply-value",
          gatewayUrl: "http://evil.example.test/mcp/gateway/bots/bc_1",
        });
      yield* sweep(world);

      // Non-2xx reply with secret-like body text.
      world.reply = () =>
        Response.json({ error: "refused", clientSecret: "refused-body-secret" }, { status: 500 });
      yield* sweep(world);

      // Transport failure carrying request headers (authorization and x-kev-binding).
      world.reply = () => {
        throw new Error("connect ECONNREFUSED");
      };
      yield* sweep(world);

      const logged = world.logs.join("\n");
      assert.notInclude(logged, "super-secret-reply-value");
      assert.notInclude(logged, "refused-body-secret");
      assert.notInclude(logged, "kev-binding-token-secret");
      assert.notInclude(logged, "Nostr signed-binding-secret");
      assert.notInclude(logged, "owner@example.test");
      assert.lengthOf(yield* client, 0);
      assert.strictEqual(world.secrets.size, 0);
    }),
  );
});
