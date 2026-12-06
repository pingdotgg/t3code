/**
 * The engine's MCP endpoint (`<appUrl>/mcp`) as the environment MCP server `context-agent`, so
 * Claude and Codex threads get its tools. The token the app keeps in its storage folder goes to
 * T3's secret store as a sensitive header, and never to a log.
 *
 * @module provider-context-agent/server/engineMcpServer
 */
import type { McpHttpTransport, McpServerName } from "@t3tools/contracts";
import type {
  ProviderMcpServer,
  ProviderMcpServerResult,
} from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { normalizeAppUrl } from "./status.ts";

/** The server's name in T3's settings; agents see its tools as `mcp__context-agent__…`. */
export const ENGINE_MCP_SERVER_NAME: McpServerName = "context-agent";

/** The app's storage folder in the home folder, when `CONTEXT_AGENT_HOME` doesn't name one. */
const DEFAULT_STORAGE_FOLDER = ".context-generactive-agent";

/** The host names the endpoint answers to; it refuses every other `Host`. */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** 32 random bytes as 64 lowercase hex characters, as the app writes it. */
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/**
 * `<appUrl>/mcp` when the app answers on this machine. The endpoint answers no other host name,
 * and the token belongs to this machine's app, so it is never sent anywhere else.
 */
export const engineMcpUrl = (appUrl: string): Option.Option<string> => {
  const url = normalizeAppUrl(appUrl);
  return URL.canParse(url) && LOOPBACK_HOSTNAMES.has(new URL(url).hostname)
    ? Option.some(`${url}/mcp`)
    : Option.none();
};

/** `<storage>/mcp-token`; the storage folder is `CONTEXT_AGENT_HOME`, as for the app. */
export const engineMcpTokenFile = Effect.fn("ContextAgent.engineMcpTokenFile")(function* (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly home: string;
}) {
  const path = yield* Path.Path;
  const storage =
    input.environment.CONTEXT_AGENT_HOME ?? path.join(input.home, DEFAULT_STORAGE_FOLDER);
  return path.join(storage, "mcp-token");
});

/** The token the file holds, if it holds one. */
const readEngineMcpToken = Effect.fn("ContextAgent.readEngineMcpToken")(function* (
  tokenFile: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(tokenFile).pipe(Effect.option);
  return Option.filter(
    Option.map(text, (value) => value.trim()),
    (token) => TOKEN_PATTERN.test(token),
  );
});

/** The endpoint as an HTTP server. The header is sensitive, so T3 keeps its value as a secret. */
export const engineMcpTransport = (input: {
  readonly url: string;
  readonly token: string;
}): McpHttpTransport => ({
  type: "http",
  url: input.url,
  headers: [{ name: "Authorization", value: `Bearer ${input.token}`, sensitive: true }],
});

const logResult = (result: ProviderMcpServerResult) =>
  result === "unchanged"
    ? Effect.void
    : result === "userChanged" || result === "userRemoved"
      ? Effect.logDebug("context-agent left its MCP server as the user set it", {
          server: ENGINE_MCP_SERVER_NAME,
          result,
        })
      : Effect.logInfo(`context-agent MCP server ${result}`, { server: ENGINE_MCP_SERVER_NAME });

/**
 * Brings the engine's MCP server in line with the provider: kept at the app's endpoint and token
 * while the provider is on and the app answers on this machine, released otherwise. A token file
 * that is missing leaves the server as it is: the app makes one when it starts, and until then a
 * running app still takes the token it started with.
 */
export const syncEngineMcpServer = Effect.fn("ContextAgent.syncEngineMcpServer")(
  function* (input: {
    readonly server: ProviderMcpServer;
    readonly enabled: boolean;
    readonly appUrl: string;
    readonly tokenFile: string;
  }) {
    const url = engineMcpUrl(input.appUrl);
    if (!input.enabled || Option.isNone(url)) {
      return yield* logResult(yield* input.server.release);
    }
    const token = yield* readEngineMcpToken(input.tokenFile);
    if (Option.isNone(token)) return;
    yield* logResult(
      yield* input.server.keep(engineMcpTransport({ url: url.value, token: token.value })),
    );
  },
  // The error names the settings operation only; its cause could carry the header it was writing.
  Effect.catch((error) =>
    Effect.logWarning("context-agent could not update its MCP server", {
      server: ENGINE_MCP_SERVER_NAME,
      operation: error.operation,
    }),
  ),
);
