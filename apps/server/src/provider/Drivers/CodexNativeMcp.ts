import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import type { NativeMcpServer } from "@t3tools/provider-core/server/driver";
import * as Predicate from "effect/Predicate";

const stringRecord = (value: unknown): Record<string, string> =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter((entry): entry is [string, string] =>
          Predicate.isString(entry[1]),
        ),
      )
    : {};

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter(Predicate.isString) : [];

/** Variables Codex reads from its own environment, copied in so they keep working after import. */
const fromHost = (
  names: Iterable<string>,
  hostEnvironment: NodeJS.ProcessEnv,
): ProviderInstanceEnvironment =>
  [...new Set(names)].flatMap((name) => {
    const value = hostEnvironment[name];
    return value === undefined ? [] : [{ name, value, sensitive: true }];
  });

function codexServer(
  name: string,
  server: Record<string, unknown>,
  hostEnvironment: NodeJS.ProcessEnv,
): NativeMcpServer {
  if (Predicate.isString(server.command)) {
    const env = stringRecord(server.env);
    return {
      name,
      transport: {
        type: "stdio",
        command: server.command,
        args: strings(server.args),
        ...(Predicate.isString(server.cwd) ? { cwd: server.cwd } : {}),
      },
      environment: [
        ...fromHost(
          strings(server.env_vars).filter((variable) => !(variable in env)),
          hostEnvironment,
        ),
        ...Object.entries(env).map(([key, value]) => ({ name: key, value, sensitive: true })),
      ],
    };
  }
  if (Predicate.isString(server.url)) {
    const envHeaders = stringRecord(server.env_http_headers);
    const bearer = Predicate.isString(server.bearer_token_env_var)
      ? server.bearer_token_env_var
      : undefined;
    return {
      name,
      transport: {
        type: "http",
        url: server.url,
        headers: {
          ...stringRecord(server.http_headers),
          ...Object.fromEntries(
            Object.entries(envHeaders).map(([header, variable]) => [header, `\${${variable}}`]),
          ),
          ...(bearer === undefined ? {} : { Authorization: `Bearer \${${bearer}}` }),
        },
      },
      environment: fromHost(
        [...Object.values(envHeaders), ...(bearer === undefined ? [] : [bearer])],
        hostEnvironment,
      ),
    };
  }
  return { name, unsupported: "Its entry has neither a command nor a URL." };
}

/** The servers of a Codex `config/read` response, as T3 Code would run them. */
export function codexNativeMcpServers(
  mcpServers: unknown,
  hostEnvironment: NodeJS.ProcessEnv,
): ReadonlyArray<NativeMcpServer> {
  if (!Predicate.isObject(mcpServers)) return [];
  return Object.entries(mcpServers).flatMap(([name, server]): ReadonlyArray<NativeMcpServer> => {
    if (!Predicate.isObject(server)) return [];
    const entry = server as Record<string, unknown>;
    if (entry.enabled === false) return [];
    // Codex splits per-thread config keys on every dot, so T3 Code could not turn it off.
    if (name.includes(".")) {
      return [{ name, unsupported: "Its name has a dot, which Codex can't turn off per thread." }];
    }
    if (entry.headers_helper !== undefined || entry.http_headers_helper !== undefined) {
      return [{ name, unsupported: "Its headers come from a helper command." }];
    }
    return [codexServer(name, entry, hostEnvironment)];
  });
}
