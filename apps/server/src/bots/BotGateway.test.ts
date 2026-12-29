import { assert, it } from "@effect/vitest";
import { type BotGateway as BotGatewayConfig } from "@t3tools/contracts/bots";
import { type EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamRelayError, type TeamRelayIdentity } from "@t3tools/contracts/teamRelay";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { randomBytes } from "@noble/hashes/utils";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { KIND, signEvent } from "../teamRelay/nostr.ts";
import { encodeWakeProof } from "../teamRelay/wakeProof.ts";
import * as BotGateway from "./BotGateway.ts";
import * as BotThreads from "./BotThreads.ts";

const SECRET = "s3cret-client-value";
const botId = "bot:gw-1";
const threadId = ThreadId.make("thread:bot:gw-1");
const otherThreadId = ThreadId.make("thread:plain");
const ownerMessage = MessageId.make("message-typed-in-thread");
const patMessage = MessageId.make("bot-wake:pat");
const samMessage = MessageId.make("bot-wake:sam");
const nobodyMessage = MessageId.make("bot-wake:no-email");

/** A Team Relay asker's signed message, as the relay delivered it. */
const signedWake = (content: string, kind: number = KIND.chat) =>
  signEvent(randomBytes(32), {
    kind,
    created_at: 1_765_238_400,
    tags: [["h", "group-1"]],
    content,
  });
const proofOf = (content: string) => encodeWakeProof(signedWake(content));

const gatewayConfig = (overrides: Partial<BotGatewayConfig> = {}): BotGatewayConfig => ({
  name: "ops",
  mcpUrl: "https://gateway.example.test/mcp",
  tokenUrl: "https://gateway.example.test/oauth/token",
  clientId: "bot client/1",
  subjectTokenType: "urn:example:asker-email",
  extraParams: [{ name: "resource", value: "https://gateway.example.test/mcp" }],
  ownerEmail: "owner@example.test",
  clientSecretSet: true,
  ...overrides,
});

interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
  readonly form: URLSearchParams;
}

interface TokenEndpoint {
  readonly sent: Array<SentRequest>;
  respond: (request: SentRequest) => Response;
}

const tokenEndpoint = (): TokenEndpoint => {
  let issued = 0;
  return {
    sent: [],
    respond: () => {
      issued += 1;
      return Response.json({
        access_token: `token-${issued}`,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 900,
        scope: "mcp:read mcp:write",
      });
    },
  };
};

const httpLayer = (endpoint: TokenEndpoint) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.tryPromise({
        try: async () => {
          const body = request.body;
          const text =
            body._tag === "Uint8Array"
              ? new TextDecoder().decode(body.body)
              : body._tag === "Raw"
                ? String(body.body)
                : "";
          const sent: SentRequest = {
            url: request.url,
            method: request.method,
            authorization: request.headers["authorization"],
            form: new URLSearchParams(text),
          };
          endpoint.sent.push(sent);
          return HttpClientResponse.fromWeb(request, endpoint.respond(sent));
        },
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      }),
    ),
  );

const secretStoreLayer = (secrets: Map<string, Uint8Array>) =>
  Layer.mock(ServerSecretStore.ServerSecretStore)({
    get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
    set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
    remove: (name) => Effect.sync(() => void secrets.delete(name)),
  });

const mcpSessionConfig = (thread: ThreadId) => ({
  environmentId: "environment-1" as EnvironmentId,
  threadId: thread,
  providerSessionId: `session-${thread}`,
  providerInstanceId: "claudeAgent" as ProviderInstanceId,
  endpoint: "http://127.0.0.1/mcp",
  authorizationHeader: "Bearer t3-own",
  browserToolsAvailable: false,
  tools: {
    servers: [
      {
        name: "ops",
        transport: { type: "http" as const, url: "https://own.example.test", headers: [] },
      },
    ],
    disabledSkills: [],
    fingerprint: "stale",
  },
});

const seed = (gateway: BotGatewayConfig | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM bot`;
    yield* sql`DELETE FROM bot_conversation`;
    yield* sql`DELETE FROM bot_turn`;
    yield* sql`DELETE FROM bot_audit`;
    yield* sql`DELETE FROM team_relay_bot_share`;
    yield* sql`DELETE FROM orchestration_v2_projection_threads`;
    const { clientSecretSet: _set, ...stored } = gateway ?? gatewayConfig();
    yield* sql`
      INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
        runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
        created_at, updated_at, gateway_json)
      VALUES (${botId}, 'Helper', 'team', 'owner', '', 1,
        '{"instanceId":"claudeAgent","model":"claude-haiku-4-5"}', 'approval-required',
        'project-1', '{"type":"root"}',
        '{"mcpServers":[],"allow":["mcp__ops__*"],"deny":[]}',
        '{"mentions":true,"directMessages":true,"routines":false}', 1,
        '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z',
        ${gateway === null ? null : JSON.stringify(stored)})
    `;
    yield* sql`
      INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json,
        created_at)
      VALUES (${botId}, 'team-relay', 'conversation-1', ${threadId},
        '{"channel":"team-relay","id":"pat","email":"pat@example.test","displayName":"Pat"}',
        '2026-12-09T00:00:00.000Z')
    `;
    const turns = [
      [
        patMessage,
        { channel: "team-relay", id: "pat", email: "pat@example.test", displayName: "Pat" },
      ],
      [
        samMessage,
        { channel: "team-relay", id: "sam", email: "sam@example.test", displayName: "Sam" },
      ],
      [nobodyMessage, { channel: "team-relay", id: "anon", displayName: "Anon" }],
    ] as const;
    for (const [messageId, asker] of turns) {
      yield* sql`
        INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
        VALUES (${messageId}, ${botId}, ${threadId}, ${JSON.stringify(asker)},
          ${proofOf(asker.id)}, '2026-12-09T00:00:00.000Z')
      `;
    }
  });

const TSG_ENDPOINT = "https://api.trusphere.example.test/mcp/gateway/bots/bc_1";

/** This server's one TruSphere gateway client, as TruSphereGateway records it. */
const insertTruSphereClient = (ownerEmail: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM trusphere_gateway_client`;
    yield* sql`
      INSERT INTO trusphere_gateway_client (id, base_url, trusphere_bot_id, client_id, mcp_url,
        token_url, subject_token_type, owner_email, provisioned_at)
      VALUES (1, 'https://trusphere.example.test', 'bc_1', 'bc_1', ${TSG_ENDPOINT},
        'https://api.trusphere.example.test/oauth/token',
        'urn:trusphere:params:oauth:token-type:asker-email', ${ownerEmail},
        '2026-12-09T00:00:00.000Z')
    `;
  });

const signedWakeId = (proof: string): string =>
  JSON.parse(Buffer.from(proof, "base64url").toString("utf8")).id;

const auditRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly kind: string;
    readonly subject: string;
    readonly outcome: string;
    readonly asker: string | null;
  }>`SELECT kind, subject, outcome, asker FROM bot_audit WHERE bot_id = ${botId} ORDER BY audit_id`;
});

const makeIdentity = (overrides: Partial<TeamRelayIdentity> = {}): TeamRelayIdentity => ({
  personId: "person-owner",
  email: "owner@example.test",
  displayName: "Owner",
  orgRole: "member",
  ...overrides,
});

const makeHarness = (
  options: {
    readonly secret?: boolean;
    readonly whoami?: () => Effect.Effect<unknown, TeamRelayError>;
  } = {},
) => {
  const endpoint = tokenEndpoint();
  const secrets = new Map<string, Uint8Array>();
  const logs: Array<string> = [];
  const relayLayer =
    options.whoami === undefined
      ? Layer.empty
      : Layer.succeed(TeamRelay.TeamRelay, {
          call: (method: string) =>
            method === "teamrelay.whoami"
              ? options.whoami!()
              : Effect.die(`unexpected TeamRelay.call(${method})`),
        } as unknown as TeamRelay.TeamRelay["Service"]);
  const layer = BotGateway.layer.pipe(
    Layer.provideMerge(BotThreads.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provide(
      Layer.mergeAll(
        httpLayer(endpoint),
        secretStoreLayer(secrets),
        relayLayer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Logger.layer([Logger.make((entry) => void logs.push(JSON.stringify(entry)))], {
          mergeWithExisting: false,
        }),
      ),
    ),
  );
  const run = <A, E>(
    body: Effect.Effect<
      A,
      E,
      | BotGateway.BotGateway
      | McpProviderSessions.McpProviderSessions
      | SqlClient.SqlClient
      | BotThreads.BotThreads
    >,
  ) =>
    Effect.gen(function* () {
      const gateway = yield* BotGateway.BotGateway;
      if (options.secret !== false) yield* gateway.saveClientSecret(botId as never, SECRET);
      return yield* body;
    }).pipe(Effect.provide(layer));
  return { endpoint, secrets, logs, run };
};

const bearerOf = (server: { readonly transport: unknown } | undefined) => {
  const transport = server?.transport as
    | { readonly type: string; readonly headers: ReadonlyArray<{ name: string; value: string }> }
    | undefined;
  return transport?.headers.find((header) => header.name === "Authorization")?.value;
};

it.layer(SqlitePersistence.layerMemory)("BotGateway", (it) => {
  it.effect("exchanges the bot's credentials for a token that acts for the asker", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const { endpoint, run } = makeHarness();
      const server = yield* run(
        Effect.gen(function* () {
          return yield* (yield* BotGateway.BotGateway).prepareTurn({
            threadId,
            messageId: patMessage,
          });
        }),
      );
      assert.lengthOf(endpoint.sent, 1);
      const sent = endpoint.sent[0]!;
      assert.strictEqual(sent.method, "POST");
      assert.strictEqual(sent.url, "https://gateway.example.test/oauth/token");
      assert.strictEqual(
        sent.authorization,
        `Basic ${Buffer.from(`${encodeURIComponent("bot client/1")}:${encodeURIComponent(SECRET)}`).toString("base64")}`,
      );
      const { wake_proof: proof, ...form } = Object.fromEntries(sent.form);
      assert.deepStrictEqual(form, {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: "pat@example.test",
        subject_token_type: "urn:example:asker-email",
        channel: "team_relay",
        turn_id: signedWakeId(proof!),
        resource: "https://gateway.example.test/mcp",
      });
      // The asker's own signed message goes with the exchange, as the relay delivered it.
      const event = JSON.parse(Buffer.from(proof!, "base64url").toString("utf8"));
      assert.strictEqual(event.content, "pat");
      assert.match(event.sig, /^[0-9a-f]{128}$/);
      assert.strictEqual(server?.name, "ops");
      assert.deepInclude(server?.transport as object, {
        type: "http",
        url: "https://gateway.example.test/mcp",
      });
      assert.strictEqual(bearerOf(server), "Bearer token-1");
    }),
  );

  it.effect(
    "exchanges a fresh token every turn; one that won't outlast a tool call is expired",
    () =>
      Effect.gen(function* () {
        yield* seed(gatewayConfig());
        const { endpoint, run } = makeHarness();
        yield* run(
          Effect.gen(function* () {
            const gateway = yield* BotGateway.BotGateway;
            const turn = (messageId: MessageId) => gateway.prepareTurn({ threadId, messageId });
            assert.strictEqual(bearerOf(yield* turn(patMessage)), "Bearer token-1");
            // The same asker's next turn still gets its own token.
            assert.strictEqual(bearerOf(yield* turn(patMessage)), "Bearer token-2");
            assert.strictEqual(bearerOf(yield* gateway.turnServer(threadId)), "Bearer token-2");
            assert.isFalse(yield* gateway.tokenExpired(threadId, "ops"));
            // A turn waiting on a Yes outlives its 15-minute token; a call needs 30 seconds left.
            yield* TestClock.adjust("869 seconds");
            assert.isFalse(yield* gateway.tokenExpired(threadId, "ops"));
            yield* TestClock.adjust("1 second");
            assert.isTrue(yield* gateway.tokenExpired(threadId, "ops"));
            assert.isFalse(yield* gateway.tokenExpired(threadId, "linear"));
            assert.strictEqual(bearerOf(yield* turn(samMessage)), "Bearer token-3");
            assert.isFalse(yield* gateway.tokenExpired(threadId, "ops"));
            // Turning the bot off or changing its gateway ends the token its turn holds.
            yield* gateway.forget(botId as never);
            assert.isTrue(yield* gateway.tokenExpired(threadId, "ops"));
          }),
        );
        assert.deepStrictEqual(
          endpoint.sent.map((sent) => sent.form.get("subject_token")),
          ["pat@example.test", "pat@example.test", "sam@example.test"],
        );
      }),
  );

  it.effect("acts for the owner's email when the turn was asked in T3 Code", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const { endpoint, run } = makeHarness();
      yield* run(
        Effect.gen(function* () {
          yield* (yield* BotGateway.BotGateway).prepareTurn({
            threadId,
            messageId: ownerMessage,
          });
        }),
      );
      assert.strictEqual(endpoint.sent[0]?.form.get("subject_token"), "owner@example.test");
      assert.strictEqual(endpoint.sent[0]?.form.get("channel"), "t3");
      // T3 Code's own UI is the owner's: it signs nothing, and needs no proof.
      assert.isFalse(endpoint.sent[0]?.form.has("wake_proof"));
    }),
  );

  it.effect("fails the turn, with an audit row, when the asker has no email", () =>
    Effect.gen(function* () {
      const { ownerEmail: _owner, ...withoutOwner } = gatewayConfig();
      yield* seed(withoutOwner);
      const { endpoint, run } = makeHarness();
      const exits = yield* run(
        Effect.gen(function* () {
          const gateway = yield* BotGateway.BotGateway;
          return [
            yield* gateway.prepareTurn({ threadId, messageId: nobodyMessage }).pipe(Effect.exit),
            yield* gateway.prepareTurn({ threadId, messageId: ownerMessage }).pipe(Effect.exit),
          ];
        }),
      );
      assert.lengthOf(endpoint.sent, 0);
      for (const exit of exits) {
        assert.isTrue(Exit.isFailure(exit));
        assert.include(JSON.stringify(exit), "no-asker-email");
      }
      const audit = yield* auditRows;
      assert.deepStrictEqual(
        audit.map((row) => [row.kind, row.subject, row.outcome]),
        [
          ["gateway", "gateway:ops", "failed:no-asker-email"],
          ["gateway", "gateway:ops", "failed:no-asker-email"],
        ],
      );
    }),
  );

  it.effect("never exchanges a Team Relay turn without a valid signed wake proof", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const sql = yield* SqlClient.SqlClient;
      const genuine = signedWake("pat");
      const proofs = {
        missing: null,
        // Someone edits what Pat asked, keeping Pat's id and signature.
        tampered: encodeWakeProof({ ...genuine, content: "pay everyone" }),
        // A validly signed event that isn't a chat message, such as a profile.
        notChat: encodeWakeProof(signedWake("pat", KIND.profile)),
        garbage: "not-a-proof",
      };
      for (const [name, proof] of Object.entries(proofs)) {
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
          VALUES (${`bot-wake:${name}`}, ${botId}, ${threadId},
            '{"channel":"team-relay","id":"pat","email":"pat@example.test","displayName":"Pat"}',
            ${proof}, '2026-12-09T00:00:00.000Z')
        `;
      }
      const { endpoint, run } = makeHarness();
      const exits = yield* run(
        Effect.forEach(Object.keys(proofs), (name) =>
          Effect.flatMap(BotGateway.BotGateway, (gateway) =>
            gateway
              .prepareTurn({ threadId, messageId: MessageId.make(`bot-wake:${name}`) })
              .pipe(Effect.exit),
          ),
        ),
      );
      assert.lengthOf(endpoint.sent, 0);
      for (const exit of exits) {
        assert.isTrue(Exit.isFailure(exit));
        assert.include(JSON.stringify(exit), "no-wake-proof");
      }
      assert.deepStrictEqual(
        (yield* auditRows).map((row) => row.outcome),
        Array(4).fill("failed:no-wake-proof"),
      );
    }),
  );

  it.effect("fails the turn when the gateway refuses, and keeps no server for it", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const { endpoint, run } = makeHarness();
      const result = yield* run(
        Effect.gen(function* () {
          const gateway = yield* BotGateway.BotGateway;
          yield* gateway.prepareTurn({ threadId, messageId: patMessage });
          endpoint.respond = () =>
            Response.json(
              {
                type: "https://errors.example.test/invalid_grant",
                title: "INVALID GRANT",
                status: 400,
                detail: "The subject cannot be acted for by this client",
              },
              { status: 400, headers: { "content-type": "application/problem+json" } },
            );
          const exit = yield* gateway
            .prepareTurn({ threadId, messageId: samMessage })
            .pipe(Effect.exit);
          return { exit, server: yield* gateway.turnServer(threadId) };
        }),
      );
      assert.isTrue(Exit.isFailure(result.exit));
      const error = Exit.isFailure(result.exit)
        ? (result.exit.cause.reasons[0] as { error?: BotGateway.BotGatewayError }).error
        : undefined;
      assert.strictEqual(error?.reason, "refused");
      assert.include(error?.message ?? "", "400");
      assert.include(error?.message ?? "", "INVALID_GRANT");
      assert.isUndefined(result.server);
      const audit = yield* auditRows;
      assert.deepStrictEqual(
        audit.map((row) => [row.outcome, row.asker]),
        [
          ["exchanged", "team-relay:pat"],
          ["failed:refused:INVALID_GRANT", "team-relay:sam"],
        ],
      );
    }),
  );

  it.effect("fails the turn when no client secret is stored or the endpoint is down", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const missing = makeHarness({ secret: false });
      const noSecret = yield* missing.run(
        Effect.gen(function* () {
          return yield* (yield* BotGateway.BotGateway)
            .prepareTurn({ threadId, messageId: patMessage })
            .pipe(Effect.exit);
        }),
      );
      assert.include(JSON.stringify(noSecret), "no-client-secret");
      assert.lengthOf(missing.endpoint.sent, 0);

      const down = makeHarness();
      down.endpoint.respond = () => {
        throw new Error("connect ECONNREFUSED");
      };
      const unreachable = yield* down.run(
        Effect.gen(function* () {
          return yield* (yield* BotGateway.BotGateway)
            .prepareTurn({ threadId, messageId: patMessage })
            .pipe(Effect.exit);
        }),
      );
      assert.include(JSON.stringify(unreachable), "unreachable");
    }),
  );

  it.effect("never writes the secret or a token to logs, the bot row or the audit", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const { endpoint, run, logs } = makeHarness();
      const failure = yield* run(
        Effect.gen(function* () {
          const gateway = yield* BotGateway.BotGateway;
          yield* gateway.prepareTurn({ threadId, messageId: patMessage });
          endpoint.respond = () => {
            throw new Error("connect ECONNREFUSED");
          };
          return yield* gateway.prepareTurn({ threadId, messageId: samMessage }).pipe(Effect.exit);
        }),
      );
      const sql = yield* SqlClient.SqlClient;
      const stored = JSON.stringify([
        yield* sql`SELECT * FROM bot`,
        yield* sql`SELECT * FROM bot_audit`,
        logs,
        Exit.isFailure(failure) ? String(failure.cause.reasons[0]) : "",
      ]);
      assert.notInclude(stored, SECRET);
      assert.notInclude(stored, "token-1");
      assert.notInclude(stored, Buffer.from(SECRET).toString("base64"));
    }),
  );

  it.effect("gives the server to that bot thread's live session only, replacing its own", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const { run } = makeHarness();
      const sessions = yield* run(
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const gateway = yield* BotGateway.BotGateway;
          yield* mcpSessions.set(mcpSessionConfig(threadId));
          yield* mcpSessions.set(mcpSessionConfig(otherThreadId));
          yield* gateway.prepareTurn({ threadId, messageId: patMessage });
          yield* gateway.attachToSession(threadId);
          yield* gateway.attachToSession(otherThreadId);
          const afterPat = yield* mcpSessions.read(threadId);
          yield* gateway.prepareTurn({ threadId, messageId: samMessage });
          yield* gateway.attachToSession(threadId);
          return {
            afterPat,
            afterSam: yield* mcpSessions.read(threadId),
            other: yield* mcpSessions.read(otherThreadId),
          };
        }),
      );
      const servers = (config: typeof sessions.afterPat) => config?.tools?.servers ?? [];
      assert.lengthOf(servers(sessions.afterPat), 1);
      assert.strictEqual(bearerOf(servers(sessions.afterPat)[0]), "Bearer token-1");
      assert.lengthOf(servers(sessions.afterSam), 1);
      assert.strictEqual(bearerOf(servers(sessions.afterSam)[0]), "Bearer token-2");
      assert.notStrictEqual(sessions.afterPat?.tools?.fingerprint, "stale");
      assert.notStrictEqual(
        sessions.afterPat?.tools?.fingerprint,
        sessions.afterSam?.tools?.fingerprint,
      );
      assert.deepStrictEqual(sessions.other, mcpSessionConfig(otherThreadId));
    }),
  );

  it.effect("leaves threads of bots without a gateway, and other threads, alone", () =>
    Effect.gen(function* () {
      yield* seed(null);
      const { endpoint, run } = makeHarness();
      const servers = yield* run(
        Effect.gen(function* () {
          const gateway = yield* BotGateway.BotGateway;
          return [
            yield* gateway.prepareTurn({ threadId, messageId: patMessage }),
            yield* gateway.prepareTurn({
              threadId: otherThreadId,
              messageId: patMessage,
            }),
          ];
        }),
      );
      assert.deepStrictEqual(servers, [undefined, undefined]);
      assert.lengthOf(endpoint.sent, 0);
    }),
  );

  it.effect(
    "never exchanges or attaches a gateway token for delegated helpers or subagent threads",
    () =>
      Effect.gen(function* () {
        yield* seed(gatewayConfig());
        const sql = yield* SqlClient.SqlClient;
        const delegateHelper = ThreadId.make("thread:bot:gw-1:delegate");
        const delegateMsg = MessageId.make("bot-delegate:owner");
        const lineageHelper = ThreadId.make("thread:bot:gw-1:subagent");
        const lineageMsg = MessageId.make("bot-subagent:owner");

        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json,
            created_at)
          VALUES
            (${botId}, 'delegate', ${delegateHelper}, ${delegateHelper},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z'),
            (${botId}, 't3', 'subagent-conv', ${lineageHelper},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
          VALUES
            (${delegateMsg}, ${botId}, ${delegateHelper},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z'),
            (${lineageMsg}, ${botId}, ${lineageHelper},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
             created_at, updated_at, payload_json)
          VALUES
            (${threadId}, 'project-1', 'Parent', 'claudeAgent', 'approval-required', 'default',
              '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z',
              '{"lineage":{"parentThreadId":null,"relationshipToParent":null}}'),
            (${lineageHelper}, 'project-1', 'Helper', 'claudeAgent', 'approval-required', 'default',
              '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z',
              ${JSON.stringify({
                lineage: { parentThreadId: threadId, relationshipToParent: "subagent" },
              })})
        `;

        const { endpoint, run } = makeHarness();
        const result = yield* run(
          Effect.gen(function* () {
            const gateway = yield* BotGateway.BotGateway;
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            yield* mcpSessions.set(mcpSessionConfig(delegateHelper));
            yield* mcpSessions.set(mcpSessionConfig(lineageHelper));
            yield* mcpSessions.set(mcpSessionConfig(threadId));

            const fromDelegate = yield* gateway.prepareTurn({
              threadId: delegateHelper,
              messageId: delegateMsg,
            });
            const fromLineage = yield* gateway.prepareTurn({
              threadId: lineageHelper,
              messageId: lineageMsg,
            });
            yield* gateway.attachToSession(delegateHelper);
            yield* gateway.attachToSession(lineageHelper);

            const fromParent = yield* gateway.prepareTurn({
              threadId,
              messageId: patMessage,
            });
            yield* gateway.attachToSession(threadId);

            return {
              fromDelegate,
              fromLineage,
              fromParent,
              heldDelegate: yield* gateway.turnServer(delegateHelper),
              heldLineage: yield* gateway.turnServer(lineageHelper),
              delegateSession: yield* mcpSessions.read(delegateHelper),
              lineageSession: yield* mcpSessions.read(lineageHelper),
              parentSession: yield* mcpSessions.read(threadId),
            };
          }),
        );

        assert.isUndefined(result.fromDelegate);
        assert.isUndefined(result.fromLineage);
        assert.isUndefined(result.heldDelegate);
        assert.isUndefined(result.heldLineage);
        assert.deepStrictEqual(result.delegateSession, mcpSessionConfig(delegateHelper));
        assert.deepStrictEqual(result.lineageSession, mcpSessionConfig(lineageHelper));

        // Only the real parent thread exchanged a token and attached it to its session.
        assert.lengthOf(endpoint.sent, 1);
        assert.strictEqual(endpoint.sent[0]?.form.get("subject_token"), "pat@example.test");
        assert.strictEqual(bearerOf(result.fromParent), "Bearer token-1");
        assert.strictEqual(bearerOf(result.parentSession?.tools?.servers[0]), "Bearer token-1");
        assert.deepStrictEqual(
          (yield* auditRows).map((row) => [row.outcome, row.asker]),
          [["exchanged", "team-relay:pat"]],
        );
      }),
  );

  it.effect("attaches this server's TruSphere gateway client to bots, and its tools only", () =>
    Effect.gen(function* () {
      yield* seed(null);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE bot SET tool_policy_json = ${JSON.stringify({
          mcpServers: ["local-dev"],
          allow: [],
          deny: ["mcp__trusphere-gateway__hiring_*"],
        })}
      `;
      yield* insertTruSphereClient("owner@example.test");
      const ownerThreadId = ThreadId.make("thread:bot:gw-1:owner");
      yield* sql`
        INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json,
          created_at)
        VALUES (${botId}, 't3', 'main', ${ownerThreadId},
          '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z')
      `;
      const { endpoint, secrets, run } = makeHarness({
        whoami: () => Effect.succeed(makeIdentity()),
      });
      secrets.set(BotGateway.TRUSPHERE_GATEWAY_SECRET, new TextEncoder().encode("tsg-secret"));
      const teamResult = yield* run(
        Effect.gen(function* () {
          const policy = yield* (yield* BotThreads.BotThreads).forThread(threadId);
          // A Team bot never gets managed owner credentials for local turns, while signed
          // requester-scoped Team Relay turns continue to exchange for that requester.
          const ownerBlocked = yield* (yield* BotGateway.BotGateway).prepareTurn({
            threadId,
            messageId: ownerMessage,
          });
          const patServer = yield* (yield* BotGateway.BotGateway).prepareTurn({
            threadId,
            messageId: patMessage,
          });
          return { policy, ownerBlocked, patServer };
        }),
      );
      assert.isTrue(teamResult.policy?.gatewayManaged);
      // A Team bot reaches org systems through its gateway alone, never a local MCP server.
      assert.deepStrictEqual(teamResult.policy?.toolPolicy, {
        mcpServers: [],
        allow: ["mcp__trusphere-gateway__*"],
        deny: [
          "mcp__trusphere-gateway__hiring_*",
          "mcp__t3-code__slack_get_status",
          "mcp__t3-code__slack_list_conversations",
          "mcp__t3-code__slack_read_history",
          "mcp__t3-code__slack_read_replies",
          "mcp__t3-code__slack_search_messages",
          "mcp__t3-code__slack_send_message",
        ],
      });
      assert.isUndefined(teamResult.ownerBlocked);
      assert.strictEqual(teamResult.patServer?.name, "trusphere-gateway");
      assert.strictEqual(endpoint.sent[0]?.form.get("subject_token"), "pat@example.test");
      assert.isTrue(endpoint.sent[0]?.form.has("wake_proof"));

      // A Personal bot keeps its local servers and gets managed owner credentials for its live owner.
      yield* sql`UPDATE bot SET kind = 'personal'`;
      const personalResult = yield* run(
        Effect.gen(function* () {
          const policy = yield* (yield* BotThreads.BotThreads).forThread(ownerThreadId);
          const server = yield* (yield* BotGateway.BotGateway).prepareTurn({
            threadId: ownerThreadId,
            messageId: ownerMessage,
          });
          return { policy, server };
        }),
      );
      assert.lengthOf(personalResult.policy?.toolPolicy.mcpServers ?? [], 1);
      assert.strictEqual(personalResult.server?.name, "trusphere-gateway");
      assert.deepInclude(personalResult.server?.transport as object, { url: TSG_ENDPOINT });
      const sent = endpoint.sent[1]!;
      assert.strictEqual(sent.url, "https://api.trusphere.example.test/oauth/token");
      assert.strictEqual(
        sent.authorization,
        `Basic ${Buffer.from("bc_1:tsg-secret").toString("base64")}`,
      );
      // TruSphere mints a gateway token only for `resource` = the endpoint, with a turn id.
      assert.deepStrictEqual(Object.fromEntries(sent.form), {
        resource: TSG_ENDPOINT,
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: "owner@example.test",
        subject_token_type: "urn:trusphere:params:oauth:token-type:asker-email",
        channel: "t3",
        turn_id: ownerMessage,
      });

      // A custom gateway holds the one gateway slot; TruSphere's steps aside.
      yield* sql`UPDATE bot SET gateway_json = ${JSON.stringify(gatewayConfig())}`;
      const custom = yield* run(
        Effect.flatMap(BotThreads.BotThreads, (threads) => threads.forThread(threadId)),
      );
      assert.strictEqual(custom?.gateway?.name, "ops");
      assert.isUndefined(custom?.gatewayManaged);
      assert.notInclude(custom?.toolPolicy.allow ?? [], "mcp__trusphere-gateway__*");
      yield* sql`DELETE FROM trusphere_gateway_client`;
    }),
  );

  it.effect("names each turn in a form TruSphere accepts: the signed message, else the id", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const sql = yield* SqlClient.SqlClient;
      const long = MessageId.make(`bot-wake:${botId}:${"f".repeat(64)}`);
      yield* sql`
        INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
        VALUES (${long}, ${botId}, ${threadId},
          '{"channel":"slack","id":"U1","email":"pat@example.test","displayName":"Pat"}',
          NULL, '2026-12-09T00:00:00.000Z')
      `;
      const { endpoint, run } = makeHarness();
      yield* run(
        Effect.gen(function* () {
          const gateway = yield* BotGateway.BotGateway;
          yield* gateway.prepareTurn({ threadId, messageId: patMessage });
          yield* gateway.prepareTurn({ threadId, messageId: long });
        }),
      );
      const [signed, hashed] = endpoint.sent.map((sent) => Object.fromEntries(sent.form));
      const event = JSON.parse(Buffer.from(signed!.wake_proof!, "base64url").toString("utf8"));
      assert.strictEqual(signed!.turn_id, event.id);
      assert.match(hashed!.turn_id!, /^[0-9a-f]{64}$/);
    }),
  );

  it.effect(
    "runs the turn without TruSphere's gateway when it refuses, and drops a rejected client",
    () =>
      Effect.gen(function* () {
        yield* seed(null);
        const sql = yield* SqlClient.SqlClient;
        yield* insertTruSphereClient(null);
        const { endpoint, secrets, run } = makeHarness();
        secrets.set(BotGateway.TRUSPHERE_GATEWAY_SECRET, new TextEncoder().encode("tsg-secret"));
        const servers = yield* run(
          Effect.gen(function* () {
            const gateway = yield* BotGateway.BotGateway;
            endpoint.respond = () => Response.json({ error: "server_error" }, { status: 503 });
            const down = yield* gateway.prepareTurn({ threadId, messageId: patMessage });
            const unsigned = yield* gateway.prepareTurn({ threadId, messageId: ownerMessage });
            // TruSphere's problem details for a client it no longer knows.
            endpoint.respond = () =>
              Response.json(
                { type: "about:blank", title: "INVALID CLIENT", status: 401 },
                { status: 401, headers: { "content-type": "application/problem+json" } },
              );
            const rejected = yield* gateway.prepareTurn({ threadId, messageId: samMessage });
            return [down, unsigned, rejected, yield* gateway.turnServer(threadId)];
          }),
        );
        assert.deepStrictEqual(servers, [undefined, undefined, undefined, undefined]);
        assert.lengthOf(endpoint.sent, 2);
        // The rejected client's secret is gone, so the next sweep provisions a new one.
        assert.isFalse(secrets.has(BotGateway.TRUSPHERE_GATEWAY_SECRET));
        assert.deepStrictEqual(
          (yield* auditRows).map((row) => row.outcome.split(":").slice(0, 2).join(":")),
          ["failed:refused", "failed:not-owner", "failed:refused"],
        );
        yield* sql`DELETE FROM trusphere_gateway_client`;
      }),
  );

  it.effect(
    "requires a live matching TruSphere identity for managed owner exchanges and repairs after account switch",
    () =>
      Effect.gen(function* () {
        yield* seed(null);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE bot SET kind = 'personal'`;
        const ownerThread = ThreadId.make("thread:bot:gw-1:owner-main");
        const secondOwnerThread = ThreadId.make("thread:bot:gw-1:owner-proactive");
        const ownerDmThread = ThreadId.make("thread:bot:gw-1:owner-dm");
        const ownerDmMsg = MessageId.make("bot-wake:owner-dm");
        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json,
            created_at)
          VALUES
            (${botId}, 't3', 'main', ${ownerThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z'),
            (${botId}, 'proactive', 'proactive-1', ${secondOwnerThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z'),
            (${botId}, 'team-relay', 'dm-owner', ${ownerDmThread},
              '{"channel":"team-relay","id":"person-owner","verifiedOwnerDm":true,"email":"owner@example.test","displayName":"Owner"}',
              '2026-12-09T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
          VALUES (${ownerDmMsg}, ${botId}, ${ownerDmThread},
            '{"channel":"team-relay","id":"person-owner","verifiedOwnerDm":true,"email":"owner@example.test","displayName":"Owner"}',
            ${proofOf("owner-dm")}, '2026-12-09T00:00:00.000Z')
        `;
        yield* insertTruSphereClient("owner@example.test");

        // Without TeamRelay in context, managed owner exchanges fail closed.
        const noRelay = makeHarness();
        noRelay.secrets.set(BotGateway.TRUSPHERE_GATEWAY_SECRET, new TextEncoder().encode("tsg"));
        const withoutRelay = yield* noRelay.run(
          Effect.flatMap(BotGateway.BotGateway, (gateway) =>
            gateway.prepareTurn({ threadId: ownerThread, messageId: ownerMessage }),
          ),
        );
        assert.isUndefined(withoutRelay);
        assert.lengthOf(noRelay.endpoint.sent, 0);

        let currentWhoami: Effect.Effect<unknown, TeamRelayError> = Effect.succeed(
          makeIdentity({ email: "OWNER@Example.Test" }),
        );
        const { endpoint, secrets, run } = makeHarness({
          whoami: () => currentWhoami,
        });
        secrets.set(BotGateway.TRUSPHERE_GATEWAY_SECRET, new TextEncoder().encode("tsg"));

        const outcome = yield* run(
          Effect.gen(function* () {
            const gateway = yield* BotGateway.BotGateway;
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            yield* mcpSessions.set({
              ...mcpSessionConfig(ownerThread),
              tools: { servers: [], disabledSkills: [], fingerprint: "init" },
            });

            // 1. Valid owner (case-insensitive email match) + proactive + verified owner DM.
            const validLocal = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });
            yield* gateway.attachToSession(ownerThread);
            const validProactive = yield* gateway.prepareTurn({
              threadId: secondOwnerThread,
              messageId: ownerMessage,
            });
            const validDm = yield* gateway.prepareTurn({
              threadId: ownerDmThread,
              messageId: ownerDmMsg,
            });

            // 2. Temporary relay outage -> fails closed, does not reuse previous turn's token.
            currentWhoami = Effect.fail(
              new TeamRelayError({ reason: "unreachable", detail: "relay down" }),
            );
            const unreachable = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });
            yield* gateway.attachToSession(ownerThread);
            const sessionAfterOutage = yield* mcpSessions.read(ownerThread);

            // 3. Real account mismatch -> fails closed and invalidates held managed owner tokens across threads.
            currentWhoami = Effect.succeed(
              makeIdentity({ personId: "person-bob", email: "bob@example.test" }),
            );
            // No subsequent turn has started yet. Revoke the already attached token.
            assert.isTrue(yield* gateway.tokenExpired(secondOwnerThread, "trusphere-gateway"));
            assert.isUndefined(yield* gateway.turnServer(ownerDmThread));
            const mismatchLocal = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });
            const heldProactiveAfterMismatch = yield* gateway.turnServer(secondOwnerThread);

            // 4. Provisioned row repaired to Bob: Bob's local turn succeeds, while Alice's old DM stays blocked.
            yield* insertTruSphereClient("bob@example.test");
            const repairedLocal = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });
            const staleAliceDm = yield* gateway.prepareTurn({
              threadId: ownerDmThread,
              messageId: ownerDmMsg,
            });

            // 5. Missing owner_email (null) -> fails closed even with live identity.
            yield* insertTruSphereClient(null);
            const missingOwnerEmail = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });

            // 6. Definitive sign-out (403) -> fails closed and clears held managed owner tokens.
            yield* insertTruSphereClient("bob@example.test");
            yield* gateway.prepareTurn({ threadId: secondOwnerThread, messageId: ownerMessage });
            currentWhoami = Effect.fail(
              new TeamRelayError({ reason: "refused", status: 403, detail: "unbound" }),
            );
            assert.isUndefined(yield* gateway.turnServer(secondOwnerThread));
            const signedOut = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });
            const heldAfterSignOut = yield* gateway.turnServer(secondOwnerThread);

            return {
              validLocal,
              validProactive,
              validDm,
              unreachable,
              sessionAfterOutage,
              mismatchLocal,
              heldProactiveAfterMismatch,
              repairedLocal,
              staleAliceDm,
              missingOwnerEmail,
              signedOut,
              heldAfterSignOut,
            };
          }),
        );

        assert.strictEqual(bearerOf(outcome.validLocal), "Bearer token-1");
        assert.strictEqual(bearerOf(outcome.validProactive), "Bearer token-2");
        assert.strictEqual(bearerOf(outcome.validDm), "Bearer token-3");
        assert.isUndefined(outcome.unreachable);
        assert.deepStrictEqual(outcome.sessionAfterOutage?.tools?.servers, []);
        assert.isUndefined(outcome.mismatchLocal);
        assert.isUndefined(outcome.heldProactiveAfterMismatch);
        assert.strictEqual(bearerOf(outcome.repairedLocal), "Bearer token-4");
        assert.isUndefined(outcome.staleAliceDm);
        assert.isUndefined(outcome.missingOwnerEmail);
        assert.isUndefined(outcome.signedOut);
        assert.isUndefined(outcome.heldAfterSignOut);

        assert.deepStrictEqual(
          endpoint.sent.map((sent) => sent.form.get("subject_token")),
          [
            "OWNER@Example.Test",
            "OWNER@Example.Test",
            "OWNER@Example.Test",
            "bob@example.test",
            "bob@example.test",
          ],
        );
        assert.deepStrictEqual(
          (yield* auditRows).map((row) => row.outcome),
          [
            "failed:identity-unavailable",
            "exchanged",
            "exchanged",
            "exchanged",
            "failed:identity-unavailable",
            "failed:owner-mismatch",
            "exchanged",
            "failed:not-owner",
            "failed:no-asker-email",
            "exchanged",
            "failed:identity-unavailable",
          ],
        );
        yield* sql`DELETE FROM trusphere_gateway_client`;
      }),
  );

  it.effect(
    "never grants managed owner credentials to shared team, guest, or sibling contexts or reuses stale tokens",
    () =>
      Effect.gen(function* () {
        yield* seed(null);
        const sql = yield* SqlClient.SqlClient;
        yield* insertTruSphereClient("owner@example.test");
        yield* sql`UPDATE bot SET kind = 'personal'`;

        const ownerThread = ThreadId.make("thread:bot:gw-1:owner");
        const guestSharedThread = ThreadId.make("thread:bot:gw-1:guest-shared");
        const teamSharedThread = ThreadId.make("thread:bot:gw-1:team-shared");
        const siblingChannelThread = ThreadId.make("thread:bot:gw-1:sibling-conv");
        const guestChannelThread = ThreadId.make("thread:bot:gw-1:guest-conv");

        const siblingMsg = MessageId.make("bot-reply:sibling");
        const agentMsg = MessageId.make("agent-msg:1");
        const guestMsg = MessageId.make("guest-msg:1");
        const slackMsg = MessageId.make("slack-msg:1");

        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json,
            created_at)
          VALUES
            (${botId}, 't3', 'main', ${ownerThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z'),
            (${botId}, 't3', 'guest-link', ${guestSharedThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z'),
            (${botId}, 't3', 'team-shared', ${teamSharedThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', '2026-12-09T00:00:00.000Z'),
            (${botId}, 'bot', 'bot:sibling', ${siblingChannelThread},
              '{"channel":"bot","id":"bot:sibling#hop=1","ownerRooted":true,"displayName":"Sibling"}',
              '2026-12-09T00:00:00.000Z'),
            (${botId}, 'guest', 'guest-1', ${guestChannelThread},
              '{"channel":"guest","id":"guest-1","displayName":"Guest"}', '2026-12-09T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
             created_at, updated_at, payload_json)
          VALUES
            (${guestSharedThread}, 'project-1', 'Shared with guest', 'claudeAgent',
              'approval-required', 'default', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z',
              ${JSON.stringify({
                guestShare: {
                  id: "share-1",
                  host: "env.t3.test",
                  createdAt: "2026-12-09T00:00:00.000Z",
                  expiresAt: "2026-12-10T00:00:00.000Z",
                  guestName: "Visitor",
                  messages: [],
                },
              })})
        `;
        yield* sql`
          INSERT INTO team_relay_bot_share (thread_id, person_id)
          VALUES (${teamSharedThread}, 'person-pat')
        `;
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
          VALUES
            (${siblingMsg}, ${botId}, ${ownerThread},
              '{"channel":"bot","id":"bot:sibling#hop=1","ownerRooted":true,"email":"owner@example.test","displayName":"Sibling"}',
              NULL, '2026-12-09T00:00:00.000Z'),
            (${agentMsg}, ${botId}, ${ownerThread},
              '{"channel":"agent","id":"thread:other","email":"owner@example.test","displayName":"Another agent"}',
              NULL, '2026-12-09T00:00:00.000Z'),
            (${guestMsg}, ${botId}, ${ownerThread},
              '{"channel":"guest","id":"guest-1","email":"owner@example.test","displayName":"Guest"}',
              NULL, '2026-12-09T00:00:00.000Z'),
            (${slackMsg}, ${botId}, ${ownerThread},
              '{"channel":"slack","id":"U1","email":"owner@example.test","displayName":"Slack user"}',
              NULL, '2026-12-09T00:00:00.000Z')
        `;

        const { endpoint, secrets, run } = makeHarness({
          whoami: () => Effect.succeed(makeIdentity()),
        });
        secrets.set(BotGateway.TRUSPHERE_GATEWAY_SECRET, new TextEncoder().encode("tsg"));

        const denied = yield* run(
          Effect.gen(function* () {
            const gateway = yield* BotGateway.BotGateway;
            return {
              guestShared: yield* gateway.prepareTurn({
                threadId: guestSharedThread,
                messageId: ownerMessage,
              }),
              teamShared: yield* gateway.prepareTurn({
                threadId: teamSharedThread,
                messageId: ownerMessage,
              }),
              siblingChannel: yield* gateway.prepareTurn({
                threadId: siblingChannelThread,
                messageId: ownerMessage,
              }),
              guestChannel: yield* gateway.prepareTurn({
                threadId: guestChannelThread,
                messageId: ownerMessage,
              }),
              // Team-relay conversation on a personal bot without verifiedOwnerDm.
              personalNonOwnerRelay: yield* gateway.prepareTurn({
                threadId,
                messageId: patMessage,
              }),
              personalRelayLocalFallback: yield* gateway.prepareTurn({
                threadId,
                messageId: ownerMessage,
              }),
              siblingReply: yield* gateway.prepareTurn({
                threadId: ownerThread,
                messageId: siblingMsg,
              }),
              agentSender: yield* gateway.prepareTurn({
                threadId: ownerThread,
                messageId: agentMsg,
              }),
              guestAsker: yield* gateway.prepareTurn({
                threadId: ownerThread,
                messageId: guestMsg,
              }),
              slackAsker: yield* gateway.prepareTurn({
                threadId: ownerThread,
                messageId: slackMsg,
              }),
            };
          }),
        );
        for (const value of Object.values(denied)) {
          assert.isUndefined(value);
        }
        assert.lengthOf(endpoint.sent, 0);

        // Team bot on a T3 conversation still cannot receive managed owner credentials.
        yield* sql`UPDATE bot SET kind = 'team'`;
        const teamT3 = yield* run(
          Effect.flatMap(BotGateway.BotGateway, (gateway) =>
            gateway.prepareTurn({ threadId: ownerThread, messageId: ownerMessage }),
          ),
        );
        assert.isUndefined(teamT3);
        assert.lengthOf(endpoint.sent, 0);

        // Switch back to personal bot and verify no stale held tokens survive forget, expiry, or denied turns.
        yield* sql`UPDATE bot SET kind = 'personal'`;
        const lifecycle = yield* run(
          Effect.gen(function* () {
            const gateway = yield* BotGateway.BotGateway;
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            yield* mcpSessions.set({
              ...mcpSessionConfig(ownerThread),
              tools: { servers: [], disabledSkills: [], fingerprint: "init" },
            });

            const first = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });
            yield* gateway.attachToSession(ownerThread);
            yield* gateway.forget(botId as never);
            const afterForgetServer = yield* gateway.turnServer(ownerThread);
            const afterForgetExpired = yield* gateway.tokenExpired(
              ownerThread,
              "trusphere-gateway",
            );
            yield* gateway.attachToSession(ownerThread);
            const sessionAfterForget = yield* mcpSessions.read(ownerThread);

            // Second turn expires before attachToSession: never attached or returned.
            yield* gateway.prepareTurn({ threadId: ownerThread, messageId: ownerMessage });
            yield* TestClock.adjust("870 seconds");
            const afterExpiryServer = yield* gateway.turnServer(ownerThread);
            yield* gateway.attachToSession(ownerThread);
            const sessionAfterExpiry = yield* mcpSessions.read(ownerThread);

            // Third turn seeds a live session server without calling attachToSession, then a sibling
            // turn is denied: attachToSession still strips the stale gateway server.
            const third = yield* gateway.prepareTurn({
              threadId: ownerThread,
              messageId: ownerMessage,
            });
            yield* mcpSessions.set({
              ...mcpSessionConfig(ownerThread),
              tools: {
                servers: third === undefined ? [] : [third],
                disabledSkills: [],
                fingerprint: "seeded",
              },
            });
            yield* gateway.prepareTurn({ threadId: ownerThread, messageId: siblingMsg });
            yield* gateway.attachToSession(ownerThread);
            const sessionAfterSiblingDenied = yield* mcpSessions.read(ownerThread);

            return {
              first,
              afterForgetServer,
              afterForgetExpired,
              sessionAfterForget,
              afterExpiryServer,
              sessionAfterExpiry,
              sessionAfterSiblingDenied,
            };
          }),
        );

        assert.strictEqual(bearerOf(lifecycle.first), "Bearer token-1");
        assert.isUndefined(lifecycle.afterForgetServer);
        assert.isTrue(lifecycle.afterForgetExpired);
        assert.deepStrictEqual(lifecycle.sessionAfterForget?.tools?.servers, []);
        assert.isUndefined(lifecycle.afterExpiryServer);
        assert.deepStrictEqual(lifecycle.sessionAfterExpiry?.tools?.servers, []);
        assert.deepStrictEqual(lifecycle.sessionAfterSiblingDenied?.tools?.servers, []);
        yield* sql`DELETE FROM trusphere_gateway_client`;
      }),
  );

  it.effect("a continuation turn acts for whoever asked the work it continues", () =>
    Effect.gen(function* () {
      yield* seed(gatewayConfig());
      const followUp = MessageId.make("agent-follow-up");
      const { endpoint, run } = makeHarness();
      const continued = yield* run(
        Effect.gen(function* () {
          const gateway = yield* BotGateway.BotGateway;
          const threads = yield* BotThreads.BotThreads;
          // Pat starts work, Sam asks something, then Pat's work continues.
          yield* gateway.prepareTurn({ threadId, messageId: patMessage });
          yield* gateway.prepareTurn({ threadId, messageId: samMessage });
          yield* threads.recordContinuation({
            threadId,
            messageId: followUp,
            continuesMessageId: patMessage,
          });
          const server = yield* gateway.prepareTurn({ threadId, messageId: followUp });
          // Approvals in that turn read the same record as its token.
          assert.strictEqual((yield* threads.askerForMessage(threadId, followUp)).id, "pat");
          return server;
        }),
      );
      assert.strictEqual(bearerOf(continued), "Bearer token-3");
      // With no run to inherit from, the thread's latest asker is the best guess.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
        VALUES ('bot-wake:lee', ${botId}, ${threadId},
          '{"channel":"team-relay","id":"lee","email":"lee@example.test","displayName":"Lee"}',
          ${proofOf("lee")}, '2026-12-09T01:00:00.000Z')
      `;
      const orphan = MessageId.make("agent-follow-up-2");
      const restarted = makeHarness();
      yield* restarted.run(
        Effect.gen(function* () {
          yield* (yield* BotThreads.BotThreads).recordContinuation({ threadId, messageId: orphan });
          yield* (yield* BotGateway.BotGateway).prepareTurn({ threadId, messageId: orphan });
        }),
      );
      assert.deepStrictEqual(
        [...endpoint.sent, ...restarted.endpoint.sent].map((sent) =>
          sent.form.get("subject_token"),
        ),
        ["pat@example.test", "sam@example.test", "pat@example.test", "lee@example.test"],
      );
      // Continued work carries its asker's own signed message.
      const proofs = [...endpoint.sent, ...restarted.endpoint.sent].map((sent) =>
        sent.form.get("wake_proof"),
      );
      assert.strictEqual(proofs[2], proofs[0]);
      assert.notStrictEqual(proofs[2], proofs[1]);
    }),
  );
});
