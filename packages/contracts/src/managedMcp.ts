import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceEnvironment } from "./providerInstance.ts";

// Tool names join the server id and the tool name; providers cap tool names at 64 characters.
export const ManagedMcpServerId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(24),
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
);
export type ManagedMcpServerId = typeof ManagedMcpServerId.Type;

export const ManagedMcpServerTransport = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("stdio"),
    command: TrimmedNonEmptyString,
    args: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
    cwd: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("http"),
    url: TrimmedNonEmptyString,
    /** `${NAME}` in a value reads the server's environment variable `NAME`. */
    headers: Schema.Record(Schema.String, Schema.String).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed({})),
    ),
  }),
]);
export type ManagedMcpServerTransport = typeof ManagedMcpServerTransport.Type;

/** An MCP server T3 Code connects to itself and offers to every provider through its own MCP. */
export const ManagedMcpServer = Schema.Struct({
  id: ManagedMcpServerId,
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  transport: ManagedMcpServerTransport,
  environment: ProviderInstanceEnvironment.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export type ManagedMcpServer = typeof ManagedMcpServer.Type;

export const ManagedMcpServers = Schema.Array(ManagedMcpServer).check(
  Schema.makeFilter(
    (servers: ReadonlyArray<{ readonly id: string }>) =>
      new Set(servers.map((server) => server.id)).size === servers.length ||
      "Managed MCP server ids must be unique.",
  ),
);
export type ManagedMcpServers = typeof ManagedMcpServers.Type;
