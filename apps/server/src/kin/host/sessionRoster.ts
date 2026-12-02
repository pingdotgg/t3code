import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { McpProtocol } from "effect/ai";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type { KinCacheSessions } from "./cacheSessions.ts";

export const SavedRoster = Schema.Struct({
  url: Schema.String,
  sha: Schema.String,
  scope: Schema.Struct({
    environmentId: EnvironmentId,
    issuedAt: Schema.Number,
    requestNamespace: Schema.String,
    capabilities: Schema.Array(
      Schema.Literals([
        "preview",
        "orchestration",
        "worktree",
        "device",
        "pull-requests",
        "issues",
        "background-wait",
      ]),
    ),
    thread: Schema.Struct({
      threadId: ThreadId,
      providerSessionId: Schema.String,
      providerInstanceId: ProviderInstanceId,
    }),
    forge: Schema.optionalKey(Schema.Boolean),
  }),
});

export const storedRoster = (scope: McpThreadInvocationScope, url: string, sha: string) => ({
  url,
  sha,
  scope: {
    environmentId: scope.environmentId,
    issuedAt: scope.issuedAt,
    requestNamespace: scope.requestNamespace,
    capabilities: [...scope.capabilities],
    thread: scope.thread,
    ...(scope.forge === undefined ? {} : { forge: scope.forge }),
  },
});

export const savedScope = (
  saved: typeof SavedRoster.Type,
  settings: ServerSettings,
): McpThreadInvocationScope => ({
  ...saved.scope,
  capabilities: new Set(saved.scope.capabilities),
  client: undefined,
  agentFeedback: settings.agentFeedback.mode,
  linkedEnvironments: settings.linkedEnvironmentsEnabled,
  workflows: settings.workflowsEnabled,
});

export const verifyRoster = Effect.fn("KinSessionRoster.verify")(
  function* (
    cache: KinCacheSessions["Service"],
    saved: typeof SavedRoster.Type,
    settings: ServerSettings,
  ) {
    if (!URL.canParse(saved.url)) return null;
    const url = new URL(saved.url);
    if (
      url.protocol !== "http:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/kin/mcp" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
      return null;
    const lease = yield* cache.lease({ sha: saved.sha, scope: savedScope(saved, settings) });
    const protocolVersion = McpProtocol.v2026_07_28.protocolVersion;
    const request = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({
        Authorization: `Bearer ${lease.token}`,
        accept: "application/json, text/event-stream",
        "mcp-method": "tools/list",
        "mcp-protocol-version": protocolVersion,
      }),
      HttpClientRequest.bodyJson({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocolVersion,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
              name: "Kin roster check",
              version: "1",
            },
          },
        },
      }),
    );
    const response = yield* HttpClient.execute(request);
    yield* response.text;
    if (response.status !== 200) return null;
    const result = yield* Deferred.poll(lease.ready);
    return Option.isSome(result) && (yield* result.value) ? saved.sha : null;
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => null),
);
