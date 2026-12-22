import * as NodeZlib from "node:zlib";

import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import compression from "compression";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, normalizePath, type Connect, type Plugin, type Rolldown } from "vite-plus";
import * as Hash from "effect/Hash";
import pkg from "./package.json" with { type: "json" };
import pdfjsPkg from "pdfjs-dist/package.json" with { type: "json" };

import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";
import { DEFAULT_OPENCONNECT_RELAY_URL } from "@t3tools/shared/relayUrl";

import { cliTestFiles } from "../../scripts/lib/cli-test-files";
import { loadRepoEnv } from "../../scripts/lib/public-config";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version";
import { thirdPartyLicensesPlugin } from "../../scripts/lib/third-party-licenses";
import { desktopFrontendPlugin } from "./vite/desktopFrontend";
import { prebuiltBrotliPlugin } from "./vite/prebuiltBrotli";
import { tailwindPlugins } from "./vite/tailwind";
import { warmBundledDevPlugin } from "./vite/warmBundledDev";
import { formatAppDisplayName, resolveWebAppStageLabel } from "./src/branding.logic";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);

// Signal single-origin dev explicitly; loadRepoEnv can restore deleted URL keys from .env.
const isSingleOriginDev = process.env.T3CODE_SINGLE_ORIGIN_DEV === "1";

const port = Number(process.env.PORT ?? 5733);
// The dev runner names the address its announced URL uses; a HOST from .env must not move the
// bind elsewhere, where another account could serve that URL.
const runnerHost = process.env.T3CODE_DEV_WEB_HOST?.trim();
const inheritedHost = process.env.HOST?.trim();
// Desktop dev pins HMR with HOST equal to the runner's host; any other HOST is ignored then.
const explicitHost = runnerHost && inheritedHost !== runnerHost ? undefined : inheritedHost;
// Numeric, so the dev server and the URL the runner announces name the same socket.
const host = runnerHost || explicitHost || "127.0.0.1";
const configuredWsUrl = isSingleOriginDev ? undefined : process.env.VITE_WS_URL?.trim();
const configuredHttpUrl = isSingleOriginDev ? undefined : process.env.VITE_HTTP_URL?.trim();
const configuredRelayUrl = repoEnv.VITE_T3CODE_RELAY_URL?.trim() || DEFAULT_OPENCONNECT_RELAY_URL;
const configuredOpenConnectCliClientId = process.env.VITE_OPENCONNECT_CLI_CLIENT_ID?.trim() || "";
const configuredRelayTracingUrl = repoEnv.VITE_RELAY_OTLP_TRACES_URL?.trim() || "";
const configuredRelayTracingDataset = repoEnv.VITE_RELAY_OTLP_TRACES_DATASET?.trim() || "";
const configuredRelayTracingToken = repoEnv.VITE_RELAY_OTLP_TRACES_TOKEN?.trim() || "";
const configuredHostedAppChannel = process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "";
const configuredReleaseChannel =
  process.env.T3CODE_BUILT_DEV === "1" ? "dev" : process.env.VITE_RELEASE_CHANNEL?.trim() || "";
const configuredDesktopUpdateRepository =
  process.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
  process.env.GITHUB_REPOSITORY?.trim() ||
  "";
const configuredHostedAppUrl = (() => {
  const explicitHostedAppUrl = process.env.VITE_HOSTED_APP_URL?.trim();
  if (explicitHostedAppUrl) {
    return explicitHostedAppUrl;
  }
  if (process.env.VERCEL_ENV === "production" && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return undefined;
})();
const sourcemapEnv = process.env.T3CODE_WEB_SOURCEMAP?.trim().toLowerCase();

// `vp run dev --share --built` rebuilds on every change. The license manifest
// is about 2 s of each build, and nothing in that mode reads it.
const builtDev = process.env.T3CODE_BUILT_DEV === "1";

const bundledDevEnv = process.env.T3CODE_BUNDLED_DEV?.trim().toLowerCase();
const bundledDev = bundledDevEnv === "1" || bundledDevEnv === "true";

// Bundled dev and `build --watch` pass Rolldown `exclude` but not Vite's default `ignored`, so
// they watch node_modules. Those files are pnpm-store hardlinks shared by every worktree, so each
// `vp i` or worktree removal elsewhere rebuilds every long-running server and leaks native memory.
const rolldownWatchExclude = [/[\\/]node_modules[\\/]/];

const buildSourcemap: boolean | "hidden" =
  sourcemapEnv === "0" || sourcemapEnv === "false"
    ? false
    : sourcemapEnv === "hidden"
      ? "hidden"
      : true;

const unitTestProject = {
  extends: true,
  resolve: { alias: [{ find: /^gt-react$/, replacement: "gt-react/testing" }] },
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: [
      "./test/i18n.ts",
      "../../packages/shared/src/testing/longTempDir.ts",
      "../../packages/shared/src/testing/providerEnv.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
  },
} satisfies TestProjectInlineConfiguration;

// Starting the browser project costs several seconds; skip whichever project
// a run of named test files does not need.
const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.tsx?$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.tsx?$/.test(file));

// Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under inherited strictPort.
// Stay below ephemeral ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

// Requests under this path never answer, so a test can hold a download open without CDP Fetch
// interception (Fetch.enable can reply before the test frame's requests pass through it).
function pendingResponsePlugin(): Plugin {
  return {
    name: "t3code:test-pending-response",
    configureServer(server) {
      server.middlewares.use("/__test-pending/", () => {});
    },
  };
}

const browserTestProject = {
  extends: true,
  plugins: [pendingResponsePlugin()],
  // Pre-bundle lazy browser and worker dependencies to avoid mid-run reloads.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@base-ui/react/autocomplete",
      "@effect/vitest",
      "@pierre/diffs/ssr",
      "effect/testing",
      "saxes",
      "@noble/ciphers/aes.js",
      "@noble/hashes/hmac.js",
      "@noble/hashes/legacy.js",
      "@noble/hashes/pbkdf2.js",
      "@noble/hashes/sha2.js",
      "@noble/hashes/utils.js",
      "@betteroffice/docx/editor",
      "@betteroffice/docx/layout",
      "@betteroffice/docx/layout/render",
      "@betteroffice/docx/yrs",
      "@betteroffice/fonts",
      "@betteroffice/pptx",
      "@betteroffice/xlsx",
      "@betteroffice/xlsx/headless",
      "fast-xml-parser",
      "parse5",
      "entities",
      "dompurify",
      "jszip",
      "pdfjs-dist",
      "sql.js",
      "tiff",
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: ["./test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      // On headless macOS (no active display), Chromium's out-of-process GPU process stalls rAF.
      provider: playwright(
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Vite config runs at Node startup outside Effect runtime
        process.platform === "darwin"
          ? { launchOptions: { args: ["--in-process-gpu"] } }
          : undefined,
      ),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // A press held across a render: userEvent only offers whole clicks.
        pointerDown: async ({ page }) => {
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

function resolveDevProxyTarget(
  backendPort: string | undefined,
  backendHost: string | undefined,
  wsUrl: string | undefined,
): string | undefined {
  const port = Number(backendPort?.trim());
  if (Number.isInteger(port) && port > 0) {
    // Numeric: a `localhost` target can reach another account's listener on the other family.
    const normalized = backendHost?.trim().replace(/^\[|\]$/gu, "");
    // A `::` wildcard can be IPv6-only (bindv6only), but it always answers on ::1.
    const loopback = normalized === "::1" || normalized === "::" ? "[::1]" : "127.0.0.1";
    return `http://${loopback}:${port}/`;
  }

  // dev:desktop connects directly to the backend; derive its target from the explicit WebSocket URL.
  if (!wsUrl) {
    return undefined;
  }

  try {
    const url = new URL(wsUrl);
    if (url.protocol === "ws:") {
      url.protocol = "http:";
    } else if (url.protocol === "wss:") {
      url.protocol = "https:";
    }
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

const devProxyTarget = resolveDevProxyTarget(
  process.env.T3CODE_PORT,
  process.env.T3CODE_HOST,
  configuredWsUrl,
);

// Brotli quality 5 encodes in hundreds of ms; default quality 11 would replace transfer stalls with encode stalls.
function devCompressionPlugin(): Plugin {
  return {
    name: "t3code:dev-compression",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(
        compression({
          brotli: { params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 5 } },
        }) as unknown as Connect.NextHandleFunction,
      );
    },
  };
}

// Vite module ids use forward slashes, even on Windows.
const MAIN_MODULE_ID = normalizePath(`${import.meta.dirname}/src/main.tsx`);
const HTML_ENTRY_MODULE_ID = normalizePath(`${import.meta.dirname}/src/bootstrap.ts`);
const NODE_MODULES_PATH = /[\\/]node_modules[\\/]/;

// The modules a root statically imports, directly or not, walked once per chunking pass.
function staticImportsOf(rootId: string, { stopAtDependencies = false } = {}) {
  // Rolldown recreates module info per chunking pass (watch rebuilds), so it keys the cache.
  const byPass = new WeakMap<object, ReadonlySet<string>>();
  return (graph: {
    getModuleInfo(id: string): { readonly importedIds: readonly string[] } | null;
  }): ReadonlySet<string> => {
    const root = graph.getModuleInfo(rootId);
    if (!root) return new Set();
    const cached = byPass.get(root);
    if (cached) return cached;
    const seen = new Set<string>();
    const pending = [...root.importedIds];
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (stopAtDependencies && NODE_MODULES_PATH.test(id)) continue;
      pending.push(...(graph.getModuleInfo(id)?.importedIds ?? []));
    }
    byPass.set(root, seen);
    return seen;
  };
}

const htmlEntryImports = staticImportsOf(HTML_ENTRY_MODULE_ID);
// importedIds are unlinked, so walking into a package would take every re-export of its
// barrel. Stop at each package's entry and let Rolldown link from there.
const mainSourceImports = staticImportsOf(MAIN_MODULE_ID, { stopAtDependencies: true });

// A static import cycle between chunks can run a chunk before the values it imports exist,
// which blanks the app at boot. Fail the build instead of shipping it.
function chunkCycleGuardPlugin(): Plugin {
  return {
    name: "t3code:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: string[]) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) {
          this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`);
        }
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

// These load on demand. One static import from a cold-load chunk would ship them to every visit
// without any visible change, so fail the build when a cold-load chunk statically reaches one.
const COLD_LOAD_ROOT_MODULES = [
  MAIN_MODULE_ID,
  "/src/routes/_chat.index.tsx?tsr-split=component",
  "/src/components/ThreadRouteView.tsx",
  "/src/components/ChatMarkdown.tsx",
];
const ON_DEMAND_MODULES = [
  "/src/cloud/OpenConnectManagedAuthShell.tsx",
  "/node_modules/dompurify/",
  "/node_modules/unbash/",
  "/node_modules/react-day-picker/",
  "/src/components/ThreadTerminalDrawer.tsx",
  "/src/components/pullRequest/PullRequestDetailPanel.tsx",
  "/src/components/issue/IssueDetailPanel.tsx",
  "/src/components/settings/ScheduledTasksSettings.tsx",
  "/src/components/mcp/UseInAnotherAppDialog.tsx",
  "/src/components/cloud/ConnectOnboardingDialog.tsx",
  "/src/components/HostedEmptyState.tsx",
  "/src/components/chat/SecretRequestCard.tsx",
  "/src/components/chat/LinkRequestCard.tsx",
  "/src/components/device/DeviceSetup.tsx",
  "/src/components/files/AttachmentFilePreview.tsx",
  "/src/components/usage/UsageLimits.tsx",
  "/src/components/DiffWorkerPoolProvider.tsx",
  "/@pierre/diffs/dist/components/FileDiff.js",
];

/** The chunks a first visit to a thread downloads: each root's chunk and all it statically imports. */
function coldLoadChunks(bundle: Rolldown.OutputBundle): ReadonlySet<string> {
  const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
  const reached = new Set<string>();
  const visit = (fileName: string) => {
    if (reached.has(fileName)) return;
    reached.add(fileName);
    const chunk = bundle[fileName];
    if (chunk?.type === "chunk") for (const imported of chunk.imports) visit(imported);
  };
  for (const root of COLD_LOAD_ROOT_MODULES) {
    const chunk = chunks.find((candidate) =>
      candidate.moduleIds.some((id) => normalizePath(id).endsWith(root)),
    );
    if (!chunk) throw new Error(`No chunk contains cold-load root ${root}`);
    visit(chunk.fileName);
  }
  return reached;
}

function onDemandModuleGuardPlugin(): Plugin {
  return {
    name: "t3code:on-demand-module-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const reached = coldLoadChunks(bundle);
      for (const fileName of reached) {
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") continue;
        const moduleId = chunk.moduleIds
          .map(normalizePath)
          .find((id) => ON_DEMAND_MODULES.some((pattern) => id.includes(pattern)));
        if (moduleId) this.error(`On-demand module ${moduleId} is in cold-load chunk ${fileName}`);
      }
    },
  };
}

// Vite emits every `new URL("x.wasm", import.meta.url)` it sees before tree-shaking, so engines we
// never call (Office "lean" and preflight WASM) still ship in every server archive. A hashed name can
// only be loaded by output that spells it; unhashed ones (PDF.js decoders) are looked up by name.
function dropUnreferencedAssetsPlugin(): Plugin {
  return {
    name: "t3code:drop-unreferenced-assets",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const files = Object.values(bundle);
      const candidates = files
        .filter(
          (file) =>
            file.type === "asset" &&
            /\.(?:wasm|m?js)$/.test(file.fileName) &&
            !file.names.some((name) => file.fileName.endsWith(`/${name}`)),
        )
        .map(({ fileName }) => ({
          fileName,
          name: fileName.slice(fileName.lastIndexOf("/") + 1),
          referencedBy: new Set<string>(),
        }));
      if (candidates.length === 0) return;

      // A suffix lookup lets us check each extension occurrence without rescanning the bundle per asset.
      const suffixLength = candidates.reduce(
        (length, { name }) => Math.min(length, name.length),
        12,
      );
      const candidatesBySuffix = new Map<string, typeof candidates>();
      for (const candidate of candidates) {
        const suffix = candidate.name.slice(-suffixLength);
        const matches = candidatesBySuffix.get(suffix);
        if (matches) matches.push(candidate);
        else candidatesBySuffix.set(suffix, [candidate]);
      }

      const decoder = new TextDecoder();
      for (const file of files) {
        const content = file.type === "chunk" ? file.code : file.source;
        if (
          typeof content !== "string" &&
          !/\.(?:m?js|css|html|json|webmanifest)$/.test(file.fileName)
        )
          continue;

        const source = typeof content === "string" ? content : decoder.decode(content);
        for (const match of source.matchAll(/\.(?:wasm|m?js)/g)) {
          const end = match.index + match[0].length;
          const matches = candidatesBySuffix.get(source.substring(end - suffixLength, end));
          for (const candidate of matches ?? []) {
            if (candidate.fileName !== file.fileName && source.endsWith(candidate.name, end)) {
              candidate.referencedBy.add(file.fileName);
            }
          }
        }
      }

      let removed = true;
      while (removed) {
        removed = false;
        for (const candidate of candidates) {
          const referenced = Array.from(candidate.referencedBy).some(
            (fileName) => fileName in bundle,
          );
          if (referenced || !(candidate.fileName in bundle)) continue;
          delete bundle[candidate.fileName];
          delete bundle[`${candidate.fileName}.map`];
          removed = true;
        }
      }
    },
  };
}

// @betteroffice/fonts-cjk lists each CJK face twice: whole (`<Face>.otf.zst`) and as progressive
// slices (`<Face>/...`), 27 MB each. Our Office previews hand the engines whole faces through
// `loadBundledFontBytes` and never a sliced provider, so only the whole files are ever fetched.
const CJK_SLICE_ENTRY = /^[ \t]*"[^"\n/]+\/[^"\n]*": \(\) => new URL\([^\n]*\),?[ \t]*$/gm;
function wholeCjkFontsOnlyPlugin(): Plugin {
  return {
    name: "t3code:whole-cjk-fonts-only",
    transform(code, id) {
      if (!/[/\\]@betteroffice[/\\]fonts-cjk[/\\]dist[/\\]index\.js$/.test(id)) return;
      const stripped = code.replace(CJK_SLICE_ENTRY, "");
      if (stripped === code) this.warn("found no CJK font slice entries to drop");
      return { code: stripped, map: null };
    },
  };
}

// Bundled dev never evicts emitted files from memory (vitejs/vite#23781), so hashed names keep
// a copy of every changed chunk from every rebuild. Fixed names overwrite the previous copy.
function bundledDevStableNamesPlugin(): Plugin {
  return {
    name: "t3code:bundled-dev-stable-names",
    apply: "serve",
    outputOptions: (options) => ({
      ...options,
      chunkFileNames: "assets/[name].js",
      assetFileNames: "assets/[name][extname]",
    }),
  };
}

// Stamps index.html's title with the name branding.ts resolves once the app
// loads, so a tab opens on the right channel instead of flashing another's.
// Desktop swaps in its injected branding from an inline script in index.html.
function bootstrapTitlePlugin(): Plugin {
  let development = false;
  return {
    name: "t3code:bootstrap-title",
    configResolved(config) {
      // The same flag Vite exposes to the app as import.meta.env.DEV.
      development = !config.isProduction;
    },
    transformIndexHtml(html) {
      const stageLabel = resolveWebAppStageLabel({
        hostedAppChannel: configuredHostedAppChannel,
        development,
      });
      const title = formatAppDisplayName({ baseName: "mncode", stageLabel });
      return html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`);
    },
  };
}

// Allow Tailnet hosts for sharing; Tailscale-controlled DNS prevents attacker rebinding.
const configuredAllowedHosts = (process.env.T3CODE_DEV_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);
const allowedHosts = [".ts.net", ...configuredAllowedHosts];

export default defineConfig(({ command, mode }) => {
  // `vp dev` and `--built` dev pair this client with a server run from source, which reports the
  // manifest version. Only a production build is paired with a packed server.
  const configuredAppVersion =
    process.env.APP_VERSION?.trim() ||
    (command === "build" && !builtDev
      ? resolveTaggedSourceVersion(`${import.meta.dirname}/../..`, pkg.version)
      : pkg.version);
  return {
    run: {
      tasks: {},
    },
    assetsInclude: ["**/*.wasm"],
    plugins: [
      bootstrapTitlePlugin(),
      devCompressionPlugin(),
      desktopFrontendPlugin(),
      chunkCycleGuardPlugin(),
      onDemandModuleGuardPlugin(),
      prebuiltBrotliPlugin(coldLoadChunks),
      dropUnreferencedAssetsPlugin(),
      wholeCjkFontsOnlyPlugin(),
      builtDev
        ? undefined
        : thirdPartyLicensesPlugin({
            bundleName: "web",
            configFile: new URL("../../third-party-licenses.config.json", import.meta.url),
            packageManifests: [
              { bundle: "web", path: new URL("./package.json", import.meta.url) },
              { bundle: "server", path: new URL("../server/package.json", import.meta.url) },
              { bundle: "desktop", path: new URL("../desktop/package.json", import.meta.url) },
            ],
          }),
      tanstackRouter({ autoCodeSplitting: true }),
      // Precompute before React Compiler, without loading GT's compiler in dev or tests (generaltranslation/gt#3093).
      command === "build"
        ? import("@generaltranslation/compiler").then(({ vite }) => vite())
        : undefined,
      react({ compiler: true }),
      tailwindPlugins(bundledDev),
      warmBundledDevPlugin(),
      bundledDev ? bundledDevStableNamesPlugin() : undefined,
    ],
    optimizeDeps: {
      include: [
        "@pierre/diffs",
        "@pierre/diffs/edit",
        "@pierre/diffs/react",
        "@pierre/diffs/worker/worker.js",
        "@t3tools/client-runtime > @zip.js/zip.js/index-native.cjs",
        "effect/Array",
        "effect/Order",
        "react-dom/client",
      ],
    },
    define: {
      "import.meta.env.VITE_WS_URL": JSON.stringify(configuredWsUrl ?? ""),
      // Override .env URLs with empty values in single-origin dev so clients use window.location.origin.
      "import.meta.env.VITE_HTTP_URL": JSON.stringify(configuredHttpUrl ?? ""),
      "import.meta.env.VITE_T3CODE_RELAY_URL": JSON.stringify(configuredRelayUrl),
      "import.meta.env.VITE_OPENCONNECT_CLI_CLIENT_ID": JSON.stringify(
        configuredOpenConnectCliClientId,
      ),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_URL": JSON.stringify(configuredRelayTracingUrl),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET": JSON.stringify(
        configuredRelayTracingDataset,
      ),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN": JSON.stringify(configuredRelayTracingToken),
      "import.meta.env.VITE_HOSTED_APP_URL": JSON.stringify(configuredHostedAppUrl ?? ""),
      "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify(configuredHostedAppChannel),
      "import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY": JSON.stringify(
        configuredDesktopUpdateRepository,
      ),
      "import.meta.env.VITE_RELEASE_CHANNEL": JSON.stringify(configuredReleaseChannel),
      "import.meta.env.APP_VERSION": JSON.stringify(configuredAppVersion),
    },
    resolve: {
      tsconfigPaths: true,
      dedupe: ["react", "react-dom"],
    },
    // Dev transforms default to esnext, so Safari gets `using` it cannot parse.
    // Mirror the build's baseline-widely-available list; Oxc lowers `using` for
    // chrome111 (its compat data has no Safari entry, so safari16.4 alone won't).
    oxc: {
      target: ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"],
    },
    experimental: {
      bundledDev,
    },
    server: {
      host,
      port,
      strictPort: true,
      allowedHosts,
      // Warm the module graph before first request to avoid serial import transforms over tailnet.
      // Bundled dev ignores this; warmBundledDevPlugin handles it there.
      warmup: {
        clientFiles: ["./src/main.tsx"],
      },
      watch: { exclude: rolldownWatchExclude },
      // Tests render against an in-process fake environment; a session's T3CODE_PORT would route them to a live server.
      ...(devProxyTarget && mode !== "test"
        ? {
            // Share prefixes with the backend catch-all so the proxy and 404 lists cannot drift.
            proxy: Object.fromEntries(
              DEV_PROXIED_PATH_PREFIXES.map((prefix) => [
                prefix,
                {
                  target: devProxyTarget,
                  // Keep the client's Host: OAuth metadata, cookie Origin checks and DPoP proofs
                  // all compare against the URL the client used.
                  changeOrigin: false,
                  ...(prefix === "/ws" || prefix === "/api" ? { ws: true } : {}),
                },
              ]),
            ),
          }
        : {}),
      // Electron needs an explicit HMR host; elsewhere derive it from page origin for Tailscale/LAN.
      ...(explicitHost
        ? {
            hmr: {
              protocol: "ws",
              host: explicitHost,
              clientPort: port,
            },
          }
        : {}),
    },
    // Tailwind needs devSourcemap to avoid Rolldown SOURCEMAP_BROKEN on sourcemapped builds.
    css: {
      devSourcemap: buildSourcemap !== false,
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      manifest: true,
      sourcemap: buildSourcemap,
      ...(builtDev ? { watch: { exclude: rolldownWatchExclude } } : {}),
      rolldownOptions: {
        input: ["index.html", "epub-preview.html"],
        output: {
          codeSplitting: {
            // Default splitting cuts main's static closure into ~230 chunks that every cold load
            // requests at once, a round trip each on HTTP/1.1 remote links. All of it loads
            // before first render anyway, so grouping it costs no bytes. Third-party code gets
            // its own chunk, which changes less often between releases.
            groups: [
              {
                // Claimed first so the boot group never swallows them: bootstrap's chunk-error
                // guard must not wait on the boot download.
                name: (moduleId, graph) =>
                  htmlEntryImports(graph).has(moduleId) ? "boot-guard" : null,
                debugName: "boot-guard",
                priority: 3,
              },
              {
                name: (moduleId, graph) =>
                  NODE_MODULES_PATH.test(moduleId) && mainSourceImports(graph).has(moduleId)
                    ? "boot-vendor"
                    : null,
                debugName: "boot-vendor",
                priority: 2,
              },
              {
                // Rolldown adds each captured module's linked dependencies, so a barrel
                // contributes only the exports main uses.
                name: (moduleId, graph) =>
                  graph.getModuleInfo(MAIN_MODULE_ID)?.importedIds.includes(moduleId)
                    ? "boot"
                    : null,
                debugName: "boot",
                priority: 1,
              },
            ],
          },
          // PDF.js resolves decoder modules and ICC data relative to wasmUrl.
          assetFileNames: (asset) =>
            asset.originalFileNames.some((path) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(path))
              ? `assets/pdfjs-${pdfjsPkg.version}/[name][extname]`
              : "assets/[name]-[hash][extname]",
        },
      },
    },
    worker: { format: "es", plugins: () => [wholeCjkFontsOnlyPlugin()] },
    test: {
      projects: [
        ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
        ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
      ],
    },
  };
});
