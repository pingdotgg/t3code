import type { McpServerTransport, McpServerVariable, ResolvedMcpServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";

// `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's.
export const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const serverValues = (server: ResolvedMcpServer): ReadonlyArray<string> =>
  server.transport.type === "stdio"
    ? [
        server.transport.command,
        ...server.transport.args,
        ...server.transport.env.map((v) => v.value),
      ]
    : [
        server.transport.url,
        ...server.transport.headers.map((v) => v.value),
        ...(server.transport.oauth === undefined
          ? []
          : [server.transport.oauth.clientId, server.transport.oauth.clientSecret?.value ?? ""]),
      ];

/** The environment variables the servers name, each once. */
export function environmentReferenceNames(servers: ReadonlyArray<ResolvedMcpServer>) {
  const names = new Set<string>();
  for (const server of servers) {
    for (const value of serverValues(server)) {
      for (const match of value.matchAll(REFERENCE)) names.add(match[1]!);
    }
  }
  return [...names];
}

/**
 * The servers with each reference replaced by its variable's value. A server naming a variable
 * that isn't set, with no default, is left out: it would start without its credential.
 */
export function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: (name: string) => string | undefined,
): { readonly servers: ReadonlyArray<ResolvedMcpServer>; readonly missing: ReadonlyArray<string> } {
  const missing: string[] = [];
  const expanded = servers.flatMap((server): ReadonlyArray<ResolvedMcpServer> => {
    const unset = new Set<string>();
    const expand = (value: string) =>
      value.replace(REFERENCE, (_match, name: string, fallback: string | undefined) => {
        const variable = lookup(name);
        // As in a shell, a default also stands in for an empty variable.
        if (fallback !== undefined)
          return variable === undefined || variable === "" ? fallback : variable;
        if (variable === undefined) unset.add(name);
        return variable ?? "";
      });
    const variables = (list: ReadonlyArray<McpServerVariable>) =>
      list.map((variable) => ({ ...variable, value: expand(variable.value) }));
    const transport =
      server.transport.type === "stdio"
        ? {
            ...server.transport,
            command: expand(server.transport.command),
            args: server.transport.args.map(expand),
            env: variables(server.transport.env),
          }
        : {
            ...server.transport,
            url: expand(server.transport.url),
            headers: variables(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    ...server.transport.oauth,
                    clientId: expand(server.transport.oauth.clientId),
                    ...(server.transport.oauth.clientSecret === undefined
                      ? {}
                      : {
                          clientSecret: {
                            ...server.transport.oauth.clientSecret,
                            value: expand(server.transport.oauth.clientSecret.value),
                          },
                        }),
                  },
                }),
          };
    if (unset.size > 0) {
      missing.push(...[...unset].map((name) => `${server.name} ${name}`));
      return [];
    }
    return [{ ...server, transport }];
  });
  return { servers: expanded, missing };
}

/**
 * Expands `${NAME}` references for `servers` from `HostProcess.Environment` and login-shell
 * variables, returning both the fully expanded subset (`servers`, `missing`) and a 1:1 list (`all`)
 * that leaves entries with unset variables unexpanded.
 */
export const expandServerTransports = Effect.fn("mcpEnvironmentReferences.expandServerTransports")(
  function* (
    servers: ReadonlyArray<ResolvedMcpServer>,
    spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]> = Option.none(),
  ) {
    const names = environmentReferenceNames(servers);
    if (names.length === 0) {
      return { servers, missing: [] as ReadonlyArray<string>, all: servers };
    }
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> =
      unset.length === 0 || Option.isNone(spawner)
        ? {}
        : yield* readLoginShellVariables(unset).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            Effect.orElseSucceed(() => ({})),
          );
    const lookup = (name: string) => environment[name] ?? shell[name];
    const expanded: Array<ResolvedMcpServer> = [];
    const missing: Array<string> = [];
    const all: Array<ResolvedMcpServer> = [];
    for (const server of servers) {
      const result = expandEnvironmentReferences([server], lookup);
      const next = result.servers[0];
      if (next !== undefined) {
        expanded.push(next);
        all.push(next);
      } else {
        missing.push(...result.missing);
        all.push(server);
      }
    }
    return { servers: expanded, missing, all };
  },
);

/** Expands `${NAME}` references on one server transport, returning it when HTTP and fully set. */
export const expandServerTransport = Effect.fn("mcpEnvironmentReferences.expandServerTransport")(
  function* (
    name: string,
    transport: McpServerTransport,
    spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]> = Option.none(),
  ) {
    const { servers, missing } = yield* expandServerTransports([{ name, transport }], spawner);
    const [ready] = servers;
    return {
      ready: ready !== undefined && ready.transport.type === "http" ? ready : undefined,
      missing,
    };
  },
);
