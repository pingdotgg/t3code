import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { NativeMcpServer } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;

const stringRecord = (value: unknown): Record<string, string> =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter((entry): entry is [string, string] =>
          Predicate.isString(entry[1]),
        ),
      )
    : {};

const hasPlaceholder = (values: ReadonlyArray<string>) =>
  values.some((value) => new RegExp(PLACEHOLDER.source).test(value));

function claudeServer(
  name: string,
  server: unknown,
  hostEnvironment: NodeJS.ProcessEnv,
): NativeMcpServer {
  if (!Predicate.isObject(server)) return { name, unsupported: "Its entry could not be read." };
  const entry = server as Record<string, unknown>;
  const type = entry.type ?? "stdio";
  if (type === "stdio" && Predicate.isString(entry.command)) {
    const args = Array.isArray(entry.args) ? entry.args.filter(Predicate.isString) : [];
    const env = stringRecord(entry.env);
    if (hasPlaceholder([entry.command, ...args, ...Object.values(env)])) {
      return { name, unsupported: "It reads ${VAR} placeholders that only Claude Code expands." };
    }
    return {
      name,
      transport: { type: "stdio", command: entry.command, args },
      // Values are often API keys; keep them in the secret store.
      environment: Object.entries(env).map(([key, value]) => ({
        name: key,
        value,
        sensitive: true,
      })),
    };
  }
  if (type === "http" && Predicate.isString(entry.url)) {
    if (entry.headersHelper !== undefined) {
      return { name, unsupported: "Its headers come from a helper command." };
    }
    if (entry.oauth !== undefined) return { name, unsupported: "It signs in with OAuth." };
    const headers = stringRecord(entry.headers);
    if (hasPlaceholder([entry.url])) {
      return { name, unsupported: "Its URL reads ${VAR} placeholders." };
    }
    // T3 Code expands header placeholders from the server's own list, so copy the values in.
    const referenced = new Set(
      Object.values(headers).flatMap((value) =>
        [...value.matchAll(PLACEHOLDER)].map((match) => match[1]!),
      ),
    );
    return {
      name,
      transport: {
        type: "http",
        url: entry.url,
        headers: Object.fromEntries(
          Object.entries(headers).map(([key, value]) => [
            key,
            value.replace(PLACEHOLDER, (_match, variable: string) => `\${${variable}}`),
          ]),
        ),
      },
      environment: [...referenced].flatMap((variable) => {
        const value = hostEnvironment[variable];
        return value === undefined ? [] : [{ name: variable, value, sensitive: true }];
      }),
    };
  }
  if (type === "sse") return { name, unsupported: "T3 Code can't relay SSE servers yet." };
  return { name, unsupported: `T3 Code can't relay "${String(type)}" servers.` };
}

/**
 * The user-scope servers in `.claude.json`. Project and local servers are listed as skipped:
 * replacing Claude's MCP turns them off too, since Claude can only drop its MCP config whole.
 */
export function claudeNativeMcpServers(
  config: unknown,
  hostEnvironment: NodeJS.ProcessEnv,
): ReadonlyArray<NativeMcpServer> {
  if (!Predicate.isObject(config)) return [];
  const { mcpServers, projects } = config as Record<string, unknown>;
  const user = Predicate.isObject(mcpServers)
    ? Object.entries(mcpServers).map(([name, server]) =>
        claudeServer(name, server, hostEnvironment),
      )
    : [];
  const projectOnly = Predicate.isObject(projects)
    ? Object.values(projects).flatMap((project) =>
        Predicate.isObject(project) && Predicate.isObject(Reflect.get(project, "mcpServers"))
          ? Object.keys(Reflect.get(project, "mcpServers") as object)
          : [],
      )
    : [];
  return [
    ...user,
    ...[...new Set(projectOnly)].map((name) => ({
      name,
      unsupported:
        "It is registered for one project, so T3 Code doesn't import it. Claude sessions in T3 Code no longer load it.",
    })),
  ];
}

export const readClaudeNativeMcpServers = Effect.fn("readClaudeNativeMcpServers")(function* (
  instanceId: ProviderInstanceId,
  accountConfigPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const failed = (detail: string) => (cause: unknown) =>
    new ProviderDriverError({ driver: CLAUDE_DRIVER, instanceId, detail, cause });
  const contents = yield* fileSystem.readFileString(accountConfigPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
    Effect.mapError(failed(`Could not read ${accountConfigPath}.`)),
  );
  const parsed = yield* decodeJson(contents).pipe(
    Effect.mapError(failed(`${accountConfigPath} is not valid JSON.`)),
  );
  return claudeNativeMcpServers(parsed, environment);
});
