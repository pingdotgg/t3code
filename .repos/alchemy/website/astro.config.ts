import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mdx from "@astrojs/mdx";
import react from "@astrojs/react";
import sitemap from "@astrojs/sitemap";
import starlight from "@astrojs/starlight";
import type { StarlightPlugin } from "@astrojs/starlight/types";
import tailwindcss from "@tailwindcss/vite";
import type { AstroIntegration } from "astro";
import { defineConfig } from "astro/config";
import starlightBlog from "starlight-blog";
import { JSDOC_COPY_STYLE } from "../scripts/jsdoc-blocks.ts";
import { buildOutputChecks, noindexPaths } from "./plugins/build-output.ts";
import { jsdocCopyHandler, jsdocMarkdownStyle } from "./plugins/jsdoc-copy.ts";
import {
  copyEditor,
  markdownBlocks,
  markdownFiles,
  type MarkdownFilesOptions,
} from "./src/copy-editor/index.ts";
import providersSidebar from "./src/generated/providers-sidebar.json" with { type: "json" };
import { rewriteReferenceLinks } from "./src/reference-links.ts";

/**
 * Every provider has a docs hub: its reference tree renders inside the
 * hub's "API Reference" group and its reference URLs belong to the hub tab
 * (see docs-tabs.ts). The Reference tab is a directory — its sidebar is
 * just the list of providers, each linking to its hub.
 */
function providersSidebarEntry() {
  return {
    label: "Reference",
    collapsed: false,
    items: [
      { label: "AWS", link: "/aws" },
      { label: "GCP", link: "/gcp" },
      { label: "Cloudflare", link: "/cloudflare" },
      { label: "Hetzner", link: "/hetzner" },
      { label: "Fly", link: "/fly" },
      { label: "Railway", link: "/railway" },
      { label: "DigitalOcean", link: "/digitalocean" },
      { label: "PlanetScale", link: "/planetscale" },
      { label: "Neon", link: "/neon" },
      { label: "Turso", link: "/turso" },
      { label: "Convex", link: "/convex" },
      { label: "E2B", link: "/e2b" },
      { label: "Daytona", link: "/daytona" },
      { label: "Modal", link: "/modal" },
      { label: "Archil", link: "/archil" },
      { label: "Boat", link: "/boat" },
      { label: "AI", link: "/ai" },
      { label: "Prisma", link: "/prisma" },
      { label: "Better Auth", link: "/better-auth" },
      { label: "Axiom", link: "/axiom" },
      { label: "GitHub", link: "/github" },
      { label: "Stripe", link: "/stripe" },
      { label: "Docker", link: "/docker" },
      { label: "Kubernetes", link: "/kubernetes" },
      { label: "Rivet", link: "/rivet" },
      { label: "Effect Cluster", link: "/cluster" },
      { label: "SQL", link: "/sql" },
      { label: "Command", link: "/command" },
      { label: "ACME", link: "/acme" },
      { label: "Domain", link: "/domain" },
    ],
  };
}

/**
 * A cloud hub's "API Reference" section: that provider's slice of the generated
 * alphabetical list of reference pages below Guides.
 * A hub that fronts several provider namespaces (e.g. SQL + Drizzle) passes
 * them all and gets one merged API Reference group.
 *
 * @param {...string} providers Provider labels / directory names (e.g. "Cloudflare")
 */
function providerResourcesEntry(...providers: string[]) {
  const entryItems = (provider: string) => {
    const group = providersSidebar.find((p) => p.label === provider);
    if (group) return group.items;
    return [{ autogenerate: { directory: `providers/${provider}`, collapsed: true } }];
  };
  // A single provider's tree is inlined; a multi-namespace hub nests each
  // provider under its own subgroup so same-named resources (SQL.D1 vs
  // Drizzle.D1) stay distinguishable.
  const items =
    providers.length === 1
      ? entryItems(providers[0])
      : providers.map((provider) => ({
          label: provider,
          collapsed: true,
          items: entryItems(provider),
        }));
  return { label: "API Reference", collapsed: false, items };
}

function sortFrontendItems(items: readonly { label: string; link: string }[]) {
  return items.toSorted((a, b) => {
    const overviewOrder = Number(b.label === "Overview") - Number(a.label === "Overview");
    return overviewOrder || a.label.localeCompare(b.label, "en", { sensitivity: "base" });
  });
}

type ReferenceItem =
  | { label: string; link: string }
  | { label: string; items: readonly ReferenceItem[] };

function providerApiReferenceEntry(...providers: string[]) {
  const flatten = (
    items: readonly ReferenceItem[],
    prefix: readonly string[],
  ): { label: string; link: string }[] =>
    items.flatMap((item) => {
      if ("items" in item) {
        // Generated category and service groups can share a name.
        return flatten(item.items, prefix.at(-1) === item.label ? prefix : [...prefix, item.label]);
      }
      return [{ label: [...prefix, item.label].join("."), link: item.link }];
    });

  return {
    label: "API Reference",
    collapsed: false,
    items: providers.flatMap((provider) =>
      flatten(
        providersSidebar.find((group) => group.label === provider)?.items ?? [],
        providers.length > 1 ? [provider] : [],
      ),
    ),
  };
}

/**
 * Copies `src/content/docs/**\/*.{md,mdx}` into the build output dir, preserving
 * the directory layout but normalizing extensions to `.md`. This lets the worker
 * serve raw markdown for clients (e.g. coding agents) that prefer it.
 */
/**
 * Dev only: in-browser copy editing (`contenteditable`) is on for the home
 * page. Every other page (docs, reference, compare) only gets it when the dev
 * server is launched with `ALCHEMY_DOCS_EDIT=1`. Builds never ship the editor.
 */
const docsEditing = process.env.ALCHEMY_DOCS_EDIT === "1";
const copyEditablePage = (pathname: string) => docsEditing || pathname === "/";

/**
 * Dev only, with `ALCHEMY_DOCS_EDIT=1`: hand-written docs (`.md`/`.mdx`) are
 * editable in the browser. Generated reference pages are edited through their
 * JSDoc instead, and blog posts aren't editable (in-place editing breaks
 * selecting and copying text).
 */
const markdownCopy: MarkdownFilesOptions = {
  root: fileURLToPath(new URL(".", import.meta.url)),
  exclude: /\/src\/content\/docs\/(providers|blog)\//,
  style: JSDOC_COPY_STYLE,
};

function markdownCopyEditing(): AstroIntegration {
  return {
    name: "markdown-copy-editing",
    hooks: {
      "astro:config:setup": ({ command, config }) => {
        if (command !== "dev" || !docsEditing) return;
        const processor = config.markdown.processor as
          | { name: string; options?: { mdastPlugins?: unknown[] } }
          | undefined;
        if (processor?.name !== "satteri" || !processor.options?.mdastPlugins) {
          return;
        }
        processor.options.mdastPlugins.unshift(markdownBlocks(markdownCopy));
      },
    },
  };
}

function copyMarkdownSources(): AstroIntegration {
  return {
    name: "copy-markdown-sources",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        const outDir = fileURLToPath(dir);

        /**
         * @param {string} srcDir
         * @param {{ lowercase?: boolean }} [opts]
         * @param {string} [relTo]
         */
        async function walk(
          srcDir: string,
          opts: { lowercase?: boolean } = {},
          relTo: string = srcDir,
        ) {
          let entries;
          try {
            entries = await fs.readdir(srcDir, { withFileTypes: true });
          } catch {
            return;
          }
          // Fan the copies out — thousands of tiny files; serial awaits
          // dominate the hook's runtime otherwise.
          await Promise.all(
            entries.map(async (entry) => {
              const full = path.join(srcDir, entry.name);
              if (entry.isDirectory()) return walk(full, opts, relTo);
              if (!entry.isFile()) return;
              const ext = path.extname(entry.name).toLowerCase();
              if (ext !== ".md" && ext !== ".mdx") return;
              let rel = path.relative(relTo, full);
              rel = rel.slice(0, rel.length - ext.length) + ".md";
              // Starlight lowercases doc URLs (e.g. CamelCase source
              // `providers/AWS/S3/Bucket.md` is served at `/providers/aws/s3/bucket`),
              // so the raw-markdown copy must live at the lowercased path or the
              // worker's `/providers/aws/s3/bucket.md` lookup 404s into HTML.
              if (opts.lowercase) rel = rel.toLowerCase();
              const target = path.join(outDir, rel);
              await fs.mkdir(path.dirname(target), { recursive: true });
              await fs.writeFile(target, rewriteReferenceLinks(await fs.readFile(full, "utf8")));
            }),
          );
        }

        // Docs (Starlight content collection) — preserves nested layout under
        // /content/docs/ → /<path>.md, lowercased to match Starlight's URLs.
        await walk(fileURLToPath(new URL("./src/content/docs/", import.meta.url)), {
          lowercase: true,
        });
        // Marketing pages (top-level Astro pages) — exposes /<page>.md so
        // agents can fetch raw MDX via the worker's content negotiation. Astro
        // page routing preserves case, so don't lowercase these.
        await walk(fileURLToPath(new URL("./src/pages/", import.meta.url)));
      },
    },
  };
}

/**
 * Registered after starlight-blog so it replaces the blog's MarkdownContent
 * override (which ours wraps) instead of tripping its conflict warning.
 */
function markdownContentOverride(): StarlightPlugin {
  return {
    name: "markdown-content-override",
    hooks: {
      "config:setup": ({ config, updateConfig }) => {
        updateConfig({
          components: {
            ...config.components,
            MarkdownContent: "./src/components/starlight/MarkdownContent.astro",
          },
        });
      },
    },
  };
}

export default defineConfig({
  site: "https://alchemy.run",
  redirects: {
    "/infrastructure-as-effects": "/what-is-alchemy",
    "/cli/login": "/cli/profile",
    "/drizzle": "/sql",
    "/drizzle/migrations": "/sql/drizzle/migrations",
    "/better-auth/database-layers": "/better-auth/databases",
    "/better-auth/migrations": "/better-auth/guides/migrations",
    "/better-auth/upgrading": "/better-auth/upgrades/from-1-6-to-1-7",
    // The Birthday Week post was published as beta.82, then re-released as beta.83.
    "/blog/2026-10-12-beta-82": "/blog/2026-10-12-beta-83",
    // Get started was folded into the overview and the tutorial.
    "/domain/getting-started": "/domain/tutorial/part-1",
    "/domain/stories": "/domain/testing-models",
    "/domain/sagas": "/domain/saga",
    "/domain/external-systems": "/domain/external-system",
  },
  prefetch: true,
  devToolbar: { enabled: false },
  trailingSlash: "ignore",
  integrations: [
    markdownCopyEditing(),
    react(),
    copyMarkdownSources(),
    buildOutputChecks(),
    sitemap({
      filter: (page) =>
        !page.endsWith(".html") &&
        !page.endsWith(".md") &&
        !page.endsWith(".mdx") &&
        // Anything rendered with a `noindex` robots meta: `/auth/*`, and the
        // example-less API reference stubs (see `collectNoindexPages`).
        !noindexPaths.has(new URL(page).pathname) &&
        // starlight-blog's paginated listings (`/blog/2/`, …) — thin pages
        // that only repeat post excerpts; the posts themselves are listed.
        !/\/blog\/\d+\/?$/.test(page),
    }),
    starlight({
      title: "Alchemy",
      favicon: "/favicon.svg",
      customCss: ["./src/styles/global.css", "./src/styles/custom.css"],
      components: {
        ThemeProvider: "./src/components/ThemeProvider.astro",
        ThemeSelect: "./src/components/starlight/ThemeSelect.astro",
        Header: "./src/components/starlight/Header.astro",
        Head: "./src/components/starlight/Head.astro",
        Sidebar: "./src/components/starlight/Sidebar.astro",
      },
      prerender: true,
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/alchemy-run/alchemy",
        },
        {
          icon: "discord",
          label: "Discord",
          href: "/discord",
        },
      ],
      editLink: {
        baseUrl: "https://github.com/alchemy-run/alchemy/edit/main/website",
      },
      // One top-level group per docs tab (see src/docs-tabs.ts). The
      // docs-tabs-sidebar middleware swaps in the active tab's group, so
      // the rendered sidebar only ever navigates within the current tab.
      sidebar: [
        {
          label: "Core",
          items: [
            { label: "Getting started", link: "/getting-started" },
            { label: "What is Alchemy?", link: "/what-is-alchemy" },
            {
              label: "Infrastructure as Code",
              items: [
                { label: "Stacks", link: "/infrastructure-as-code/stack" },
                {
                  label: "Resources",
                  link: "/infrastructure-as-code/resource",
                },
                { label: "Actions", link: "/infrastructure-as-code/action" },
                {
                  label: "Inputs & Outputs",
                  link: "/infrastructure-as-code/outputs",
                },
                {
                  label: "References",
                  link: "/infrastructure-as-code/references",
                },
                {
                  label: "Resource Lifecycle",
                  link: "/infrastructure-as-code/resource-lifecycle",
                },
                {
                  label: "Renaming Resources",
                  link: "/infrastructure-as-code/renaming",
                },
                {
                  label: "Providers",
                  link: "/infrastructure-as-code/provider",
                },
                {
                  label: "Custom Provider",
                  link: "/infrastructure-as-code/custom-provider",
                },
                {
                  label: "Local Provider",
                  link: "/infrastructure-as-code/local-provider",
                },
                {
                  label: "DNS Adapters",
                  link: "/infrastructure-as-code/dns-adapters",
                },
                {
                  label: "Provider Contributions",
                  link: "/infrastructure-as-code/contributions",
                },
              ],
            },
            {
              label: "Infrastructure as Effects",
              items: [
                {
                  label: "Runtime",
                  link: "/infrastructure-as-effects/runtime",
                },
                {
                  label: "Bindings",
                  link: "/infrastructure-as-effects/binding",
                },
                {
                  label: "Identity Federation",
                  link: "/infrastructure-as-effects/identity-federation",
                },
                { label: "Layers", link: "/infrastructure-as-effects/layers" },
                {
                  label: "Event Sources",
                  link: "/infrastructure-as-effects/event-sources",
                },
                {
                  label: "Sinks",
                  link: "/infrastructure-as-effects/sinks",
                },
                { label: "Phases", link: "/infrastructure-as-effects/phases" },
                {
                  label: "Circular Bindings",
                  link: "/infrastructure-as-effects/circular-bindings",
                },
                {
                  label: "Telemetry",
                  link: "/infrastructure-as-effects/telemetry",
                },
                {
                  label: "Custom Runtime",
                  link: "/infrastructure-as-effects/custom-runtime",
                },
              ],
            },
            {
              label: "APIs",
              items: [
                {
                  label: "Overview",
                  link: "/apis",
                },
                {
                  label: "Schemaless RPC",
                  link: "/apis/schemaless",
                },
                {
                  label: "Effect RPC",
                  link: "/apis/effect-rpc",
                },
                {
                  label: "Effect HTTP",
                  link: "/apis/effect-http",
                },
              ],
            },
            {
              label: "Environments",
              items: [
                { label: "Stages", link: "/environments/stages" },
                { label: "Profiles", link: "/environments/profiles" },
                {
                  label: "Auth Providers",
                  link: "/environments/auth-providers",
                },
                {
                  label: "Custom Auth Provider",
                  link: "/environments/custom-auth-provider",
                },
                { label: "Secrets & Config", link: "/environments/secrets" },
                {
                  label: "Secret providers",
                  link: "/environments/secret-providers",
                },
                { label: "Doppler", link: "/environments/doppler" },
                { label: "Infisical", link: "/environments/infisical" },
                { label: "1Password", link: "/environments/1password" },
                {
                  label: "Local development",
                  link: "/environments/local-development",
                },
                { label: "Worktrees", link: "/environments/worktrees" },
                { label: "CI", link: "/environments/ci" },
              ],
            },
            {
              label: "State Store",
              items: [
                { label: "State Store", link: "/state-store" },
                {
                  label: "Custom State Store",
                  link: "/state-store/custom-state-store",
                },
              ],
            },
            {
              label: "Project structure",
              items: [
                {
                  label: "File layout",
                  link: "/project-structure/file-layout",
                },
                { label: "Monorepo", link: "/project-structure/monorepo" },
                {
                  label: "Single Stack",
                  link: "/project-structure/monorepo-single-stack",
                },
                {
                  label: "Multiple Stacks",
                  link: "/project-structure/monorepo-multi-stack",
                },
              ],
            },
            {
              label: "Testing & observability",
              items: [
                { label: "Testing", link: "/testing" },
                {
                  label: "Testing a Stack",
                  link: "/testing/testing-a-stack",
                },
                {
                  label: "Testing Providers",
                  link: "/testing/testing-providers",
                },
                { label: "Test harness", link: "/testing/test-harness" },
                { label: "Observability", link: "/testing/observability" },
              ],
            },
          ],
        },
        {
          label: "CLI",
          items: [
            { label: "Overview", link: "/cli" },
            { label: "Programmatic API", link: "/cli/api" },
            {
              label: "Deploy",
              items: [
                { label: "deploy", link: "/cli/deploy" },
                { label: "plan", link: "/cli/plan" },
                { label: "destroy", link: "/cli/destroy" },
                { label: "drift", link: "/cli/drift" },
                { label: "nuke", link: "/cli/nuke" },
                {
                  label: "Adopting Resources",
                  link: "/cli/adopting-resources",
                },
              ],
            },
            {
              label: "Develop",
              items: [
                { label: "dev", link: "/cli/dev" },
                { label: "logs", link: "/cli/logs" },
              ],
            },
            {
              label: "Auth",
              items: [{ label: "profile", link: "/cli/profile" }],
            },
            {
              label: "State",
              items: [
                { label: "state", link: "/cli/state" },
                {
                  label: "Inspecting State",
                  link: "/cli/inspecting-state",
                },
              ],
            },
            {
              label: "Providers",
              items: [
                { label: "aws", link: "/cli/aws" },
                { label: "cloudflare", link: "/cli/cloudflare" },
              ],
            },
            { label: "Migrating from v1", link: "/migrating-from-v1" },
          ],
        },
        {
          label: "Cloudflare",
          items: [
            { label: "Overview", link: "/cloudflare" },
            { label: "What is Cloudflare?", link: "/cloudflare/what-is-cloudflare" },
            { label: "Setup", link: "/cloudflare/setup" },
            {
              label: "Local development",
              link: "/cloudflare/local-development",
            },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "cloudflare/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Accounts and API tokens", link: "/cloudflare/accounts-and-tokens" },
                {
                  label: "Secrets & env",
                  link: "/cloudflare/security/secrets-env",
                },
                {
                  label: "Secrets Store",
                  link: "/cloudflare/security/secrets-store",
                },
                { label: "Access", link: "/cloudflare/security/access" },
              ],
            },
            {
              label: "Workers",
              items: [
                { label: "Workers", link: "/cloudflare/compute/workers" },
                { label: "Code updates", link: "/cloudflare/compute/code-updates" },
                {
                  label: "Gradual deployments",
                  link: "/cloudflare/compute/gradual-deployments",
                },
                { label: "Previews", link: "/cloudflare/compute/previews" },
                { label: "Python Workers", link: "/cloudflare/compute/python-workers" },
                { label: "Workers Cache", link: "/cloudflare/compute/cache" },
                { label: "TCP connections", link: "/cloudflare/compute/tcp" },
                { label: "Rate limiting", link: "/cloudflare/compute/rate-limiting" },
                { label: "Browser rendering", link: "/cloudflare/compute/browser-rendering" },
                { label: "Worker Loader", link: "/cloudflare/compute/worker-loader" },
                {
                  label: "Workers for Platforms",
                  link: "/cloudflare/compute/workers-for-platforms",
                },
              ],
            },
            {
              label: "Durable Objects",
              items: [
                { label: "Durable Objects", link: "/cloudflare/compute/durable-objects" },
                {
                  label: "Cross-worker DOs",
                  link: "/cloudflare/compute/cross-worker-durable-object",
                },
                { label: "WebSockets", link: "/cloudflare/compute/hibernatable-websockets" },
              ],
            },
            {
              label: "Workflows",
              items: [
                { label: "Workflows", link: "/cloudflare/compute/workflows" },
                { label: "Add a Workflow", link: "/cloudflare/compute/add-a-workflow" },
                { label: "Effect workflows", link: "/cloudflare/compute/effect-workflows" },
              ],
            },
            {
              label: "Containers",
              items: [
                { label: "Containers", link: "/cloudflare/compute/containers" },
                { label: "Run a Container", link: "/cloudflare/compute/run-a-container" },
                {
                  label: "Container lifecycle",
                  link: "/cloudflare/compute/container-lifecycle",
                },
              ],
            },
            {
              label: "Storage & databases",
              items: [
                { label: "D1", link: "/cloudflare/data/d1" },
                { label: "KV", link: "/cloudflare/data/kv" },
                { label: "R2", link: "/cloudflare/data/r2" },
                {
                  label: "R2 presigned URLs",
                  link: "/cloudflare/data/r2-presigned-urls",
                },
                { label: "Hyperdrive", link: "/cloudflare/data/hyperdrive" },
                {
                  label: "Private database (Workers VPC)",
                  link: "/cloudflare/data/hyperdrive-private-database",
                },
                { label: "Drizzle ORM", link: "/cloudflare/data/drizzle" },
                { label: "Prisma ORM", link: "/cloudflare/data/prisma" },
                { label: "Drizzle on D1", link: "/cloudflare/data/d1-drizzle" },
                {
                  label: "Shared database",
                  link: "/cloudflare/data/shared-database",
                },
                {
                  label: "Branch from a shared database",
                  link: "/cloudflare/data/branch-from-shared-database",
                },
                { label: "Artifacts", link: "/cloudflare/data/artifacts" },
                { label: "Pipelines", link: "/cloudflare/data/pipelines" },
                { label: "Iceberg tables", link: "/cloudflare/data/iceberg-tables" },
              ],
            },
            {
              label: "Messaging & events",
              items: [
                { label: "Queues", link: "/cloudflare/messaging/queues" },
                { label: "K2 streams", link: "/cloudflare/messaging/k2" },
                { label: "Cron triggers", link: "/cloudflare/messaging/cron" },
                {
                  label: "GitHub events",
                  link: "/cloudflare/messaging/github-events",
                },
              ],
            },
            {
              label: "Networking & edge",
              items: [
                {
                  label: "Domains & DNS",
                  link: "/cloudflare/networking/domains",
                },
                {
                  label: "Custom domains & routes",
                  link: "/cloudflare/networking/custom-domains",
                },
                {
                  label: "Federated APIs",
                  link: "/cloudflare/networking/federated-apis",
                },
                { label: "Tunnel", link: "/cloudflare/networking/tunnel" },
                { label: "Turnstile", link: "/cloudflare/security/turnstile" },
              ],
            },
            {
              label: "Observability",
              items: [
                {
                  label: "Native tracing",
                  link: "/cloudflare/observability/workers-tracing",
                },
                {
                  label: "Axiom telemetry",
                  link: "/cloudflare/observability/axiom-observability",
                },
                {
                  label: "Analytics Engine",
                  link: "/cloudflare/observability/analytics-engine",
                },
              ],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                {
                  label: "Overview",
                  link: "/cloudflare/frontend/frontends",
                },
                { label: "Astro", link: "/cloudflare/frontend/astro" },
                { label: "Foldkit", link: "/cloudflare/frontend/foldkit" },
                { label: "Effect UI", link: "/cloudflare/frontend/effect-ui" },
                {
                  label: "Full-stack RPC + Drizzle",
                  link: "/cloudflare/frontend/full-stack-tanstack-rpc-drizzle",
                },
                { label: "Next.js", link: "/cloudflare/frontend/nextjs" },
                { label: "Nuxt", link: "/cloudflare/frontend/nuxt" },
                { label: "Octane", link: "/cloudflare/frontend/octane" },
                {
                  label: "React Router",
                  link: "/cloudflare/frontend/react-router",
                },
                { label: "React SPA", link: "/cloudflare/frontend/vite-spa" },
                {
                  label: "SolidStart",
                  link: "/cloudflare/frontend/solidstart",
                },
                {
                  label: "Static sites",
                  link: "/cloudflare/frontend/static-site",
                },
                {
                  label: "SvelteKit",
                  link: "/cloudflare/frontend/sveltekit",
                },
                {
                  label: "TanStack Start",
                  link: "/cloudflare/frontend/tanstack-start",
                },
                { label: "Vite", link: "/cloudflare/frontend/vite" },
                { label: "Vinext", link: "/cloudflare/frontend/vinext" },
                { label: "Vue", link: "/cloudflare/frontend/vue" },
                { label: "Waku", link: "/cloudflare/frontend/waku" },
              ]),
            },
            {
              label: "APIs",
              items: [
                {
                  label: "Schemaless RPC",
                  link: "/cloudflare/apis/schemaless-rpc",
                },
                { label: "Effect RPC", link: "/cloudflare/apis/effect-rpc" },
                {
                  label: "Effect HTTP",
                  link: "/cloudflare/apis/effect-http-api",
                },
              ],
            },
            {
              label: "AI",
              items: [
                { label: "Workers AI", link: "/cloudflare/ai/workers-ai" },
                { label: "AI Gateway", link: "/cloudflare/ai/ai-gateway" },
                {
                  label: "AI Search (AutoRAG)",
                  link: "/cloudflare/ai/ai-search",
                },
                { label: "Effect AI", link: "/cloudflare/ai/effect-ai" },
                { label: "Vectorize", link: "/cloudflare/ai/vectorize" },
              ],
            },
            {
              label: "Email",
              items: [
                { label: "Email", link: "/cloudflare/email" },
                {
                  label: "Send & receive email",
                  link: "/cloudflare/email/send-and-receive",
                },
              ],
            },
            providerResourcesEntry("Cloudflare"),
          ],
        },
        {
          label: "AWS",
          items: [
            { label: "Overview", link: "/aws" },
            { label: "What is AWS?", link: "/aws/what-is-aws" },
            { label: "Setup", link: "/aws/setup" },
            { label: "Local development", link: "/aws/local-development" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "aws/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Accounts and regions", link: "/aws/accounts-and-regions" },
                { label: "IAM and bindings", link: "/aws/iam" },
                { label: "Secrets & env", link: "/aws/security/secrets-env" },
                { label: "Federated identity", link: "/aws/security/federated-identity" },
              ],
            },
            {
              label: "Compute",
              items: [
                {
                  label: "Choosing a runtime",
                  link: "/aws/compute/choosing-a-runtime",
                },
                { label: "Lambda", link: "/aws/compute/lambda" },
                { label: "Lambda Web Functions", link: "/aws/compute/web-functions" },
                { label: "Effect workflows", link: "/aws/compute/effect-workflows" },
                { label: "ECS", link: "/aws/compute/ecs" },
                { label: "ECS Sandboxes", link: "/aws/compute/ecs-sandboxes" },
                { label: "EKS", link: "/aws/compute/eks" },
                { label: "EC2", link: "/aws/compute/ec2" },
                { label: "HyperPod", link: "/aws/compute/hyperpod" },
                { label: "Lambda MicroVMs", link: "/aws/compute/microvms" },
                { label: "Nitro Sandboxes", link: "/aws/compute/nitro-sandboxes" },
              ],
            },
            {
              label: "Storage & databases",
              items: [
                { label: "S3", link: "/aws/data/s3" },
                { label: "DynamoDB", link: "/aws/data/dynamodb" },
                { label: "RDS & Aurora", link: "/aws/data/rds" },
                { label: "Drizzle + Aurora", link: "/aws/data/drizzle-aurora" },
                { label: "Drizzle + DSQL", link: "/aws/data/drizzle-dsql" },
              ],
            },
            {
              label: "Messaging & events",
              items: [
                { label: "SQS", link: "/aws/messaging/sqs" },
                { label: "SNS", link: "/aws/messaging/sns" },
                { label: "Kinesis", link: "/aws/messaging/kinesis" },
                {
                  label: "EventBridge & Scheduler",
                  link: "/aws/messaging/eventbridge",
                },
                {
                  label: "DynamoDB Streams",
                  link: "/aws/messaging/dynamodb-streams",
                },
                { label: "S3 events", link: "/aws/messaging/s3-events" },
              ],
            },
            {
              label: "Networking & edge",
              items: [
                { label: "VPC & networking", link: "/aws/networking" },
                {
                  label: "Custom domains",
                  link: "/aws/networking/custom-domains",
                },
              ],
            },
            {
              label: "Observability",
              items: [{ label: "CloudWatch", link: "/aws/observability/cloudwatch" }],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                {
                  label: "Overview",
                  link: "/aws/frontend/websites",
                },
                { label: "Astro", link: "/aws/frontend/astro" },
                { label: "Foldkit", link: "/aws/frontend/foldkit" },
                { label: "Effect UI", link: "/aws/frontend/effect-ui" },
                {
                  label: "Full-stack RPC + Drizzle",
                  link: "/aws/frontend/full-stack-tanstack-rpc-drizzle",
                },
                { label: "Next.js", link: "/aws/frontend/nextjs" },
                { label: "Vinext", link: "/aws/frontend/vinext" },
                { label: "Nuxt", link: "/aws/frontend/nuxt" },
                { label: "Octane", link: "/aws/frontend/octane" },
                {
                  label: "React Router",
                  link: "/aws/frontend/react-router",
                },
                { label: "React SPA", link: "/aws/frontend/vite-spa" },
                {
                  label: "SolidStart",
                  link: "/aws/frontend/solidstart",
                },
                {
                  label: "Static sites",
                  link: "/aws/frontend/static-site",
                },
                {
                  label: "SvelteKit",
                  link: "/aws/frontend/sveltekit",
                },
                {
                  label: "TanStack Start",
                  link: "/aws/frontend/tanstack-start",
                },
                { label: "Vite", link: "/aws/frontend/vite" },
                { label: "Vue", link: "/aws/frontend/vue" },
                { label: "Waku", link: "/aws/frontend/waku" },
              ]),
            },
            {
              label: "APIs",
              items: [
                {
                  label: "Schemaless RPC",
                  link: "/aws/apis/schemaless-rpc",
                },
                { label: "Effect RPC", link: "/aws/apis/effect-rpc" },
                {
                  label: "Effect HTTP",
                  link: "/aws/apis/effect-http-api",
                },
                { label: "API Gateway", link: "/aws/apis/api-gateway" },
              ],
            },
            {
              label: "AI",
              items: [{ label: "Bedrock & Effect AI", link: "/aws/ai/bedrock" }],
            },
            {
              label: "Email",
              items: [
                {
                  label: "Sending & managing email",
                  link: "/aws/email/sending",
                },
                {
                  label: "Receiving inbound email",
                  link: "/aws/email/receiving",
                },
              ],
            },
            providerResourcesEntry("AWS"),
          ],
        },
        {
          label: "GCP",
          items: [
            { label: "Overview", link: "/gcp" },
            { label: "What is GCP?", link: "/gcp/what-is-gcp" },
            { label: "Setup", link: "/gcp/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "gcp/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Projects and regions", link: "/gcp/projects-and-regions" },
                { label: "IAM & bindings", link: "/gcp/security/iam" },
                { label: "Secret Manager & KMS", link: "/gcp/security/secrets-kms" },
                { label: "Federated identity", link: "/gcp/security/federated-identity" },
              ],
            },
            {
              label: "Compute",
              items: [
                {
                  label: "Choosing a runtime",
                  link: "/gcp/compute/choosing-a-runtime",
                },
                { label: "Cloud Run", link: "/gcp/compute/cloud-run" },
                { label: "Cloud Run sidecars", link: "/gcp/compute/sidecars" },
                { label: "Cloud Run jobs", link: "/gcp/compute/jobs" },
                { label: "Worker pools", link: "/gcp/compute/worker-pools" },
                { label: "Cloud Functions", link: "/gcp/compute/cloud-functions" },
                { label: "GKE", link: "/gcp/compute/gke" },
              ],
            },
            {
              label: "Storage & databases",
              items: [
                { label: "Firestore", link: "/gcp/data/firestore" },
                { label: "Cloud Storage", link: "/gcp/data/storage" },
                { label: "Cloud SQL", link: "/gcp/data/cloud-sql" },
                { label: "BigQuery", link: "/gcp/data/bigquery" },
                { label: "Memorystore", link: "/gcp/data/memorystore" },
              ],
            },
            {
              label: "Messaging & events",
              items: [
                { label: "Pub/Sub", link: "/gcp/messaging/pubsub" },
                { label: "Cloud Scheduler", link: "/gcp/messaging/scheduler" },
                { label: "Storage events", link: "/gcp/messaging/storage-events" },
                { label: "Eventarc", link: "/gcp/messaging/eventarc" },
              ],
            },
            {
              label: "Networking",
              items: [
                { label: "VPC & private networking", link: "/gcp/networking/vpc" },
                { label: "Private services", link: "/gcp/networking/private-services" },
              ],
            },
            {
              label: "Observability",
              items: [{ label: "Logging & Monitoring", link: "/gcp/observability/monitoring" }],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                { label: "Overview", link: "/gcp/frontend/websites" },
                { label: "Astro", link: "/gcp/frontend/astro" },
                { label: "Foldkit", link: "/gcp/frontend/foldkit" },
                { label: "Effect UI", link: "/gcp/frontend/effect-ui" },
                { label: "Next.js", link: "/gcp/frontend/nextjs" },
                { label: "Nuxt", link: "/gcp/frontend/nuxt" },
                { label: "Octane", link: "/gcp/frontend/octane" },
                { label: "React Router", link: "/gcp/frontend/react-router" },
                { label: "React SPA", link: "/gcp/frontend/vite-spa" },
                { label: "SolidStart", link: "/gcp/frontend/solidstart" },
                { label: "Static sites", link: "/gcp/frontend/static-site" },
                { label: "SvelteKit", link: "/gcp/frontend/sveltekit" },
                { label: "TanStack Start", link: "/gcp/frontend/tanstack-start" },
                { label: "Vinext", link: "/gcp/frontend/vinext" },
                { label: "Vite", link: "/gcp/frontend/vite" },
                { label: "Vocs", link: "/gcp/frontend/vocs" },
                { label: "Vue", link: "/gcp/frontend/vue" },
                { label: "Waku", link: "/gcp/frontend/waku" },
              ]),
            },
            {
              label: "APIs",
              items: [
                { label: "Effect HTTP", link: "/gcp/apis/effect-http-api" },
                { label: "Effect RPC", link: "/gcp/apis/effect-rpc" },
              ],
            },
            {
              label: "AI",
              items: [{ label: "Vertex AI", link: "/gcp/ai/vertex-ai" }],
            },
            providerResourcesEntry("GCP"),
          ],
        },
        {
          label: "Hetzner",
          items: [
            { label: "Overview", link: "/hetzner" },
            { label: "What is Hetzner?", link: "/hetzner/what-is-hetzner" },
            { label: "Setup", link: "/hetzner/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "hetzner/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Projects, tokens & SSH keys", link: "/hetzner/projects-and-tokens" },
              ],
            },
            {
              label: "Compute",
              items: [
                { label: "Servers", link: "/hetzner/compute/servers" },
                { label: "Services", link: "/hetzner/compute/services" },
              ],
            },
            {
              label: "Storage",
              items: [
                { label: "Volumes", link: "/hetzner/data/volumes" },
                {
                  label: "Drizzle + Postgres",
                  link: "/hetzner/data/drizzle-postgres",
                },
              ],
            },
            {
              label: "Networking",
              items: [
                { label: "Networking", link: "/hetzner/networking" },
                { label: "DNS", link: "/hetzner/networking/dns" },
              ],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                {
                  label: "Overview",
                  link: "/hetzner/frontend/websites",
                },
                { label: "Astro", link: "/hetzner/frontend/astro" },
                { label: "Foldkit", link: "/hetzner/frontend/foldkit" },
                { label: "Effect UI", link: "/hetzner/frontend/effect-ui" },
                { label: "Next.js", link: "/hetzner/frontend/nextjs" },
                { label: "Vinext", link: "/hetzner/frontend/vinext" },
                { label: "Nuxt", link: "/hetzner/frontend/nuxt" },
                { label: "Octane", link: "/hetzner/frontend/octane" },
                {
                  label: "React Router",
                  link: "/hetzner/frontend/react-router",
                },
                {
                  label: "SolidStart",
                  link: "/hetzner/frontend/solidstart",
                },
                {
                  label: "Static sites",
                  link: "/hetzner/frontend/static-site",
                },
                {
                  label: "SvelteKit",
                  link: "/hetzner/frontend/sveltekit",
                },
                {
                  label: "TanStack Start",
                  link: "/hetzner/frontend/tanstack-start",
                },
                { label: "Vite", link: "/hetzner/frontend/vite" },
                { label: "Vocs", link: "/hetzner/frontend/vocs" },
                { label: "Waku", link: "/hetzner/frontend/waku" },
              ]),
            },
            providerResourcesEntry("Hetzner"),
          ],
        },
        {
          label: "Fly",
          items: [
            { label: "Overview", link: "/fly" },
            { label: "What is Fly?", link: "/fly/what-is-fly" },
            { label: "Setup", link: "/fly/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "fly/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Organizations and tokens", link: "/fly/organizations-and-tokens" },
                { label: "Secrets", link: "/fly/data/secrets" },
                { label: "Federated identity", link: "/fly/federated-identity" },
              ],
            },
            {
              label: "Compute",
              items: [
                { label: "Apps", link: "/fly/compute/apps" },
                { label: "Machines", link: "/fly/compute/machines" },
                { label: "Services", link: "/fly/compute/services" },
                {
                  label: "Blue/green deployments",
                  link: "/fly/compute/deployments",
                },
                { label: "Sprites", link: "/fly/compute/sprites" },
                { label: "Regions", link: "/fly/compute/regions" },
              ],
            },
            {
              label: "Networking",
              items: [
                { label: "Connect Services", link: "/fly/compute/connecting-services" },
                { label: "IPs & certificates", link: "/fly/networking" },
              ],
            },
            {
              label: "Data",
              items: [
                { label: "Volumes", link: "/fly/data/volumes" },
                { label: "Postgres", link: "/fly/data/postgres" },
                {
                  label: "Drizzle + Postgres",
                  link: "/fly/data/drizzle-postgres",
                },
                { label: "Redis", link: "/fly/data/redis" },
                { label: "Tigris", link: "/fly/data/tigris" },
              ],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                {
                  label: "Overview",
                  link: "/fly/frontend/websites",
                },
                { label: "Astro", link: "/fly/frontend/astro" },
                { label: "Foldkit", link: "/fly/frontend/foldkit" },
                { label: "Effect UI", link: "/fly/frontend/effect-ui" },
                { label: "Next.js", link: "/fly/frontend/nextjs" },
                { label: "Vinext", link: "/fly/frontend/vinext" },
                { label: "Nuxt", link: "/fly/frontend/nuxt" },
                { label: "Octane", link: "/fly/frontend/octane" },
                {
                  label: "React Router",
                  link: "/fly/frontend/react-router",
                },
                {
                  label: "SolidStart",
                  link: "/fly/frontend/solidstart",
                },
                {
                  label: "Static sites",
                  link: "/fly/frontend/static-site",
                },
                {
                  label: "SvelteKit",
                  link: "/fly/frontend/sveltekit",
                },
                {
                  label: "TanStack Start",
                  link: "/fly/frontend/tanstack-start",
                },
                { label: "Vite", link: "/fly/frontend/vite" },
                { label: "Vocs", link: "/fly/frontend/vocs" },
                { label: "Waku", link: "/fly/frontend/waku" },
              ]),
            },
            providerResourcesEntry("Fly"),
          ],
        },
        {
          label: "Railway",
          items: [
            { label: "Overview", link: "/railway" },
            { label: "What is Railway?", link: "/railway/what-is-railway" },
            { label: "Setup", link: "/railway/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "railway/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Workspaces and tokens", link: "/railway/workspaces-and-tokens" },
                { label: "Variables", link: "/railway/data/variables" },
              ],
            },
            {
              label: "Compute",
              items: [
                { label: "Projects", link: "/railway/compute/projects" },
                { label: "Services", link: "/railway/compute/services" },
                {
                  label: "Functions, templates & VMs",
                  link: "/railway/compute/functions",
                },
                {
                  label: "Environments",
                  link: "/railway/compute/environments",
                },
                { label: "Regions", link: "/railway/compute/regions" },
              ],
            },
            {
              label: "Data",
              items: [
                { label: "Volumes", link: "/railway/data/volumes" },
                { label: "Postgres", link: "/railway/data/postgres" },
                { label: "MySQL", link: "/railway/data/mysql" },
                {
                  label: "Drizzle + Postgres",
                  link: "/railway/data/drizzle-postgres",
                },
                {
                  label: "Drizzle + MySQL",
                  link: "/railway/data/drizzle-mysql",
                },
                { label: "Mongo", link: "/railway/data/mongo" },
                { label: "Redis", link: "/railway/data/redis" },
                { label: "Buckets", link: "/railway/data/buckets" },
              ],
            },
            {
              label: "Networking",
              items: [
                {
                  label: "Custom domains, TCP & private networks",
                  link: "/railway/networking",
                },
              ],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                {
                  label: "Overview",
                  link: "/railway/frontend/websites",
                },
                { label: "Astro", link: "/railway/frontend/astro" },
                { label: "Foldkit", link: "/railway/frontend/foldkit" },
                { label: "Effect UI", link: "/railway/frontend/effect-ui" },
                { label: "Next.js", link: "/railway/frontend/nextjs" },
                { label: "Vinext", link: "/railway/frontend/vinext" },
                { label: "Nuxt", link: "/railway/frontend/nuxt" },
                { label: "Octane", link: "/railway/frontend/octane" },
                {
                  label: "React Router",
                  link: "/railway/frontend/react-router",
                },
                {
                  label: "SolidStart",
                  link: "/railway/frontend/solidstart",
                },
                {
                  label: "Static sites",
                  link: "/railway/frontend/static-site",
                },
                {
                  label: "SvelteKit",
                  link: "/railway/frontend/sveltekit",
                },
                {
                  label: "TanStack Start",
                  link: "/railway/frontend/tanstack-start",
                },
                { label: "Vite", link: "/railway/frontend/vite" },
                { label: "Vocs", link: "/railway/frontend/vocs" },
                { label: "Waku", link: "/railway/frontend/waku" },
              ]),
            },
            providerResourcesEntry("Railway"),
          ],
        },
        {
          label: "DigitalOcean",
          items: [
            { label: "Overview", link: "/digitalocean" },
            { label: "What is DigitalOcean?", link: "/digitalocean/what-is-digitalocean" },
            { label: "Setup", link: "/digitalocean/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "digitalocean/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                {
                  label: "Teams, projects and tokens",
                  link: "/digitalocean/teams-projects-and-tokens",
                },
                { label: "Secrets", link: "/digitalocean/security/secrets" },
              ],
            },
            {
              label: "Compute",
              items: [
                { label: "Choosing a runtime", link: "/digitalocean/compute/choosing-a-runtime" },
                { label: "App Platform", link: "/digitalocean/compute/app-platform" },
                { label: "Functions", link: "/digitalocean/compute/functions" },
                { label: "Droplets", link: "/digitalocean/compute/droplets" },
                { label: "Kubernetes", link: "/digitalocean/compute/kubernetes" },
                { label: "Sandboxes", link: "/digitalocean/compute/sandboxes" },
              ],
            },
            {
              label: "Storage & databases",
              items: [
                { label: "Spaces", link: "/digitalocean/data/spaces" },
                { label: "Managed Databases", link: "/digitalocean/data/managed-databases" },
                { label: "Volumes and NFS", link: "/digitalocean/data/volumes-nfs" },
                { label: "Vector Databases", link: "/digitalocean/data/vector-databases" },
              ],
            },
            {
              label: "Networking",
              items: [
                { label: "VPCs and NAT", link: "/digitalocean/networking/vpcs" },
                { label: "Firewalls", link: "/digitalocean/networking/firewalls" },
                {
                  label: "Load balancers and certificates",
                  link: "/digitalocean/networking/load-balancers",
                },
                { label: "Reserved IPs", link: "/digitalocean/networking/reserved-ips" },
                { label: "DNS", link: "/digitalocean/networking/dns" },
              ],
            },
            {
              label: "Observability",
              items: [
                {
                  label: "Monitoring and Insights",
                  link: "/digitalocean/observability/monitoring",
                },
              ],
            },
            {
              label: "AI",
              items: [
                { label: "GenAI agents", link: "/digitalocean/ai/genai-agents" },
                { label: "Inference", link: "/digitalocean/ai/inference" },
                { label: "Agent harness", link: "/digitalocean/ai/agent-harness" },
                { label: "Action Gateway", link: "/digitalocean/ai/action-gateway" },
              ],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                { label: "Overview", link: "/digitalocean/frontend/websites" },
                { label: "Astro", link: "/digitalocean/frontend/astro" },
                { label: "Foldkit", link: "/digitalocean/frontend/foldkit" },
                { label: "Effect UI", link: "/digitalocean/frontend/effect-ui" },
                { label: "Next.js", link: "/digitalocean/frontend/nextjs" },
                { label: "Nuxt", link: "/digitalocean/frontend/nuxt" },
                { label: "Octane", link: "/digitalocean/frontend/octane" },
                { label: "React Router", link: "/digitalocean/frontend/react-router" },
                { label: "SolidStart", link: "/digitalocean/frontend/solidstart" },
                { label: "SvelteKit", link: "/digitalocean/frontend/sveltekit" },
                { label: "TanStack Start", link: "/digitalocean/frontend/tanstack-start" },
                { label: "Vinext", link: "/digitalocean/frontend/vinext" },
                { label: "Vite", link: "/digitalocean/frontend/vite" },
                { label: "Vocs", link: "/digitalocean/frontend/vocs" },
                { label: "Waku", link: "/digitalocean/frontend/waku" },
              ]),
            },
            providerResourcesEntry("DigitalOcean"),
          ],
        },
        {
          label: "PlanetScale",
          items: [
            { label: "Overview", link: "/planetscale" },
            { label: "What is PlanetScale?", link: "/planetscale/what-is-planetscale" },
            { label: "Setup", link: "/planetscale/setup" },
            {
              label: "Accounts & access",
              items: [
                {
                  label: "Organizations and tokens",
                  link: "/planetscale/organizations-and-tokens",
                },
                { label: "Credentials", link: "/planetscale/data/credentials" },
              ],
            },
            {
              label: "Engines",
              items: [
                { label: "Postgres", link: "/planetscale/data/postgres" },
                { label: "MySQL", link: "/planetscale/data/mysql" },
              ],
            },
            {
              label: "Databases",
              items: [
                { label: "Migrations", link: "/planetscale/data/migrations" },
                { label: "Backups & restores", link: "/planetscale/data/backups" },
              ],
            },
            {
              label: "Guides",
              items: [
                {
                  label: "Preview branches per PR",
                  link: "/planetscale/guides/preview-branches",
                },
                {
                  label: "Drizzle ORM",
                  link: "/planetscale/guides/drizzle",
                },
              ],
            },
            providerResourcesEntry("Planetscale"),
          ],
        },
        {
          label: "Turso",
          items: [
            { label: "Overview", link: "/turso" },
            { label: "What is Turso?", link: "/turso/what-is-turso" },
            { label: "Setup", link: "/turso/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "turso/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Team & organization", link: "/turso/organization" },
                { label: "Tokens", link: "/turso/tokens" },
              ],
            },
            {
              label: "Databases",
              items: [
                { label: "Groups", link: "/turso/groups" },
                { label: "Create & configure", link: "/turso/databases" },
                { label: "Migrations", link: "/turso/migrations" },
                { label: "Connections", link: "/turso/connections" },
                { label: "Database per tenant", link: "/turso/database-per-tenant" },
                { label: "Preview databases", link: "/turso/preview-databases" },
              ],
            },
            providerResourcesEntry("Turso"),
          ],
        },
        {
          label: "E2B",
          items: [
            { label: "Overview", link: "/e2b" },
            { label: "What is E2B?", link: "/e2b/what-is-e2b" },
            { label: "Setup", link: "/e2b/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "e2b/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Team & API keys", link: "/e2b/api-keys" },
                { label: "Network & secrets", link: "/e2b/network-and-secrets" },
              ],
            },
            {
              label: "Sandboxes",
              items: [
                { label: "Templates", link: "/e2b/templates" },
                { label: "Sandboxes", link: "/e2b/sandboxes" },
                { label: "Snapshots & forks", link: "/e2b/snapshots" },
                { label: "Template programs", link: "/e2b/programs" },
              ],
            },
            {
              label: "Storage",
              items: [{ label: "Volumes", link: "/e2b/volumes" }],
            },
            {
              label: "Events",
              items: [{ label: "Lifecycle events", link: "/e2b/lifecycle-events" }],
            },
            providerResourcesEntry("E2B"),
          ],
        },
        {
          label: "Daytona",
          items: [
            { label: "Overview", link: "/daytona" },
            { label: "What is Daytona?", link: "/daytona/what-is-daytona" },
            { label: "Setup", link: "/daytona/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "daytona/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Organizations & API keys", link: "/daytona/organizations-and-keys" },
                { label: "Members & roles", link: "/daytona/organization/organization" },
                { label: "Secrets", link: "/daytona/security/secrets" },
              ],
            },
            {
              label: "Sandboxes",
              items: [
                { label: "Sandboxes", link: "/daytona/sandboxes/sandboxes" },
                { label: "Programs in a sandbox", link: "/daytona/sandboxes/programs" },
                { label: "Snapshots", link: "/daytona/sandboxes/snapshots" },
                { label: "Volumes", link: "/daytona/sandboxes/volumes" },
                { label: "Toolbox", link: "/daytona/sandboxes/toolbox" },
                { label: "Regions & runners", link: "/daytona/sandboxes/runners" },
              ],
            },
            {
              label: "Networking",
              items: [{ label: "Network & previews", link: "/daytona/networking/network" }],
            },
            {
              label: "Observability",
              items: [
                { label: "Telemetry, webhooks & audit", link: "/daytona/observability/telemetry" },
              ],
            },
            providerResourcesEntry("Daytona"),
          ],
        },
        {
          label: "Modal",
          items: [
            { label: "Overview", link: "/modal" },
            { label: "What is Modal?", link: "/modal/what-is-modal" },
            { label: "Setup", link: "/modal/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "modal/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Workspaces & tokens", link: "/modal/workspaces-and-tokens" },
                { label: "Access control", link: "/modal/security/access-control" },
                { label: "Secrets", link: "/modal/security/secrets" },
              ],
            },
            {
              label: "Compute",
              items: [
                { label: "Choosing a runtime", link: "/modal/compute/choosing-a-runtime" },
                { label: "Functions", link: "/modal/services/functions" },
                { label: "Web endpoints", link: "/modal/services/web-endpoints" },
                { label: "Servers", link: "/modal/services/servers" },
                { label: "Autoscaling", link: "/modal/services/autoscaling" },
                { label: "Call Python functions", link: "/modal/services/calling-python" },
                { label: "Operate services", link: "/modal/services/operating" },
              ],
            },
            {
              label: "Sandboxes",
              items: [
                { label: "Sandboxes", link: "/modal/sandboxes/sandboxes" },
                { label: "Images", link: "/modal/sandboxes/images" },
                { label: "Programs", link: "/modal/sandboxes/programs" },
                { label: "Snapshots", link: "/modal/sandboxes/snapshots" },
                { label: "Persistent sandboxes", link: "/modal/sandboxes/persistent" },
              ],
            },
            {
              label: "Storage",
              items: [
                { label: "Volumes", link: "/modal/storage/volumes" },
                { label: "Dicts", link: "/modal/storage/dicts" },
                { label: "Queues", link: "/modal/storage/queues" },
              ],
            },
            {
              label: "Networking",
              items: [{ label: "Network & tunnels", link: "/modal/networking/network" }],
            },
            providerResourcesEntry("Modal"),
          ],
        },
        {
          label: "Archil",
          items: [
            { label: "Overview", link: "/archil" },
            { label: "What is Archil?", link: "/archil/what-is-archil" },
            { label: "Setup", link: "/archil/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "archil/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Organization and keys", link: "/archil/organization-and-keys" },
                { label: "Credentials and bindings", link: "/archil/security/credentials" },
                { label: "Network", link: "/archil/security/network" },
              ],
            },
            {
              label: "Compute",
              items: [
                { label: "Choosing a runtime", link: "/archil/compute/choosing-a-runtime" },
                { label: "Programs", link: "/archil/compute/programs" },
                { label: "Sandboxes", link: "/archil/compute/sandboxes" },
                { label: "Images", link: "/archil/compute/images" },
              ],
            },
            {
              label: "Storage",
              items: [
                { label: "Disks", link: "/archil/storage/disks" },
                { label: "Mounting", link: "/archil/storage/mounting" },
                { label: "Branches and checkpoints", link: "/archil/storage/branches" },
                { label: "Your own bucket", link: "/archil/storage/your-own-bucket" },
              ],
            },
            providerResourcesEntry("Archil"),
          ],
        },
        {
          label: "Boat",
          items: [
            { label: "Overview", link: "/boat" },
            { label: "What is Boat?", link: "/boat/what-is-boat" },
            { label: "Setup", link: "/boat/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "boat/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Account & API keys", link: "/boat/account-and-keys" },
                { label: "Credentials & bindings", link: "/boat/security/credentials" },
                { label: "Environments & secrets", link: "/boat/security/environments" },
                { label: "Credential profiles", link: "/boat/security/credential-profiles" },
              ],
            },
            {
              label: "Sandboxes",
              items: [
                { label: "Choosing a runtime", link: "/boat/sandboxes/choosing-a-runtime" },
                { label: "Sandboxes", link: "/boat/sandboxes/sandboxes" },
                { label: "Programs", link: "/boat/sandboxes/programs" },
                { label: "Snapshots & forks", link: "/boat/sandboxes/snapshots" },
                { label: "Ports & URLs", link: "/boat/sandboxes/ports" },
                { label: "Lifecycle events", link: "/boat/sandboxes/lifecycle-events" },
              ],
            },
            providerResourcesEntry("Boat"),
          ],
        },
        {
          label: "Convex",
          items: [
            { label: "Overview", link: "/convex" },
            { label: "What is Convex?", link: "/convex/what-is-convex" },
            { label: "Setup", link: "/convex/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "convex/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Teams and tokens", link: "/convex/teams-and-tokens" },
                { label: "Deploy keys", link: "/convex/deployments/deploy-keys" },
              ],
            },
            {
              label: "Deployments",
              items: [
                { label: "Projects", link: "/convex/deployments/projects" },
                { label: "Deployments", link: "/convex/deployments/deployments" },
                { label: "Custom domains", link: "/convex/deployments/custom-domains" },
                { label: "Canonical URLs", link: "/convex/deployments/canonical-urls" },
                { label: "Usage limits", link: "/convex/deployments/usage-limits" },
              ],
            },
            {
              label: "Functions",
              items: [
                { label: "Tables", link: "/convex/functions/tables" },
                {
                  label: "Queries, mutations and actions",
                  link: "/convex/functions/queries-mutations-actions",
                },
                { label: "Push functions", link: "/convex/functions/functions" },
                { label: "Environment variables", link: "/convex/functions/environment-variables" },
                { label: "Calling functions", link: "/convex/functions/calling-functions" },
                { label: "Connect", link: "/convex/functions/connect" },
              ],
            },
            {
              label: "Observability",
              items: [{ label: "Log streams", link: "/convex/observability/log-streams" }],
            },
            {
              label: "Self-hosted",
              items: [
                { label: "Backend", link: "/convex/self-hosted/backend" },
                { label: "Platform", link: "/convex/self-hosted/platform" },
                { label: "Two AWS accounts", link: "/convex/self-hosted/two-accounts" },
              ],
            },
            providerResourcesEntry("Convex"),
          ],
        },
        {
          label: "Neon",
          items: [
            { label: "Overview", link: "/neon" },
            { label: "What is Neon?", link: "/neon/what-is-neon" },
            { label: "Setup", link: "/neon/setup" },
            {
              label: "Upload tutorial",
              items: [
                { label: "Overview", link: "/neon/tutorial" },
                { label: "Backend", link: "/neon/tutorial/backend" },
                { label: "Functions", link: "/neon/tutorial/functions" },
                { label: "Browser", link: "/neon/tutorial/frontend" },
                { label: "Preview branches", link: "/neon/tutorial/previews" },
              ],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Organizations and keys", link: "/neon/organizations-and-keys" },
                { label: "Organization governance", link: "/neon/governance" },
                { label: "Roles", link: "/neon/data/roles" },
              ],
            },
            {
              label: "Postgres",
              items: [
                { label: "Branching", link: "/neon/data/branching" },
                { label: "Connections", link: "/neon/data/connections" },
                { label: "Migrations", link: "/neon/data/migrations" },
              ],
            },
            {
              label: "Applications",
              items: [
                { label: "Functions", link: "/neon/functions" },
                { label: "Storage", link: "/neon/storage" },
              ],
            },
            {
              label: "Guides",
              items: [
                {
                  label: "Preview branches per PR",
                  link: "/neon/guides/preview-branches",
                },
                { label: "AI Gateway setup", link: "/neon/guides/ai-gateway" },
                {
                  label: "Production Auth",
                  link: "/neon/guides/production-auth",
                },
                {
                  label: "Private networking",
                  link: "/neon/guides/private-networking",
                },
                {
                  label: "Custom domains",
                  link: "/neon/guides/custom-domains",
                },
                {
                  label: "State and recovery",
                  link: "/neon/guides/state-recovery",
                },
                { label: "Drizzle ORM", link: "/neon/guides/drizzle" },
              ],
            },
            {
              label: "Frontend",
              items: [
                { label: "Vite", link: "/neon/frontend/vite" },
                { label: "Astro", link: "/neon/frontend/astro" },
                { label: "Next.js", link: "/neon/frontend/nextjs" },
                { label: "Nuxt", link: "/neon/frontend/nuxt" },
                { label: "SvelteKit", link: "/neon/frontend/sveltekit" },
                { label: "React Router", link: "/neon/frontend/react-router" },
                { label: "SolidStart", link: "/neon/frontend/solidstart" },
                {
                  label: "TanStack Start",
                  link: "/neon/frontend/tanstack-start",
                },
                { label: "Waku", link: "/neon/frontend/waku" },
                { label: "Octane", link: "/neon/frontend/octane" },
                { label: "Foldkit", link: "/neon/frontend/foldkit" },
                { label: "Effect UI", link: "/neon/frontend/effect-ui" },
                { label: "Vocs", link: "/neon/frontend/vocs" },
                { label: "Static Site", link: "/neon/frontend/static-site" },
              ],
            },
            providerResourcesEntry("Neon"),
          ],
        },
        {
          label: "Prisma",
          items: [
            { label: "Overview", link: "/prisma" },
            { label: "What is Prisma?", link: "/prisma/what-is-prisma" },
            { label: "Setup", link: "/prisma/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "prisma/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [{ label: "Workspaces and tokens", link: "/prisma/workspaces-and-tokens" }],
            },
            {
              label: "Data",
              items: [
                { label: "Postgres", link: "/prisma/data/postgres" },
                {
                  label: "Drizzle + Postgres",
                  link: "/prisma/data/drizzle-postgres",
                },
                { label: "Branches", link: "/prisma/data/branches" },
                { label: "Connections", link: "/prisma/data/connections" },
                { label: "Buckets", link: "/prisma/data/buckets" },
              ],
            },
            {
              label: "Compute",
              items: [
                { label: "Apps", link: "/prisma/compute/apps" },
                { label: "Deployments", link: "/prisma/compute/deployments" },
              ],
            },
            {
              label: "Guides",
              items: [
                {
                  label: "Connect from Workers",
                  link: "/prisma/guides/cloudflare-workers",
                },
              ],
            },
            {
              label: "Frontend",
              items: sortFrontendItems([
                { label: "Overview", link: "/prisma/frontend/websites" },
                { label: "Astro", link: "/prisma/frontend/astro" },
                { label: "Foldkit", link: "/prisma/frontend/foldkit" },
                { label: "Effect UI", link: "/prisma/frontend/effect-ui" },
                { label: "Next.js", link: "/prisma/frontend/nextjs" },
                { label: "Vinext", link: "/prisma/frontend/vinext" },
                { label: "Nuxt", link: "/prisma/frontend/nuxt" },
                { label: "Octane", link: "/prisma/frontend/octane" },
                {
                  label: "React Router",
                  link: "/prisma/frontend/react-router",
                },
                { label: "SolidStart", link: "/prisma/frontend/solidstart" },
                { label: "Static sites", link: "/prisma/frontend/static-site" },
                { label: "SvelteKit", link: "/prisma/frontend/sveltekit" },
                {
                  label: "TanStack Start",
                  link: "/prisma/frontend/tanstack-start",
                },
                { label: "Vite", link: "/prisma/frontend/vite" },
                { label: "Vocs", link: "/prisma/frontend/vocs" },
                { label: "Waku", link: "/prisma/frontend/waku" },
              ]),
            },
            providerApiReferenceEntry("Prisma"),
          ],
        },
        {
          label: "Stripe",
          items: [
            { label: "Overview", link: "/stripe" },
            { label: "What is Stripe?", link: "/stripe/what-is-stripe" },
            { label: "Setup", link: "/stripe/setup" },
            {
              label: "Accounts & access",
              items: [{ label: "Accounts and API keys", link: "/stripe/accounts-and-keys" }],
            },
            {
              label: "Guides",
              items: [
                {
                  label: "Sell a subscription",
                  link: "/stripe/guides/subscriptions",
                },
                {
                  label: "Onboard merchants with Connect",
                  link: "/stripe/guides/connect",
                },
                {
                  label: "Price your product",
                  link: "/stripe/guides/pricing",
                },
                {
                  label: "React to Stripe events",
                  link: "/stripe/guides/webhooks",
                },
                {
                  label: "Collect tax and pay out",
                  link: "/stripe/guides/tax-and-payouts",
                },
              ],
            },
            providerResourcesEntry("Stripe"),
          ],
        },
        {
          label: "Better Auth",
          items: [
            { label: "Overview", link: "/better-auth" },
            { label: "What is Better Auth?", link: "/better-auth/what-is-better-auth" },
            {
              label: "Tutorial",
              collapsed: false,
              items: [{ autogenerate: { directory: "better-auth/tutorial" } }],
            },
            {
              label: "Sign-in providers",
              items: [
                {
                  autogenerate: { directory: "better-auth/sign-in-providers" },
                },
              ],
            },
            {
              label: "Databases",
              items: [{ autogenerate: { directory: "better-auth/databases" } }],
            },
            {
              label: "Guides",
              items: [
                {
                  label: "Config and secrets",
                  link: "/better-auth/guides/configuration",
                },
                {
                  label: "HTTP API middleware",
                  link: "/better-auth/guides/http-api-middleware",
                },
                {
                  label: "Secondary storage",
                  link: "/better-auth/guides/secondary-storage",
                },
                { label: "Migrations", link: "/better-auth/guides/migrations" },
                {
                  label: "Upgrading from 1.6 to 1.7.5",
                  link: "/better-auth/upgrades/from-1-6-to-1-7",
                },
              ],
            },
            { ...providerResourcesEntry("BetterAuth"), label: "Reference" },
          ],
        },
        {
          label: "Domain",
          items: [
            { label: "Overview", link: "/domain" },
            { label: "What is Domain-Driven Design?", link: "/domain/what-is-ddd" },
            { label: "Project layout", link: "/domain/project-layout" },
            {
              label: "Tutorial",
              collapsed: false,
              items: [{ autogenerate: { directory: "domain/tutorial" } }],
            },
            {
              label: "Concepts",
              items: [
                { label: "Domain Model", link: "/domain/model" },
                { label: "Command", link: "/domain/command" },
                { label: "Event", link: "/domain/event" },
                { label: "Aggregate", link: "/domain/aggregate" },
                { label: "Decision", link: "/domain/decision" },
                { label: "View", link: "/domain/view" },
                { label: "Projection", link: "/domain/projection" },
                { label: "Stream", link: "/domain/stream" },
                { label: "Query", link: "/domain/query" },
                { label: "Policy", link: "/domain/policy" },
                { label: "Saga", link: "/domain/saga" },
                { label: "Rewrite", link: "/domain/rewrite" },
                { label: "Compaction", link: "/domain/compaction" },
                { label: "Sealed Value", link: "/domain/sealed-value" },
                { label: "External System", link: "/domain/external-system" },
                { label: "Api", link: "/domain/api" },
                { label: "Annotations", link: "/domain/annotations" },
              ],
            },
            {
              label: "Platforms",
              items: [
                { label: "Cloudflare", link: "/domain/cloudflare" },
                { label: "Rivet", link: "/domain/rivet" },
                { label: "Effect Cluster", link: "/domain/effect-cluster" },
                { label: "In memory", link: "/domain/in-memory" },
              ],
            },
            {
              label: "Testing",
              items: [
                { label: "Story", link: "/domain/story" },
                { label: "Testing a model", link: "/domain/testing-models" },
                { label: "Verifying a model", link: "/domain/verifying-models" },
                { label: "What can be verified", link: "/domain/verifiable-code" },
                { label: "Testing an Api", link: "/domain/testing-apis" },
              ],
            },
            {
              label: "Clients",
              items: [
                { label: "Plain HTTP and OpenAPI", link: "/domain/http-api" },
                { label: "CLI", link: "/domain/cli" },
                { label: "Agents over MCP", link: "/domain/mcp" },
              ],
            },
            {
              label: "Frontends",
              items: [
                { label: "Integrate with foldkit", link: "/domain/foldkit" },
                { label: "Integrate with Effect UI", link: "/domain/effect-ui" },
                { label: "Optimistic updates", link: "/domain/optimistic-updates" },
                { label: "Offline and local first", link: "/domain/local-first" },
              ],
            },
            {
              label: "Security",
              items: [
                { label: "Sessions and middleware", link: "/domain/sessions" },
                { label: "Sign in with better-auth", link: "/domain/better-auth" },
                { label: "Views as security boundaries", link: "/domain/view-security" },
              ],
            },
            {
              label: "Patterns",
              items: [
                { label: "Unique values", link: "/domain/unique-values" },
                { label: "Deadlines", link: "/domain/deadlines" },
                { label: "Correcting mistakes", link: "/domain/correcting-mistakes" },
                { label: "Erasing personal data", link: "/domain/erasing-personal-data" },
                { label: "Crypto-shredding", link: "/domain/crypto-shredding" },
                { label: "Closing the books", link: "/domain/closing-the-books" },
              ],
            },
            {
              label: "Operations",
              items: [
                { label: "History at scale", link: "/domain/backfill" },
                { label: "Observability", link: "/domain/observability" },
              ],
            },
            { ...providerResourcesEntry("Domain"), label: "Reference" },
          ],
        },
        {
          label: "Axiom",
          items: [
            { label: "Overview", link: "/axiom" },
            { label: "What is Axiom?", link: "/axiom/what-is-axiom" },
            { label: "Setup", link: "/axiom/setup" },
            {
              label: "Accounts & access",
              items: [
                { label: "Organizations and tokens", link: "/axiom/organizations-and-tokens" },
              ],
            },
            {
              label: "Data",
              items: [{ label: "Datasets & ingest", link: "/axiom/data/ingest" }],
            },
            {
              label: "Guides",
              items: [
                { label: "Alerting", link: "/axiom/guides/alerting" },
                { label: "Dashboards", link: "/axiom/guides/dashboards" },
                { label: "Annotations", link: "/axiom/guides/annotations" },
              ],
            },
            providerResourcesEntry("Axiom"),
          ],
        },
        {
          label: "GitHub",
          items: [
            { label: "Overview", link: "/github" },
            { label: "What is GitHub?", link: "/github/what-is-github" },
            { label: "Setup", link: "/github/setup" },
            {
              label: "Accounts & access",
              items: [
                { label: "Accounts and tokens", link: "/github/accounts-and-tokens" },
                {
                  label: "Actions secrets & variables",
                  link: "/github/actions-config",
                },
              ],
            },
            {
              label: "Concepts",
              items: [
                { label: "Repositories", link: "/github/repository" },
                { label: "Webhooks & events", link: "/github/events" },
              ],
            },
            providerResourcesEntry("GitHub"),
          ],
        },
        {
          label: "Git",
          items: [
            { label: "Overview", link: "/git" },
            { label: "What is a git host?", link: "/git/what-is-git" },
            { label: "Getting Started", link: "/git/getting-started" },
            {
              label: "Tutorial",
              items: [
                {
                  label: "Part 1: Push your first repository",
                  link: "/git/tutorial/part-1",
                },
                {
                  label: "Part 2: Control access",
                  link: "/git/tutorial/part-2",
                },
                {
                  label: "Part 3: Publish a repository",
                  link: "/git/tutorial/part-3",
                },
                {
                  label: "Part 4: Give users their own credentials",
                  link: "/git/tutorial/part-4",
                },
                {
                  label: "Part 5: Add your application's API",
                  link: "/git/tutorial/part-5",
                },
                {
                  label: "Part 6: Protect a branch",
                  link: "/git/tutorial/part-6",
                },
              ],
            },
            {
              label: "Using your host",
              items: [
                { label: "Cloning & pushing", link: "/git/clone-and-push" },
                { label: "Repositories", link: "/git/repositories" },
                { label: "Pull requests", link: "/git/pull-requests" },
                {
                  label: "GitHub API compatibility",
                  link: "/git/github-api",
                },
              ],
            },
            {
              label: "Building blocks",
              items: [
                { label: "Overview", link: "/git/blocks" },
                { label: "HTTP routes", link: "/git/blocks/server" },
                { label: "Engine operations", link: "/git/blocks/engine" },
                { label: "Repository", link: "/git/blocks/repositories" },
                { label: "Registry", link: "/git/blocks/registry" },
                { label: "Blob Store", link: "/git/blocks/blob-store" },
                { label: "Hasher", link: "/git/blocks/hasher" },
                { label: "Auth", link: "/git/blocks/auth" },
              ],
            },
            {
              label: "Recipes",
              items: [
                { label: "Overview", link: "/git/recipes" },
                { label: "Scaling", link: "/git/recipes/scaling" },
                { label: "All on Cloudflare", link: "/git/recipes/cloudflare" },
                {
                  label: "Bytes in S3, hashing on Lambda",
                  link: "/git/recipes/cloudflare-aws",
                },
                {
                  label: "Bring your own store",
                  link: "/git/recipes/your-own-store",
                },
              ],
            },
          ],
        },
        {
          label: "Docker",
          items: [
            { label: "Overview", link: "/docker" },
            { label: "What is Docker?", link: "/docker/what-is-docker" },
            { label: "Setup", link: "/docker/setup" },
            {
              label: "Engines & access",
              items: [
                { label: "Engines & contexts", link: "/docker/engines-and-contexts" },
                { label: "Registries & credentials", link: "/docker/registries" },
              ],
            },
            {
              label: "Images",
              items: [
                { label: "Build images", link: "/docker/build-images" },
                { label: "Build caches", link: "/docker/build-caches" },
                { label: "Pull & mirror images", link: "/docker/remote-images" },
                { label: "Images on cloud runtimes", link: "/docker/cloud-runtimes" },
              ],
            },
            {
              label: "Containers",
              items: [
                { label: "Containers", link: "/docker/containers" },
                { label: "Networks", link: "/docker/networks" },
                { label: "Volumes", link: "/docker/volumes" },
                { label: "Limits & security", link: "/docker/limits-and-security" },
              ],
            },
            {
              label: "Swarm",
              items: [
                { label: "Swarms", link: "/docker/swarm" },
                { label: "Services", link: "/docker/services" },
                { label: "Effectful services", link: "/docker/effectful-services" },
              ],
            },
            {
              label: "Guides",
              items: [{ label: "Local Postgres", link: "/docker/local-services" }],
            },
            providerResourcesEntry("Docker"),
          ],
        },
        {
          label: "Kubernetes",
          items: [
            { label: "Overview", link: "/kubernetes" },
            { label: "What is Kubernetes?", link: "/kubernetes/what-is-kubernetes" },
            { label: "Setup", link: "/kubernetes/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "kubernetes/tutorial" } }],
            },
            {
              label: "Clusters",
              items: [
                {
                  label: "Connecting to clusters",
                  link: "/kubernetes/clusters/connecting",
                },
                {
                  label: "Container registries",
                  link: "/kubernetes/clusters/registries",
                },
                { label: "Local clusters", link: "/kubernetes/clusters/local" },
                { label: "Amazon EKS", link: "/kubernetes/clusters/eks" },
                {
                  label: "Cluster adapters",
                  link: "/kubernetes/clusters/cluster-adapters",
                },
              ],
            },
            {
              label: "Workloads",
              items: [
                {
                  label: "Deployments",
                  link: "/kubernetes/workloads/deployments",
                },
                {
                  label: "Jobs & CronJobs",
                  link: "/kubernetes/workloads/jobs",
                },
                {
                  label: "Container images",
                  link: "/kubernetes/workloads/images",
                },
                {
                  label: "Configuration & bindings",
                  link: "/kubernetes/workloads/bindings",
                },
                {
                  label: "How objects are managed",
                  link: "/kubernetes/workloads/object-lifecycle",
                },
              ],
            },
            {
              label: "Objects",
              items: [
                { label: "Manifests", link: "/kubernetes/objects/manifests" },
                {
                  label: "Helm charts",
                  link: "/kubernetes/objects/helm-charts",
                },
              ],
            },
            providerApiReferenceEntry("Kubernetes"),
          ],
        },
        {
          label: "Rivet",
          items: [
            { label: "Overview", link: "/rivet" },
            { label: "What is Rivet?", link: "/rivet/what-is-rivet" },
            { label: "Setup", link: "/rivet/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "rivet/tutorial" } }],
            },
            {
              label: "Accounts & access",
              items: [
                { label: "Control planes and namespaces", link: "/rivet/namespaces" },
                { label: "Tokens and networks", link: "/rivet/tokens-and-networks" },
                { label: "Secrets", link: "/rivet/secrets" },
              ],
            },
            {
              label: "Building Actors",
              items: [
                { label: "Four ways to build Actors", link: "/rivet/actors" },
                { label: "Durable Objects", link: "/rivet/durable-objects" },
                { label: "Storage", link: "/rivet/storage" },
                { label: "Concurrency", link: "/rivet/concurrency" },
                { label: "Calling a Durable Object", link: "/rivet/calling" },
                { label: "RivetKit Actors", link: "/rivet/rivetkit" },
                { label: "RivetKit Effect Actors", link: "/rivet/rivetkit-effect" },
                { label: "Rust Actors", link: "/rivet/rivetkit-rust" },
              ],
            },
            {
              label: "Rivet Services",
              items: [
                { label: "Durable Streams", link: "/rivet/durable-streams" },
                { label: "agentOS Sandboxes", link: "/rivet/sandboxes" },
              ],
            },
            {
              label: "Running Rivet",
              items: [
                { label: "Control Plane", link: "/rivet/control-planes" },
                { label: "Pool", link: "/rivet/pools" },
              ],
            },
            {
              label: "Platforms",
              items: [
                { label: "Docker", link: "/rivet/docker" },
                { label: "AWS", link: "/rivet/aws" },
                { label: "GCP", link: "/rivet/gcp" },
                { label: "Kubernetes", link: "/rivet/kubernetes" },
                { label: "Fly", link: "/rivet/fly" },
                { label: "Hetzner", link: "/rivet/hetzner" },
                { label: "Railway", link: "/rivet/railway" },
                { label: "Rivet Cloud", link: "/rivet/rivet-cloud" },
              ],
            },
            providerApiReferenceEntry("Rivet"),
          ],
        },
        {
          label: "Effect Cluster",
          items: [
            { label: "Overview", link: "/cluster" },
            { label: "What is Effect Cluster?", link: "/cluster/what-is-effect-cluster" },
            { label: "Setup", link: "/cluster/setup" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "cluster/tutorial" } }],
            },
            {
              label: "Building",
              items: [
                { label: "Entities", link: "/cluster/entities" },
                { label: "Calling an entity", link: "/cluster/calling" },
                { label: "RPC middleware", link: "/cluster/middleware" },
                { label: "Workflows", link: "/cluster/workflows" },
                { label: "Singletons", link: "/cluster/singletons" },
                { label: "Crons", link: "/cluster/crons" },
                { label: "Existing programs", link: "/cluster/existing-programs" },
              ],
            },
            {
              label: "Running",
              items: [
                { label: "Databases", link: "/cluster/databases" },
                { label: "Pools", link: "/cluster/pools" },
              ],
            },
            {
              label: "Platforms",
              items: [
                { label: "Docker", link: "/cluster/docker" },
                { label: "AWS", link: "/cluster/aws" },
                { label: "GCP", link: "/cluster/gcp" },
                { label: "Kubernetes", link: "/cluster/kubernetes" },
                { label: "Fly", link: "/cluster/fly" },
                { label: "Hetzner", link: "/cluster/hetzner" },
                { label: "Cloudflare", link: "/cluster/cloudflare" },
              ],
            },
            providerApiReferenceEntry("Cluster"),
          ],
        },
        {
          label: "SQL",
          items: [
            { label: "Overview", link: "/sql" },
            { label: "How SQL works", link: "/sql/what-is-sql" },
            { label: "Databases", link: "/sql/databases" },
            {
              label: "Effect SQL",
              items: [
                { label: "Postgres", link: "/sql/effect-sql/postgres" },
                { label: "MySQL", link: "/sql/effect-sql/mysql" },
                { label: "D1", link: "/sql/effect-sql/d1" },
                { label: "libSQL", link: "/sql/effect-sql/libsql" },
                { label: "Migrations", link: "/sql/effect-sql/migrations" },
                {
                  label: "Connection lifecycle",
                  link: "/sql/effect-sql/lifecycle",
                },
              ],
            },
            {
              label: "Drizzle",
              items: [
                { label: "Postgres", link: "/sql/drizzle/postgres" },
                { label: "MySQL", link: "/sql/drizzle/mysql" },
                { label: "D1", link: "/sql/drizzle/d1" },
                { label: "libSQL", link: "/sql/drizzle/libsql" },
                { label: "Migrations", link: "/sql/drizzle/migrations" },
              ],
            },
            {
              label: "Prisma ORM",
              items: [
                { label: "Postgres", link: "/sql/prisma/postgres" },
                { label: "Contracts", link: "/sql/prisma/contracts" },
                { label: "Migrations", link: "/sql/prisma/migrations" },
              ],
            },
            providerApiReferenceEntry("SQL", "Drizzle"),
          ],
        },
        {
          label: "AI",
          items: [
            { label: "Overview", link: "/ai" },
            { label: "What is Alchemy AI?", link: "/ai/what-is-alchemy-ai" },
            { label: "Project layout", link: "/ai/project-layout" },
            {
              label: "Tutorial",
              items: [{ autogenerate: { directory: "ai/tutorial" } }],
            },
            {
              label: "Concepts",
              items: [
                { label: "Process", link: "/ai/processes" },
                { label: "Process graph", link: "/ai/process-graphs" },
                { label: "Model", link: "/ai/models" },
                { label: "Tool", link: "/ai/tools" },
                { label: "Coding tools", link: "/ai/coding-tools" },
                { label: "MCP server", link: "/ai/mcp-servers" },
                { label: "Code mode", link: "/ai/code-mode" },
                { label: "Harness", link: "/ai/harnesses" },
                { label: "Session host", link: "/ai/hosting" },
                { label: "Sandbox", link: "/ai/sandboxes" },
              ],
            },
            {
              label: "Harnesses",
              items: [
                { label: "Pi", link: "/ai/pi" },
                { label: "OpenCode", link: "/ai/opencode" },
              ],
            },
            {
              label: "Platforms",
              items: [
                { label: "Cloudflare", link: "/ai/cloudflare" },
                { label: "Rivet", link: "/ai/rivet" },
                { label: "Effect Cluster", link: "/ai/effect-cluster" },
                { label: "In memory", link: "/ai/in-memory" },
              ],
            },
            {
              label: "Sandboxes",
              items: [
                { label: "Sandbox platforms", link: "/ai/sandbox-platforms" },
                { label: "Build your own sandbox", link: "/ai/custom-sandboxes" },
              ],
            },
            {
              label: "Integrations",
              items: [
                { label: "Domain models", link: "/ai/domain" },
                { label: "Front ends", link: "/ai/front-end" },
              ],
            },
          ],
        },
        {
          label: "Command",
          items: [
            { label: "Overview", link: "/command" },
            { label: "How commands work", link: "/command/what-is-command" },
            {
              label: "Memoized builds & commands",
              link: "/command/memoization",
            },
            { label: "Dev servers", link: "/command/dev-servers" },
            providerResourcesEntry("Command"),
          ],
        },
        {
          label: "ACME",
          items: [
            { label: "Overview", link: "/acme" },
            { label: "What is ACME?", link: "/acme/what-is-acme" },
            { label: "Getting started", link: "/acme/getting-started" },
            {
              label: "Certificate authorities",
              link: "/acme/certificate-authorities",
            },
            { label: "DNS validation", link: "/acme/dns-validation" },
            { label: "Renewal & revocation", link: "/acme/renewal" },
            { label: "Runtime issuance", link: "/acme/runtime" },
            { label: "Using certificates", link: "/acme/using-certificates" },
            { label: "Troubleshooting", link: "/acme/troubleshooting" },
            providerResourcesEntry("ACME"),
          ],
        },
        providersSidebarEntry(),
      ],
      // starlight-blog feeds this many posts into the sidebar's "Recent"
      // group, which `src/blog-sidebar.ts` re-buckets into Releases/Posts.
      // We want every post listed, so set it effectively unlimited.
      plugins: [
        // The header blog link renders inside ThemeSelect, which the
        // dark-only site overrides to nothing.
        starlightBlog({ recentPostCount: Number.MAX_SAFE_INTEGER, navigation: "none" }),
        markdownContentOverride(),
      ],
      routeMiddleware: ["./src/blog-sidebar.ts", "./src/docs-tabs-sidebar.ts", "./src/favicon.ts"],
    }),
    mdx(),
  ],
  vite: {
    plugins: [
      copyEditor({
        pages: copyEditablePage,
        handlers: {
          jsdoc: jsdocCopyHandler(),
          md: markdownFiles(markdownCopy),
        },
        markdownStyles: { [JSDOC_COPY_STYLE]: jsdocMarkdownStyle },
      }),
      tailwindcss(),
    ],
    build: {
      // Astro builds with `target: "esnext"`, which Vite hands to Lightning
      // CSS as empty browser targets. Lightning CSS then drops every vendor
      // prefix, including `-webkit-text-size-adjust` — the only form iOS
      // Safari reads — so phones inflate wide code lines. List the browsers
      // (iOS included) so the prefixes survive minification.
      cssTarget: ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"],
    },
    server: {
      // Dev-only: allow sharing the dev server through cloudflared quick
      // tunnels (random *.trycloudflare.com hostnames).
      allowedHosts: [".trycloudflare.com"],
    },
    ssr: {
      // Sätteri (Astro 7's markdown processor) loads a platform-native
      // binding via CJS require. Bundling its JS loader into the prerender
      // chunks breaks that resolution under bun's isolated node_modules
      // layout, so keep it external — it resolves from website/node_modules
      // (declared as a direct dependency) instead.
      external: ["satteri", "takumi-js"],
    },
  },
  experimental: {
    incrementalBuild: true,
  },
});
