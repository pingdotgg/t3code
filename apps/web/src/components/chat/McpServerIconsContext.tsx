import type { EnvironmentId, ToolActivityIcon } from "@t3tools/contracts";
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
  // A Labs feature: without the gateway, no client asks for icons at all.
  const gatewayOn = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (settings) => settings?.mcpGatewayEnabled === true,
  );
  const icons = useEnvironmentQuery(
    gatewayOn ? serverEnvironment.mcpServerIcons({ environmentId, input: {} }) : null,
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
