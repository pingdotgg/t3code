import type { ThreadMcpCatalogEntry } from "@t3tools/contracts";
import { claudeMcpToolPrefix } from "@t3tools/shared/mcpApp";

function bytes(value: unknown): number {
  if (value == null) return 0;
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

export function mcpCall(
  server: string,
  tool: string,
  input: unknown,
  output: unknown,
  isError: boolean,
) {
  return { server, tool, isError, inputBytes: bytes(input), outputBytes: bytes(output) };
}

export function parseMcpName(name: string, servers: readonly string[]) {
  const claude = name.startsWith("mcp__");
  if (!claude && !name.includes(".")) return undefined;
  let matched: { server: string; tool: string } | undefined;
  for (const server of servers) {
    const prefix = claude ? claudeMcpToolPrefix(server) : server + ".";
    if (
      name.startsWith(prefix) &&
      name.length > prefix.length &&
      (!matched || matched.tool.length > name.length - prefix.length)
    ) {
      matched = { server, tool: name.slice(prefix.length) };
    }
  }
  if (matched) return matched;
  if (!/^[\w.-]+$/u.test(name)) return undefined;
  const parts = claude ? /^mcp__(.+?)__(.+)$/u.exec(name) : /^([^.]+)\.(.+)$/u.exec(name);
  return parts?.[1] && parts[2] ? { server: parts[1], tool: parts[2] } : undefined;
}

export function catalogEntry(
  name: string,
  status: ThreadMcpCatalogEntry["status"],
  tools:
    | number
    | readonly {
        readonly name: string;
        readonly description?: string | null;
        readonly inputSchema?: unknown;
      }[]
    | undefined,
  toolsFailed = false,
): ThreadMcpCatalogEntry {
  const definitions = toolsFailed || typeof tools === "number" ? undefined : tools;
  const definitionBytes = definitions?.every((tool) => tool.inputSchema != null)
    ? definitions.reduce(
        (total, { name, description, inputSchema }) =>
          total + bytes({ name, description, inputSchema }),
        0,
      )
    : null;
  return {
    name,
    status,
    toolCount: typeof tools === "number" ? tools : (definitions?.length ?? null),
    definitionBytes,
    estimatedDefinitionTokens: definitionBytes === null ? null : Math.ceil(definitionBytes / 4),
    discoveryError: toolsFailed ? "tools" : status === "failed" ? "startup" : null,
  };
}
