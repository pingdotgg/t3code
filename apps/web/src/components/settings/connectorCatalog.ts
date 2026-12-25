import type { Connector } from "@t3tools/contracts/connectors";
import {
  type GOOGLE_SERVICE,
  MCP_CONNECTOR_SERVICES,
  type McpConnectorServiceId,
  normalizeConnectorUrl,
} from "@t3tools/shared/connectorServices";
import { msg, type Msg } from "gt-react";

export type ConnectorBrandId = (typeof GOOGLE_SERVICE)["id"] | McpConnectorServiceId;

export interface McpConnectorPreset {
  readonly id: McpConnectorServiceId;
  readonly name: string;
  readonly url: string;
  readonly description: string | Msg;
}

const MCP_BRAND_HOST_SUFFIXES: ReadonlyArray<readonly [McpConnectorServiceId, string]> = [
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

const DESCRIPTIONS: Readonly<Record<McpConnectorServiceId, string | Msg>> = {
  linear: msg("Issues, projects, and cycles"),
  notion: msg("Pages, databases, and docs"),
  stripe: msg("Customers, payments, and subscriptions"),
  vercel: msg("Projects, deployments, and logs"),
  supabase: msg("Databases, tables, and Edge Functions"),
  atlassian: msg("Jira issues and Confluence pages"),
  sentry: msg("Errors, traces, and releases"),
  posthog: msg("Product analytics and feature flags"),
  intercom: msg("Conversations, contacts, and help center"),
};

export const MCP_CONNECTOR_PRESETS: ReadonlyArray<McpConnectorPreset> = MCP_CONNECTOR_SERVICES.map(
  ({ id, name, url }) => ({ id, name, url, description: DESCRIPTIONS[id] }),
);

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
