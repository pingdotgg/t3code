import type { Connector } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

export interface McpConnectorPreset {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly description: string | Msg;
}

/** Remote MCP servers verified to support browser OAuth dynamic client registration. */
export const MCP_CONNECTOR_PRESETS: ReadonlyArray<McpConnectorPreset> = [
  {
    id: "linear",
    name: "Linear",
    url: "https://mcp.linear.app/mcp",
    description: msg("Issues, projects, and cycles"),
  },
  {
    id: "notion",
    name: "Notion",
    url: "https://mcp.notion.com/mcp",
    description: msg("Pages, databases, and docs"),
  },
  {
    id: "stripe",
    name: "Stripe",
    url: "https://mcp.stripe.com",
    description: msg("Customers, payments, and subscriptions"),
  },
  {
    id: "vercel",
    name: "Vercel",
    url: "https://mcp.vercel.com",
    description: msg("Projects, deployments, and logs"),
  },
  {
    id: "supabase",
    name: "Supabase",
    url: "https://mcp.supabase.com/mcp",
    description: msg("Databases, tables, and Edge Functions"),
  },
  {
    id: "atlassian",
    name: "Atlassian",
    url: "https://mcp.atlassian.com/v1/mcp",
    description: msg("Jira issues and Confluence pages"),
  },
  {
    id: "sentry",
    name: "Sentry",
    url: "https://mcp.sentry.dev/mcp",
    description: msg("Errors, traces, and releases"),
  },
  {
    id: "posthog",
    name: "PostHog",
    url: "https://mcp.posthog.com/mcp",
    description: msg("Product analytics and feature flags"),
  },
  {
    id: "intercom",
    name: "Intercom",
    url: "https://mcp.intercom.com/mcp",
    description: msg("Conversations, contacts, and help center"),
  },
];

export function normalizeConnectorUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

export function findMatchingPresetConnector(
  preset: McpConnectorPreset,
  connectors: ReadonlyArray<Connector>,
): Connector | undefined {
  const target = normalizeConnectorUrl(preset.url);
  return connectors.find(
    (connector) =>
      connector.source._tag === "mcp" && normalizeConnectorUrl(connector.source.url) === target,
  );
}
