import type { McpServerTransport } from "@t3tools/contracts";
import { msg } from "gt-react";

export type McpCatalogSection = "featured" | "popular";

export interface McpCatalogEntry {
  /** The name it is saved under in T3's MCP settings. */
  readonly name: string;
  readonly brand: string;
  /** `msg()` string. */
  readonly description: string;
  /** Tile color; the tile shows the brand's first letter. */
  readonly color: string;
  readonly section: McpCatalogSection;
  /** Words in a project's name or path that make this server a recommendation. */
  readonly keywords: ReadonlyArray<string>;
  readonly transport: McpServerTransport;
}

const http = (url: string): McpServerTransport => ({ type: "http", url, headers: [] });
const npx = (args: ReadonlyArray<string>, env: ReadonlyArray<string> = []): McpServerTransport => ({
  type: "stdio",
  command: "npx",
  args: ["-y", ...args],
  env: env.map((name) => ({ name, value: "", sensitive: true })),
});

/** Well-known MCP servers. Adding one opens T3's own add-server form with these values. */
export const MCP_CATALOG: ReadonlyArray<McpCatalogEntry> = [
  {
    name: "cloudflare",
    brand: "Cloudflare",
    description: msg("Manage Workers, zones, and edge configuration"),
    color: "#f38020",
    section: "featured",
    keywords: ["cloudflare", "worker", "wrangler"],
    transport: http("https://bindings.mcp.cloudflare.com/mcp"),
  },
  {
    name: "sentry",
    brand: "Sentry",
    description: msg("Investigate errors, traces, and affected releases"),
    color: "#362d59",
    section: "featured",
    keywords: ["sentry"],
    transport: http("https://mcp.sentry.dev/mcp"),
  },
  {
    name: "firecrawl",
    brand: "Firecrawl",
    description: msg("Search, scrape, crawl, and interact with the live web"),
    color: "#fa5d19",
    section: "featured",
    keywords: ["firecrawl", "scrape", "crawler"],
    transport: npx(["firecrawl-mcp"], ["FIRECRAWL_API_KEY"]),
  },
  {
    name: "vercel",
    brand: "Vercel",
    description: msg("Inspect projects, deployments, and build failures"),
    color: "#000000",
    section: "featured",
    keywords: ["vercel", "next", "nextjs", "web", "site"],
    transport: http("https://mcp.vercel.com"),
  },
  {
    name: "github",
    brand: "GitHub",
    description: msg("Read repositories, issues, pull requests, and Actions runs"),
    color: "#24292f",
    section: "featured",
    keywords: ["github", "git"],
    transport: http("https://api.githubcopilot.com/mcp/"),
  },
  {
    name: "linear",
    brand: "Linear",
    description: msg("Find, create, and update issues and projects"),
    color: "#5e6ad2",
    section: "featured",
    keywords: ["linear"],
    transport: http("https://mcp.linear.app/mcp"),
  },
  {
    name: "posthog",
    brand: "PostHog",
    description: msg("Query product analytics, feature flags, and experiments"),
    color: "#1d4aff",
    section: "popular",
    keywords: ["posthog", "analytics"],
    transport: http("https://mcp.posthog.com/mcp"),
  },
  {
    name: "playwright",
    brand: "Playwright",
    description: msg("Drive a real browser to test and debug pages"),
    color: "#2ead33",
    section: "popular",
    keywords: ["playwright", "e2e", "web", "frontend", "ui"],
    transport: npx(["@playwright/mcp@latest"]),
  },
  {
    name: "context7",
    brand: "Context7",
    description: msg("Pull current library docs and examples into the prompt"),
    color: "#0f766e",
    section: "popular",
    keywords: ["docs", "sdk", "lib", "library"],
    transport: http("https://mcp.context7.com/mcp"),
  },
  {
    name: "supabase",
    brand: "Supabase",
    description: msg("Manage tables, migrations, and edge functions"),
    color: "#3ecf8e",
    section: "popular",
    keywords: ["supabase", "postgres", "db", "database"],
    transport: http("https://mcp.supabase.com/mcp"),
  },
  {
    name: "neon",
    brand: "Neon",
    description: msg("Create branches and run queries on serverless Postgres"),
    color: "#00e599",
    section: "popular",
    keywords: ["neon", "postgres", "db"],
    transport: http("https://mcp.neon.tech/mcp"),
  },
  {
    name: "notion",
    brand: "Notion",
    description: msg("Search and edit pages, databases, and docs"),
    color: "#191919",
    section: "popular",
    keywords: ["notion", "docs", "wiki"],
    transport: http("https://mcp.notion.com/mcp"),
  },
  {
    name: "stripe",
    brand: "Stripe",
    description: msg("Look up customers, payments, and subscriptions"),
    color: "#635bff",
    section: "popular",
    keywords: ["stripe", "billing", "payments", "checkout"],
    transport: http("https://mcp.stripe.com"),
  },
  {
    name: "figma",
    brand: "Figma",
    description: msg("Read designs, components, and variables for implementation"),
    color: "#a259ff",
    section: "popular",
    keywords: ["figma", "design", "ui"],
    transport: http("https://mcp.figma.com/mcp"),
  },
  {
    name: "chrome-devtools",
    brand: "Chrome DevTools",
    description: msg("Inspect network, console, and performance in Chrome"),
    color: "#1a73e8",
    section: "popular",
    keywords: ["chrome", "browser", "frontend", "perf"],
    transport: npx(["chrome-devtools-mcp@latest"]),
  },
  {
    name: "hugging-face",
    brand: "Hugging Face",
    description: msg("Search models, datasets, and Spaces"),
    color: "#ffb000",
    section: "popular",
    keywords: ["ml", "model", "ai", "huggingface"],
    transport: http("https://huggingface.co/mcp"),
  },
];
