/** A service T4 connects with one sign-in. Settings lists them, and agents can offer one in a chat. */
export interface ConnectorService {
  readonly id: string;
  readonly name: string;
  /** What agents can reach once it is connected, in the words people ask for it. */
  readonly covers: string;
}

/** Built into T4, unlike the rest, which are MCP servers. */
export const GOOGLE_SERVICE = {
  id: "google",
  name: "Google",
  covers: "Gmail email, Calendar events, Drive files, Docs and Contacts",
} as const satisfies ConnectorService;

/** Remote MCP servers verified to support browser OAuth dynamic client registration. */
export const MCP_CONNECTOR_SERVICES = [
  {
    id: "linear",
    name: "Linear",
    url: "https://mcp.linear.app/mcp",
    covers: "issues, projects and cycles",
  },
  {
    id: "notion",
    name: "Notion",
    url: "https://mcp.notion.com/mcp",
    covers: "pages, databases and docs",
  },
  {
    id: "stripe",
    name: "Stripe",
    url: "https://mcp.stripe.com",
    covers: "customers, payments and subscriptions",
  },
  {
    id: "vercel",
    name: "Vercel",
    url: "https://mcp.vercel.com",
    covers: "projects, deployments and logs",
  },
  {
    id: "supabase",
    name: "Supabase",
    url: "https://mcp.supabase.com/mcp",
    covers: "databases, tables and Edge Functions",
  },
  {
    id: "atlassian",
    name: "Atlassian",
    url: "https://mcp.atlassian.com/v1/mcp",
    covers: "Jira issues and Confluence pages",
  },
  {
    id: "sentry",
    name: "Sentry",
    url: "https://mcp.sentry.dev/mcp",
    covers: "errors, traces and releases",
  },
  {
    id: "posthog",
    name: "PostHog",
    url: "https://mcp.posthog.com/mcp",
    covers: "product analytics and feature flags",
  },
  {
    id: "intercom",
    name: "Intercom",
    url: "https://mcp.intercom.com/mcp",
    covers: "conversations, contacts and help center",
  },
] as const satisfies ReadonlyArray<ConnectorService & { readonly url: string }>;

export type McpConnectorServiceId = (typeof MCP_CONNECTOR_SERVICES)[number]["id"];

export const CONNECTOR_SERVICES: ReadonlyArray<ConnectorService> = [
  GOOGLE_SERVICE,
  ...MCP_CONNECTOR_SERVICES,
];

export const normalizeConnectorUrl = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();

/** The services none of `sources` covers yet. */
export function unconnectedServices(
  sources: ReadonlyArray<
    { readonly _tag: "google" } | { readonly _tag: "mcp"; readonly url: string }
  >,
): ReadonlyArray<ConnectorService> {
  const urls = new Set(
    sources.flatMap((source) => (source._tag === "mcp" ? [normalizeConnectorUrl(source.url)] : [])),
  );
  return [
    ...(sources.some((source) => source._tag === "google") ? [] : [GOOGLE_SERVICE]),
    ...MCP_CONNECTOR_SERVICES.filter((service) => !urls.has(normalizeConnectorUrl(service.url))),
  ];
}
