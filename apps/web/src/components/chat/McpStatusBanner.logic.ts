import type { OrchestrationV2ProviderMcpStatus } from "@t3tools/contracts/orchestrationV2";
import type { useGT } from "gt-react";

export interface McpStatusNotices {
  readonly t3: { readonly title: string; readonly description: string } | null;
  readonly userServers: { readonly title: string; readonly description: string } | null;
}

export function mcpStatusNotices(
  status: OrchestrationV2ProviderMcpStatus | null,
  productName: string,
  gt: ReturnType<typeof useGT>,
): McpStatusNotices {
  const t3 = status?.t3;
  const failed = status?.failedUserServers ?? [];
  const t3Cause = {
    failed: gt`The agent started without them.`,
    timeout: gt`They did not connect in time.`,
    disconnected: gt`The connection dropped during this session.`,
  } as const;
  return {
    t3:
      t3 === undefined || t3.outcome === "attached"
        ? null
        : {
            title: gt`This agent can't use ${{ productName }} tools right now (tasks, delegation)`,
            description: gt`${{ cause: t3Cause[t3.outcome] }} Reconnect starts a fresh session on your next message; the conversation is kept.`,
          },
    userServers:
      failed.length === 0
        ? null
        : {
            title:
              failed.length === 1
                ? gt`MCP server "${{ name: failed[0] }}" is not available`
                : gt`MCP servers ${{
                    names: failed.map((name) => `"${name}"`).join(", "),
                  }} are not available`,
            description: gt`The agent continues without its tools. Check the server in your agent's MCP settings.`,
          },
  };
}
