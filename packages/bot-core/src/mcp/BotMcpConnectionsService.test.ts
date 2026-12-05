// @effect-diagnostics nodeBuiltinImport:off -- tests create isolated temporary state directories with deterministic filesystem fixtures.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { BotId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { BotMcpCredentialStore, layer as credentialStoreLayer } from "./BotMcpCredentialStore.ts";
import {
  BotMcpConnectionsService,
  layer as connectionsLayer,
  normalizeBotOAuthPublicOrigin,
  normalizeBotOAuthRedirectUri,
} from "./BotMcpConnectionsService.ts";
import {
  BotMcpDnsResolver,
  BotMcpHttpTransport,
  type BotMcpHttpRequest,
  type BotMcpHttpResponse,
} from "./BotMcpHttp.ts";

const botId = "bot-1" as BotId;
const otherBotId = "bot-2" as BotId;
const redirectUri = "https://app.example.com/oauth/callback";
const serverUrl = "https://service.example.com/mcp";
const issuer = "https://issuer.example.com";

const jsonRpc = (id: string, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const response = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({
    status,
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }) satisfies BotMcpHttpResponse;

const requests: Array<BotMcpHttpRequest> = [];
let rejectNextToolCall = false;
let refreshCount = 0;

const streamUrl = "https://stream.example.com/mcp";
const openUrl = "https://open.example.com/mcp";

interface StreamableServerState {
  tools: Array<{ name: string; description: string }>;
  sessions: Set<string>;
  issued: number;
  bearerToken: string | null;
  requiredHeaders: Record<string, string>;
  down: boolean;
  initializeCount: number;
  notifications: Array<Readonly<Record<string, string>> | undefined>;
  requests: Array<BotMcpHttpRequest>;
}

const stream: StreamableServerState = {
  tools: [],
  sessions: new Set(),
  issued: 0,
  bearerToken: null,
  requiredHeaders: {},
  down: false,
  initializeCount: 0,
  notifications: [],
  requests: [],
};

const resetStream = (
  tools: Array<{ name: string; description: string }> = [
    { name: "list_items", description: "List items" },
  ],
) => {
  stream.tools = tools;
  stream.sessions = new Set();
  stream.issued = 0;
  stream.bearerToken = null;
  stream.requiredHeaders = {};
  stream.down = false;
  stream.initializeCount = 0;
  stream.notifications = [];
  stream.requests = [];
};

// A streamable HTTP server that binds every request after initialize to `Mcp-Session-Id` and
// answers a forgotten session with 404, which is what the service must recover from.
const streamHandler = (request: BotMcpHttpRequest): BotMcpHttpResponse => {
  stream.requests.push(request);
  const headers = request.headers ?? {};
  const body =
    request.body === undefined
      ? {}
      : (JSON.parse(request.body) as {
          id?: string;
          method?: string;
          params?: { name?: string };
        });
  if (stream.down) return response(503, "");
  if (stream.bearerToken !== null && headers.authorization !== `Bearer ${stream.bearerToken}`) {
    return response(401, "");
  }
  for (const [name, value] of Object.entries(stream.requiredHeaders)) {
    if (headers[name] !== value) return response(401, "");
  }
  const sessionId = headers["mcp-session-id"];
  if (body.method === "notifications/initialized") {
    stream.notifications.push(headers);
    if (sessionId === undefined || !stream.sessions.has(sessionId)) return response(400, "");
    return response(202, "");
  }
  if (body.method === "initialize") {
    stream.initializeCount += 1;
    stream.issued += 1;
    const issued = `session-${stream.issued}`;
    stream.sessions.add(issued);
    return response(200, jsonRpc("initialize", { serverInfo: {} }), {
      "Mcp-Session-Id": issued,
    });
  }
  if (body.method === "tools/list" || body.method === "tools/call") {
    if (sessionId === undefined) return response(400, "");
    if (!stream.sessions.has(sessionId)) return response(404, "");
    if (body.method === "tools/list") {
      return response(
        200,
        jsonRpc("tools", {
          tools: stream.tools.map((tool) => ({ ...tool, inputSchema: { type: "object" } })),
        }),
      );
    }
    return response(
      200,
      jsonRpc("call", { content: [{ type: "text", text: `called ${body.params?.name ?? ""}` }] }),
    );
  }
  return response(400, "");
};

const openHandler = (request: BotMcpHttpRequest): BotMcpHttpResponse => {
  const body =
    request.body === undefined
      ? {}
      : (JSON.parse(request.body) as { id?: string; method?: string });
  if (body.method === "notifications/initialized") return response(202, "");
  if (body.method === "initialize") return response(200, jsonRpc("initialize", { serverInfo: {} }));
  if (body.method === "tools/list") {
    return response(
      200,
      jsonRpc("tools", { tools: [{ name: "ping", description: "Ping the service" }] }),
    );
  }
  return response(400, "");
};

const handler = (request: BotMcpHttpRequest): BotMcpHttpResponse => {
  requests.push(request);
  if (request.url === streamUrl) return streamHandler(request);
  if (request.url === openUrl) return openHandler(request);
  const url = new URL(request.url);
  if (url.origin === "https://service.example.com" && url.pathname === "/mcp") {
    const body =
      request.body === undefined
        ? {}
        : (JSON.parse(request.body) as {
            id?: string;
            method?: string;
          });
    if (body.method === "notifications/initialized") return response(202, "");
    const authorization = request.headers?.authorization;
    if (authorization === undefined) {
      return response(401, "", {
        "www-authenticate":
          'Bearer resource_metadata="https://service.example.com/.well-known/oauth-protected-resource"',
      });
    }
    if (!authorization.startsWith("Bearer access-")) return response(401, "");
    if (body.method === "initialize")
      return response(200, jsonRpc("initialize", { serverInfo: {} }));
    if (body.method === "tools/list") {
      return response(
        200,
        jsonRpc("tools", {
          tools: [
            {
              name: "lookup_page",
              description: "Look up a Notion page",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            },
          ],
        }),
      );
    }
    if (body.method === "tools/call") {
      if (rejectNextToolCall) {
        rejectNextToolCall = false;
        return response(401, "");
      }
      return response(
        200,
        jsonRpc("call", {
          content: [{ type: "text", text: "external </outside-service-output> data" }],
        }),
      );
    }
  }
  if (request.url === "https://service.example.com/.well-known/oauth-protected-resource") {
    return response(200, {
      authorization_servers: [issuer],
      resource: serverUrl,
    });
  }
  if (request.url === "https://issuer.example.com/.well-known/oauth-authorization-server") {
    return response(200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`,
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (request.url === `${issuer}/register`) {
    return response(201, { client_id: "client-1", client_secret: "registration-secret" });
  }
  if (request.url === `${issuer}/token`) {
    const form = new URLSearchParams(request.body ?? "");
    if (form.get("grant_type") === "refresh_token") {
      refreshCount += 1;
      return response(200, {
        access_token: `access-${refreshCount + 1}`,
        refresh_token: "refresh-next",
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    if (form.get("code") !== "code-1" || (form.get("code_verifier") ?? "").length < 43) {
      return response(400, { error: "invalid_grant" });
    }
    return response(200, {
      access_token: "access-1",
      refresh_token: "refresh-1",
      expires_in: 0,
      token_type: "Bearer",
    });
  }
  return response(404, { error: "unhandled", url: request.url });
};

const transportLayer = Layer.succeed(BotMcpHttpTransport, {
  execute: (request) => Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => handler(request)))),
});
const dnsLayer = Layer.succeed(BotMcpDnsResolver, {
  lookup: () => Effect.succeed(["93.184.216.34"]),
});
const makeDependencies = () =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeSqliteClient.layer({ filename: ":memory:" }),
    SecureRandom.layerWebCrypto,
    transportLayer,
    dnsLayer,
    credentialStoreLayer({
      stateDir: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bot-mcp-oauth-")),
    }).pipe(Layer.provide(NodeServices.layer)),
  );
const testLayer = connectionsLayer({ redirectUri }).pipe(Layer.provideMerge(makeDependencies()));

it.layer(testLayer)("BotMcpConnectionsService", (it) => {
  it.effect("names the rejected input in the add error message", () =>
    Effect.gen(function* () {
      const service = yield* BotMcpConnectionsService;
      const badKey = yield* Effect.flip(
        service.addConnection({
          serviceKey: "not a key!",
          name: "Broken",
          serverUrl,
          enabledBotIds: [botId],
        }),
      );
      assert.strictEqual(badKey._tag, "BotMcpConnectionInputError");
      assert.strictEqual(badKey.message, "Invalid service key.");
      const badUrl = yield* Effect.flip(
        service.addConnection({
          serviceKey: "broken",
          name: "Broken",
          serverUrl: "ftp://service.example.com/mcp",
          enabledBotIds: [botId],
        }),
      );
      assert.strictEqual(badUrl.message, "URL is not allowed.");
    }),
  );

  it.effect("completes OAuth 2.1 PKCE sign-in without persisting secrets to SQLite", () =>
    Effect.gen(function* () {
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "notion",
        name: "Notion",
        serverUrl,
        enabledBotIds: [botId],
      });
      assert.strictEqual(added.state, "needs_sign_in");

      const card = yield* service.startSignIn({ connectionId: added.id, botId });
      assert.strictEqual(card.state, "waiting");
      assert.strictEqual(card.providerDomain, "issuer.example.com");
      const opened = yield* service.openSignIn({ cardId: card.id });
      const authorization = new URL(opened.url);
      assert.strictEqual(authorization.origin, issuer);
      assert.strictEqual(authorization.searchParams.get("response_type"), "code");
      assert.strictEqual(authorization.searchParams.get("client_id"), "client-1");
      assert.strictEqual(authorization.searchParams.get("code_challenge_method"), "S256");
      const state = authorization.searchParams.get("state");
      assert.isString(state);

      const wrongState = yield* Effect.result(
        service.finishSignIn({
          cardId: card.id,
          callbackUrl: `${redirectUri}?code=code-1&state=wrong&iss=${encodeURIComponent(issuer)}`,
        }),
      );
      assert.isTrue(Result.isFailure(wrongState));

      const callbackUrl = `${redirectUri}?code=code-1&state=${state}&iss=${encodeURIComponent(issuer)}`;
      const finished = yield* service.finishSignIn({ cardId: card.id, callbackUrl });
      assert.strictEqual(finished.state, "connected");
      const listed = yield* service.listConnections({ botId });
      assert.strictEqual(listed.connections[0]?.state, "connected");
      assert.deepStrictEqual(listed.connections[0]?.tools, [
        {
          name: "lookup_page",
          description: "Look up a Notion page",
        },
      ]);

      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ authMetadataJson: string; error: string | null }>`
      SELECT auth_metadata_json AS "authMetadataJson", error
      FROM bot_mcp_connections JOIN bot_sign_in_cards ON bot_sign_in_cards.connection_id = bot_mcp_connections.id
      WHERE bot_mcp_connections.id = ${added.id}
    `;
      const sqliteText = JSON.stringify(rows);
      assert.isFalse(sqliteText.includes("registration-secret"));
      assert.isFalse(sqliteText.includes("access-1"));
      assert.isFalse(sqliteText.includes("refresh-1"));

      const reused = yield* Effect.result(service.finishSignIn({ cardId: card.id, callbackUrl }));
      assert.isTrue(Result.isFailure(reused));
    }),
  );

  it.effect("expires waiting cards deterministically", () =>
    Effect.gen(function* () {
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "linear",
        name: "Linear",
        serverUrl,
      });
      const card = yield* service.startSignIn({ connectionId: added.id });
      yield* TestClock.adjust("11 minutes");
      const opened = yield* Effect.result(service.openSignIn({ cardId: card.id }));
      assert.isTrue(Result.isFailure(opened));
      const restarted = yield* Effect.result(service.restartSignIn({ cardId: card.id }));
      assert.isTrue(Result.isSuccess(restarted));
      if (Result.isSuccess(restarted)) assert.strictEqual(restarted.success.state, "waiting");
    }),
  );

  it.effect("lists sign-in cards newest first by bot, thread, and connection", () =>
    Effect.gen(function* () {
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "notion-list",
        name: "Notion",
        serverUrl,
        enabledBotIds: [botId],
      });
      const threadId = "thread-list-1" as ThreadId;
      // Starting a card supersedes the connection's waiting card, so only the newest stays waiting.
      const stale = yield* service.startSignIn({ connectionId: added.id, botId, threadId });
      yield* TestClock.adjust("1 second");
      const otherBotCard = yield* service.startSignIn({
        connectionId: added.id,
        botId: otherBotId,
      });
      yield* TestClock.adjust("1 second");
      const botCard = yield* service.startSignIn({ connectionId: added.id, botId });
      yield* TestClock.adjust("1 second");
      const threadCard = yield* service.startSignIn({ connectionId: added.id, botId, threadId });

      const forConnection = yield* service.listSignInCards({ connectionId: added.id });
      assert.deepStrictEqual(
        forConnection.map((card) => card.id),
        [threadCard.id, botCard.id, otherBotCard.id, stale.id],
      );

      const forBot = yield* service.listSignInCards({ botId, connectionId: added.id });
      assert.deepStrictEqual(
        forBot.map((card) => card.id),
        [threadCard.id, botCard.id, stale.id],
      );

      const forThread = yield* service.listSignInCards({ botId, threadId });
      assert.deepStrictEqual(
        forThread.map((card) => [card.id, card.state]),
        [
          [threadCard.id, "waiting"],
          [stale.id, "expired"],
        ],
      );

      yield* TestClock.adjust("11 minutes");
      const afterTtl = yield* service.listSignInCards({ botId, threadId });
      assert.strictEqual(afterTtl[0]?.state, "expired");
    }),
  );

  it.effect("lazily searches enabled connected tools and forwards fenced calls", () =>
    Effect.gen(function* () {
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "notion-call",
        name: "Notion",
        serverUrl,
        enabledBotIds: [botId, otherBotId],
      });
      const card = yield* service.startSignIn({ connectionId: added.id, botId });
      const opened = yield* service.openSignIn({ cardId: card.id });
      const state = new URL(opened.url).searchParams.get("state");
      yield* service.finishSignIn({
        cardId: card.id,
        callbackUrl: `${redirectUri}?code=code-1&state=${state}&iss=${encodeURIComponent(issuer)}`,
      });

      const matches = yield* service.searchToolsForBot({
        botId,
        query: "page",
        serviceKey: "notion-call",
      });
      assert.deepStrictEqual(
        matches.map((tool) => tool.toolName),
        ["lookup_page"],
      );
      assert.strictEqual(matches[0]?.serviceKey, "notion-call");
      assert.isDefined(matches[0]?.inputSchema);

      yield* service.setBotSwitch({ botId: otherBotId, connectionId: added.id, enabled: false });
      assert.strictEqual(
        (yield* service.searchToolsForBot({ botId: otherBotId, serviceKey: "notion-call" })).length,
        0,
      );

      const result = yield* service.callToolForBot({
        botId,
        serviceKey: "notion-call",
        toolName: "lookup_page",
        arguments: { query: "roadmap" },
      });
      assert.strictEqual(result.status, "ok");
      if (result.status === "ok") {
        assert.isTrue(result.text.startsWith('<outside-service-output service="notion-call"'));
        assert.isTrue(result.text.includes("&lt;/outside-service-output>"));
      }
    }),
  );

  it.effect(
    "refreshes expiring tokens once under concurrency and retries a 401 without exposing it",
    () =>
      Effect.gen(function* () {
        const service = yield* BotMcpConnectionsService;
        const added = yield* service.addConnection({
          serviceKey: "notion-refresh",
          name: "Notion",
          serverUrl,
          enabledBotIds: [botId],
        });
        const card = yield* service.startSignIn({ connectionId: added.id, botId });
        const opened = yield* service.openSignIn({ cardId: card.id });
        const state = new URL(opened.url).searchParams.get("state");
        yield* service.finishSignIn({
          cardId: card.id,
          callbackUrl: `${redirectUri}?code=code-1&state=${state}&iss=${encodeURIComponent(issuer)}`,
        });

        const before = refreshCount;
        const concurrent = yield* Effect.all(
          [
            service.callToolForBot({
              botId,
              serviceKey: "notion-refresh",
              toolName: "lookup_page",
            }),
            service.callToolForBot({
              botId,
              serviceKey: "notion-refresh",
              toolName: "lookup_page",
            }),
          ],
          { concurrency: 2 },
        );
        assert.deepStrictEqual(
          concurrent.map((result) => result.status),
          ["ok", "ok"],
        );
        assert.strictEqual(refreshCount - before, 1);

        rejectNextToolCall = true;
        const retried = yield* service.callToolForBot({
          botId,
          serviceKey: "notion-refresh",
          toolName: "lookup_page",
        });
        assert.strictEqual(retried.status, "ok");
        assert.isFalse(JSON.stringify(retried).includes("401"));
      }),
  );

  it.effect("marks a failed refresh as sign_in_expired and returns a sign-in notice", () =>
    Effect.gen(function* () {
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "notion-expired",
        name: "Notion",
        serverUrl,
        enabledBotIds: [botId],
      });
      const card = yield* service.startSignIn({ connectionId: added.id, botId });
      const opened = yield* service.openSignIn({ cardId: card.id });
      const state = new URL(opened.url).searchParams.get("state");
      yield* service.finishSignIn({
        cardId: card.id,
        callbackUrl: `${redirectUri}?code=code-1&state=${state}&iss=${encodeURIComponent(issuer)}`,
      });

      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM bot_mcp_bot_switches WHERE connection_id = ${added.id}`;
      yield* sql`
      INSERT INTO bot_mcp_bot_switches (bot_id, connection_id, enabled, updated_at)
      VALUES (${botId}, ${added.id}, 1, 'now')
    `;
      // Corrupt only the stored refresh path: the service must hide the upstream failure and ask for sign-in.
      const credentials = yield* BotMcpCredentialStore;
      yield* credentials.delete(added.id);
      const result = yield* service.callToolForBot({
        botId,
        serviceKey: "notion-expired",
        toolName: "lookup_page",
      });
      assert.strictEqual(result.status, "sign_in_required");
      assert.isFalse(JSON.stringify(result).includes("401"));
      const listed = yield* service.listConnections({ botId });
      assert.strictEqual(
        listed.connections.find((connection) => connection.id === added.id)?.state,
        "sign_in_expired",
      );
    }),
  );
});

const staticAuthLayer = connectionsLayer({ redirectUri }).pipe(
  Layer.provideMerge(makeDependencies()),
);

it.layer(staticAuthLayer)("BotMcpConnectionsService static auth and streamable HTTP", (it) => {
  it.effect("initializes a streamable session and notifies before any other request", () =>
    Effect.gen(function* () {
      resetStream();
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "stream-basic",
        name: "Streamable",
        serverUrl: streamUrl,
        enabledBotIds: [botId],
      });
      assert.strictEqual(added.state, "connected");
      assert.strictEqual(added.authMode, "none");
      assert.deepStrictEqual(
        stream.requests.map((request) => JSON.parse(request.body ?? "{}").method),
        ["initialize", "notifications/initialized", "tools/list"],
      );
      assert.strictEqual(stream.notifications.length, 1);
      assert.strictEqual(stream.notifications[0]?.["mcp-session-id"], "session-1");

      const result = yield* service.callToolForBot({
        botId,
        serviceKey: "stream-basic",
        toolName: "list_items",
      });
      assert.strictEqual(result.status, "ok");
      const call = stream.requests.find((request) => request.body?.includes('"tools/call"'));
      assert.strictEqual(call?.headers?.["mcp-session-id"], "session-1");
      // The cached session is reused, so a tool call never repeats the handshake.
      assert.strictEqual(stream.initializeCount, 1);
    }),
  );

  it.effect("re-initializes once and retries when the server forgets the session", () =>
    Effect.gen(function* () {
      resetStream();
      const service = yield* BotMcpConnectionsService;
      yield* service.addConnection({
        serviceKey: "stream-stale",
        name: "Streamable",
        serverUrl: streamUrl,
        enabledBotIds: [botId],
      });
      const first = yield* service.callToolForBot({
        botId,
        serviceKey: "stream-stale",
        toolName: "list_items",
      });
      assert.strictEqual(first.status, "ok");

      stream.sessions.clear();
      const retried = yield* service.callToolForBot({
        botId,
        serviceKey: "stream-stale",
        toolName: "list_items",
      });
      assert.strictEqual(retried.status, "ok");
      assert.strictEqual(stream.initializeCount, 2);
      const calls = stream.requests.filter((request) => request.body?.includes('"tools/call"'));
      assert.deepStrictEqual(
        calls.map((call) => call.headers?.["mcp-session-id"]),
        ["session-1", "session-1", "session-2"],
      );
    }),
  );

  it.effect("keeps a static bearer token only in the 0600 credential store", () =>
    Effect.gen(function* () {
      resetStream();
      stream.bearerToken = "secret-bearer-token";
      const service = yield* BotMcpConnectionsService;
      const credentials = yield* BotMcpCredentialStore;
      const added = yield* service.addConnection({
        serviceKey: "stream-bearer",
        name: "Streamable",
        serverUrl: streamUrl,
        enabledBotIds: [botId],
        bearerToken: "secret-bearer-token",
      });
      assert.strictEqual(added.state, "connected");
      assert.strictEqual(added.authMode, "bearer");
      assert.isFalse(JSON.stringify(added).includes("secret-bearer-token"));

      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT * FROM bot_mcp_connections`;
      assert.isFalse(JSON.stringify(rows).includes("secret-bearer-token"));

      const stored = yield* credentials.get(added.id);
      assert.strictEqual(stored?.accessToken, "secret-bearer-token");
      assert.strictEqual(stored?.authKind, "static");
      assert.isNull(stored?.refreshToken);
      const fileSystem = yield* FileSystem.FileSystem;
      const raw = yield* fileSystem.readFileString(credentials.filePath);
      assert.isTrue(raw.includes("secret-bearer-token"));
      assert.strictEqual(NodeFS.statSync(credentials.filePath).mode & 0o777, 0o600);

      const result = yield* service.callToolForBot({
        botId,
        serviceKey: "stream-bearer",
        toolName: "list_items",
      });
      assert.strictEqual(result.status, "ok");
    }),
  );

  it.effect("keeps custom auth headers only in the 0600 credential store", () =>
    Effect.gen(function* () {
      resetStream();
      stream.requiredHeaders = { "x-api-key": "header-secret-value" };
      const service = yield* BotMcpConnectionsService;
      const credentials = yield* BotMcpCredentialStore;
      const added = yield* service.addConnection({
        serviceKey: "stream-headers",
        name: "Streamable",
        serverUrl: streamUrl,
        enabledBotIds: [botId],
        headers: { "X-Api-Key": "header-secret-value" },
      });
      assert.strictEqual(added.state, "connected");
      assert.strictEqual(added.authMode, "headers");
      assert.isFalse(JSON.stringify(added).includes("header-secret-value"));

      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT * FROM bot_mcp_connections`;
      assert.isFalse(JSON.stringify(rows).includes("header-secret-value"));

      const stored = yield* credentials.get(added.id);
      assert.deepStrictEqual(stored?.staticHeaders, { "x-api-key": "header-secret-value" });
      assert.strictEqual(stored?.accessToken, "");

      const result = yield* service.callToolForBot({
        botId,
        serviceKey: "stream-headers",
        toolName: "list_items",
      });
      assert.strictEqual(result.status, "ok");
    }),
  );

  it.effect("rejects reserved, malformed, and line-breaking auth input", () =>
    Effect.gen(function* () {
      resetStream();
      const service = yield* BotMcpConnectionsService;
      const rejected = [
        { headers: { host: "evil.example.com" } },
        { headers: { "content-type": "text/plain" } },
        { headers: { "mcp-session-id": "forged" } },
        { headers: { "x-trace": "value\r\nX-Injected: 1" } },
        { headers: { "bad name": "value" } },
        { headers: { "x-empty-name": "value", "": "value" } },
        { bearerToken: "token\r\nX-Injected: 1" },
        { bearerToken: "   " },
      ];
      for (const input of rejected) {
        const error = yield* Effect.flip(
          service.addConnection({
            serviceKey: "stream-invalid",
            name: "Streamable",
            serverUrl: streamUrl,
            ...input,
          }),
        );
        assert.strictEqual(error._tag, "BotMcpConnectionInputError", JSON.stringify(input));
      }
      assert.strictEqual(stream.requests.length, 0);
    }),
  );

  it.effect("marks a rejected static token unreachable without starting OAuth discovery", () =>
    Effect.gen(function* () {
      resetStream();
      stream.bearerToken = "right-token";
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "stream-bad-token",
        name: "Streamable",
        serverUrl: streamUrl,
        bearerToken: "wrong-token",
      });
      assert.strictEqual(added.state, "unreachable");
      assert.strictEqual(added.authMode, "bearer");
      assert.strictEqual(
        added.lastError,
        "Authentication failed. Check the token or headers and refresh.",
      );
      assert.isFalse(stream.requests.some((request) => request.url.includes(".well-known")));
    }),
  );

  it.effect("marks a rotated-out static token unreachable on the next call", () =>
    Effect.gen(function* () {
      resetStream();
      stream.bearerToken = "token-a";
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "stream-rotated",
        name: "Streamable",
        serverUrl: streamUrl,
        enabledBotIds: [botId],
        bearerToken: "token-a",
      });
      assert.strictEqual(added.state, "connected");

      stream.bearerToken = "token-b";
      const result = yield* service.callToolForBot({
        botId,
        serviceKey: "stream-rotated",
        toolName: "list_items",
      });
      assert.strictEqual(result.status, "unreachable");
      assert.include(result.text, "rejected its saved credentials");
      const listed = yield* service.listConnections({ botId });
      const connection = listed.connections.find((entry) => entry.id === added.id);
      assert.strictEqual(connection?.state, "unreachable");
      assert.strictEqual(
        connection?.lastError,
        "Authentication failed. Check the token or headers and refresh.",
      );
      assert.isFalse(stream.requests.some((request) => request.url.includes(".well-known")));
    }),
  );

  it.effect("refreshes tools, reconnects after an outage, and rotates a static token", () =>
    Effect.gen(function* () {
      resetStream();
      stream.bearerToken = "token-1";
      const service = yield* BotMcpConnectionsService;
      const credentials = yield* BotMcpCredentialStore;
      const added = yield* service.addConnection({
        serviceKey: "stream-refresh",
        name: "Streamable",
        serverUrl: streamUrl,
        enabledBotIds: [botId],
        bearerToken: "token-1",
      });
      assert.deepStrictEqual(
        added.tools.map((tool) => tool.name),
        ["list_items"],
      );

      stream.tools = [
        { name: "list_items", description: "List items" },
        { name: "create_item", description: "Create an item" },
      ];
      const refreshed = yield* service.refreshConnection({ connectionId: added.id });
      assert.strictEqual(refreshed.state, "connected");
      assert.strictEqual(refreshed.authMode, "bearer");
      assert.deepStrictEqual(
        refreshed.tools.map((tool) => tool.name),
        ["list_items", "create_item"],
      );

      stream.down = true;
      const outage = yield* service.refreshConnection({ connectionId: added.id });
      assert.strictEqual(outage.state, "unreachable");
      assert.isNotNull(outage.lastError);

      stream.down = false;
      stream.bearerToken = "token-2";
      const rotated = yield* service.refreshConnection({
        connectionId: added.id,
        bearerToken: "token-2",
      });
      assert.strictEqual(rotated.state, "connected");
      assert.strictEqual(rotated.authMode, "bearer");
      assert.strictEqual((yield* credentials.get(added.id))?.accessToken, "token-2");
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT * FROM bot_mcp_connections`;
      assert.isFalse(JSON.stringify(rows).includes("token-2"));

      const result = yield* service.callToolForBot({
        botId,
        serviceKey: "stream-refresh",
        toolName: "create_item",
      });
      assert.strictEqual(result.status, "ok");
    }),
  );

  it.effect("reports oauth auth mode for a discovered sign-in", () =>
    Effect.gen(function* () {
      resetStream();
      const service = yield* BotMcpConnectionsService;
      const added = yield* service.addConnection({
        serviceKey: "oauth-mode",
        name: "Notion",
        serverUrl,
      });
      assert.strictEqual(added.state, "needs_sign_in");
      assert.strictEqual(added.authMode, "oauth");
    }),
  );
});

describe("OAuth redirect URI normalization", () => {
  it("accepts HTTPS origins and loopback HTTP, and rejects anything else", () => {
    assert.strictEqual(
      normalizeBotOAuthRedirectUri("https://box.tail123.ts.net/bot/mcp/oauth/callback"),
      "https://box.tail123.ts.net/bot/mcp/oauth/callback",
    );
    assert.strictEqual(
      normalizeBotOAuthRedirectUri("  HTTPS://Bot.Example.com:8443/callback  "),
      "https://bot.example.com:8443/callback",
    );
    assert.strictEqual(
      normalizeBotOAuthRedirectUri("http://127.0.0.1:3773/bot/mcp/oauth/callback"),
      "http://127.0.0.1:3773/bot/mcp/oauth/callback",
    );
    assert.strictEqual(
      normalizeBotOAuthRedirectUri("http://localhost:3773/bot/mcp/oauth/callback"),
      "http://localhost:3773/bot/mcp/oauth/callback",
    );
    assert.strictEqual(
      normalizeBotOAuthRedirectUri("http://[::1]:3773/bot/mcp/oauth/callback"),
      "http://[::1]:3773/bot/mcp/oauth/callback",
    );
    for (const rejected of [
      "http://bot.example.com/bot/mcp/oauth/callback",
      "https://user:secret@bot.example.com/callback",
      "https://bot.example.com/callback?tenant=1",
      "https://bot.example.com/callback#fragment",
      "ftp://bot.example.com/callback",
      "not a url",
      "",
    ]) {
      assert.isNull(normalizeBotOAuthRedirectUri(rejected), rejected);
    }
  });

  it("only treats a bare origin as a public origin", () => {
    assert.strictEqual(
      normalizeBotOAuthPublicOrigin("https://box.tail123.ts.net"),
      "https://box.tail123.ts.net",
    );
    assert.strictEqual(
      normalizeBotOAuthPublicOrigin("https://box.tail123.ts.net/"),
      "https://box.tail123.ts.net",
    );
    assert.strictEqual(
      normalizeBotOAuthPublicOrigin("http://127.0.0.1:3773"),
      "http://127.0.0.1:3773",
    );
    assert.isNull(
      normalizeBotOAuthPublicOrigin("https://box.tail123.ts.net/bot/mcp/oauth/callback"),
    );
    assert.isNull(normalizeBotOAuthPublicOrigin("http://box.tail123.ts.net"));
  });
});

const additionalRedirectUris = [
  "http://127.0.0.1:3773/bot/mcp/oauth/callback",
  "https://box.tail123.ts.net/bot/mcp/oauth/callback",
  "http://127.0.0.1:3773/bot/mcp/oauth/callback",
  "http://evil.example.com/bot/mcp/oauth/callback",
  "https://box.tail123.ts.net/other/callback?tenant=1",
];
const multiRedirectLayer = connectionsLayer({
  redirectUri,
  additionalRedirectUris,
}).pipe(Layer.provideMerge(makeDependencies()));

it.layer(multiRedirectLayer)("BotMcpConnectionsService with additional redirect URIs", (it) => {
  it.effect(
    "registers every valid configured callback and keeps the flow bound to the primary",
    () =>
      Effect.gen(function* () {
        requests.length = 0;
        const service = yield* BotMcpConnectionsService;
        const added = yield* service.addConnection({
          serviceKey: "notion-multi",
          name: "Notion",
          serverUrl,
        });
        assert.strictEqual(added.state, "needs_sign_in");
        const registration = requests.find((request) => request.url === `${issuer}/register`);
        assert.isDefined(registration);
        const body = JSON.parse(registration?.body ?? "{}") as {
          redirect_uris: ReadonlyArray<string>;
        };
        assert.deepStrictEqual(body.redirect_uris, [
          redirectUri,
          "http://127.0.0.1:3773/bot/mcp/oauth/callback",
          "https://box.tail123.ts.net/bot/mcp/oauth/callback",
        ]);

        const card = yield* service.startSignIn({ connectionId: added.id, botId });
        const opened = yield* service.openSignIn({ cardId: card.id });
        const authorization = new URL(opened.url);
        assert.strictEqual(authorization.searchParams.get("redirect_uri"), redirectUri);
        const state = authorization.searchParams.get("state");
        const otherCallback = yield* Effect.result(
          service.finishSignIn({
            cardId: card.id,
            callbackUrl: `https://box.tail123.ts.net/bot/mcp/oauth/callback?code=code-1&state=${state}&iss=${encodeURIComponent(issuer)}`,
          }),
        );
        assert.isTrue(Result.isFailure(otherCallback));
        const finished = yield* service.finishSignIn({
          cardId: card.id,
          callbackUrl: `${redirectUri}?code=code-1&state=${state}&iss=${encodeURIComponent(issuer)}`,
        });
        assert.strictEqual(finished.state, "connected");
      }),
  );
});
