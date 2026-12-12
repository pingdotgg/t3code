import { msg } from "gt-react";

import { draftOf, type McpServerDraft } from "./mcpServerForm.logic";

/**
 * A connector a club adds in a click: its MCP address with `<placeholders>` the user fills in,
 * and whether its sign-in needs a client the user registered with the vendor first.
 */
export interface McpConnectorPreset {
  readonly name: string;
  readonly product: string;
  readonly description: string;
  readonly setup: string;
  readonly url: string;
  readonly registeredClient: boolean;
  readonly issuer?: string;
}

export const MCP_CONNECTOR_PRESETS: ReadonlyArray<McpConnectorPreset> = [
  {
    name: "jump",
    product: "Jump",
    description: msg("Your club's ticketing and fan data in Jump."),
    setup: msg("Replace <jump-mcp-host> with your Jump MCP address, then sign in."),
    url: "https://<jump-mcp-host>/mcp",
    registeredClient: false,
  },
  {
    name: "snowflake",
    product: "Snowflake",
    description: msg("Query your warehouse through a Snowflake-managed MCP server."),
    setup: msg(
      "Fill in your account and the database, schema and name of your MCP server object. Snowflake signs in with the client ID of an OAuth security integration.",
    ),
    url: "https://<account>.snowflakecomputing.com/api/v2/databases/<database>/schemas/<schema>/mcp-servers/<server>",
    registeredClient: true,
  },
  {
    name: "dynamics",
    product: "Dynamics 365",
    description: msg("Accounts, contacts, opportunities and tasks from Dataverse."),
    setup: msg(
      "Fill in your org, then the client ID of a Microsoft Entra app with Dataverse permissions and your tenant ID in the issuer.",
    ),
    url: "https://<org>.crm.dynamics.com/api/mcp",
    registeredClient: true,
    issuer: "https://login.microsoftonline.com/<tenant-id>/v2.0",
  },
  {
    name: "salesforce",
    product: "Salesforce",
    description: msg("Records and actions from a Salesforce hosted MCP server."),
    setup: msg(
      "Fill in the server name, then the consumer key of an External Client App with the mcp_api scope and JWT access tokens on.",
    ),
    url: "https://api.salesforce.com/platform/mcp/v1/<server>",
    registeredClient: true,
  },
];

export function presetDraft(preset: McpConnectorPreset): McpServerDraft {
  const draft = draftOf(preset.name, { type: "http", url: preset.url, headers: [] });
  return {
    ...draft,
    oauth: { ...draft.oauth, manual: preset.registeredClient, issuer: preset.issuer ?? "" },
  };
}
