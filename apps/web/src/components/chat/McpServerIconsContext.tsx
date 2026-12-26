import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { createContext, type ReactNode, use } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

const McpServerIconsCtx = createContext<ReadonlyMap<string, ToolActivityIcon>>(new Map());

/**
 * The environment's MCP server icons, fetched once for a whole transcript. Tool rows carry only
 * their server's name, so no row stores or resends an icon.
 */
export function McpServerIconsProvider({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  // Most environments have no servers, so they never ask.
  const hasServers = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (settings) => Object.keys(settings?.mcpServers ?? {}).length > 0,
  );
  const icons = useEnvironmentQuery(
    hasServers ? serverEnvironment.mcpServerIcons({ environmentId, input: {} }) : null,
    useMessages(),
  ).data?.icons;
  const byName = new Map(
    Object.entries(icons ?? {}).map(([name, logoUrl]) => [
      name.toLowerCase(),
      { _tag: "themed-logo" as const, logoUrl },
    ]),
  );
  return <McpServerIconsCtx value={byName}>{children}</McpServerIconsCtx>;
}

/**
 * The icon T3 found for the MCP server a tool call came from, when T3 serves that server.
 * `sourceKey` is the call's `toolSource.key`, such as `mcp:axiom`.
 */
export function useMcpServerIcon(sourceKey: string | undefined): ToolActivityIcon | undefined {
  const icons = use(McpServerIconsCtx);
  return sourceKey?.startsWith("mcp:") ? icons.get(sourceKey.slice(4)) : undefined;
}
