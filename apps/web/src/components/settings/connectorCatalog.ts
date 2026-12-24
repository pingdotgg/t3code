import type { Connector } from "@t3tools/contracts/connectors";
import { msg, type Msg } from "gt-react";

export type McpConnectorPresetId =
  | "linear"
  | "notion"
  | "stripe"
  | "vercel"
  | "supabase"
  | "atlassian"
  | "sentry"
  | "posthog"
  | "intercom";

export type ConnectorBrandId = "google" | McpConnectorPresetId;

export interface McpConnectorPreset {
  readonly id: McpConnectorPresetId;
  readonly name: string;
  readonly url: string;
  readonly description: string | Msg;
}

const MCP_BRAND_HOST_SUFFIXES: ReadonlyArray<readonly [McpConnectorPresetId, string]> = [
  ["linear", "linear.app"],
  ["notion", "notion.com"],
  ["stripe", "stripe.com"],
  ["vercel", "vercel.com"],
  ["supabase", "supabase.com"],
  ["atlassian", "atlassian.com"],
  ["sentry", "sentry.dev"],
  ["sentry", "sentry.io"],
  ["posthog", "posthog.com"],
  ["intercom", "intercom.com"],
  ["intercom", "intercom.io"],
];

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

export function resolveConnectorBrand(connector: Connector): ConnectorBrandId | null {
  if (connector.source._tag === "google") return "google";
  const normalizedUrl = normalizeConnectorUrl(connector.source.url);
  const presetMatch = MCP_CONNECTOR_PRESETS.find(
    (preset) => normalizeConnectorUrl(preset.url) === normalizedUrl,
  );
  if (presetMatch) return presetMatch.id;
  try {
    const host = new URL(connector.source.url).hostname.toLowerCase();
    for (const [brand, suffix] of MCP_BRAND_HOST_SUFFIXES) {
      if (host === suffix || host.endsWith(`.${suffix}`)) return brand;
    }
  } catch {
    // Malformed URL falls back to the generic connector mark.
  }
  return null;
}
