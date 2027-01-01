// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vite build-time plugin runs outside the Effect runtime.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vite build-time plugin runs outside the Effect runtime.
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import compression from "compression";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, type Connect, type Plugin } from "vite-plus";
import * as Hash from "effect/Hash";
import pkg from "./package.json" with { type: "json" };
import pdfjsPkg from "pdfjs-dist/package.json" with { type: "json" };

import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";

import { cliTestFiles } from "../../scripts/lib/cli-test-files";
import { loadRepoEnv } from "../../scripts/lib/public-config";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version";
import { testWorkerLimit } from "../../packages/shared/src/testing/workerLimit";
import { thirdPartyLicensesPlugin } from "../../scripts/lib/third-party-licenses";
import { desktopFrontendPlugin } from "./vite/desktopFrontend";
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
const configuredRelayUrl = repoEnv.VITE_T3CODE_RELAY_URL?.trim() || "";
const configuredClerkPublishableKey = repoEnv.VITE_CLERK_PUBLISHABLE_KEY?.trim() || "";
const configuredClerkJwtTemplate = repoEnv.VITE_CLERK_JWT_TEMPLATE?.trim() || "";
const configuredClerkCliOAuthClientId = repoEnv.VITE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || "";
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
      provider: playwright(),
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
        // userEvent.wheel moves to its target first; this scrolls whatever is under the mouse.
        pointerWheel: async ({ page }, deltaY: number) => {
          await page.mouse.wheel(0, deltaY);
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
// Production exclusively uses @pierre/highlights (PREFERRED_HIGHLIGHTER = "highlights"), so
// @pierre/diffs Shiki backend fallback and its ~200 Shiki language chunks per bundle are unreachable.
// Apply only on build so unit tests exercising shiki-wasm continue to resolve Shiki.
const SHIKI_BACKEND_IMPORT =
  /const \{ ShikiHighlighter \} = await import\("\.(?:\/backends)?\/shiki(?:-[^"]+)?\.js"\);\s*return await ShikiHighlighter\.create\(resolvedType\);/;
const SHIKI_LANGS_IMPORT = /const \{ bundledLanguages \} = await import\("shiki\/langs"\);/;
function highlightsOnlyPlugin(): Plugin {
  return {
    name: "t3code:highlights-only",
    apply: "build",
    transform(code, id) {
      if (
        /[/\\]@pierre[/\\]diffs[/\\]dist[/\\](?:highlighter[/\\]shared_highlighter|worker[/\\]workerHandlers-[^/\\]+)\.js$/.test(
          id,
        )
      ) {
        let stripped = code.replace(
          SHIKI_BACKEND_IMPORT,
          `throw new Error(\`Unsupported highlighter backend in production build: \${resolvedType}\`);`,
        );
        if (stripped === code) this.warn(`found no Shiki backend import to drop in ${id}`);
        stripped = stripped.replace(
          /(const \{ HighlightsHighlighter \} = await import\("\.(?:\/backends)?\/highlights(?:-[^"]+)?\.js"\);)/,
          'if (!(await import("@pierre/highlights"))) throw new Error("highlights missing"); $1',
        );
        return { code: stripped, map: null };
      }
      if (
        /[/\\]@pierre[/\\]diffs[/\\]dist[/\\]highlighter[/\\]languages[/\\]resolveLanguage\.js$/.test(
          id,
        )
      ) {
        const stripped = code.replace(SHIKI_LANGS_IMPORT, "const bundledLanguages = {};");
        if (stripped === code) this.warn(`found no Shiki langs import to drop in ${id}`);
        return { code: stripped, map: null };
      }
      return undefined;
    },
  };
}

// Vite builds ?worker entries in an isolated child bundle, emitting a second ~437 kB copy of
// @pierre/highlights beside the main build. Both are pure standalone ESM chunks with identical
// exports, so repoint the worker chunk to the main build copy and drop the duplicate asset.
function exportSignature(source: string): string | null {
  const match = /export\{([^}]+)\}/.exec(source);
  if (!match) return null;
  return match[1]!
    .split(",")
    .map((part) =>
      part
        .trim()
        .split(/\s+as\s+/)
        .pop()!,
    )
    .sort()
    .join(",");
}
function dedupeHighlightsPlugin(): Plugin {
  return {
    name: "t3code:dedupe-highlights",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const mainChunk = Object.values(bundle).find(
        (item) =>
          item.type === "chunk" &&
          item.moduleIds.some((id) =>
            /[/\\]@pierre[/\\]highlights[/\\]dist[/\\]default\.js$/.test(id),
          ) &&
          item.moduleIds.every((id) => /[/\\]@pierre[/\\]highlights[/\\]/.test(id)),
      );
      if (!mainChunk || mainChunk.type !== "chunk") return;
      const mainExports = exportSignature(mainChunk.code);
      if (!mainExports) return;
      const mainBase = mainChunk.fileName.slice(mainChunk.fileName.lastIndexOf("/") + 1);

      const decoder = new TextDecoder();
      const dupAssets = Object.values(bundle).filter(
        (item) =>
          item.type === "asset" &&
          /^assets\/(?:default|pierre-highlights)-[^/]+\.js$/.test(item.fileName) &&
          item.fileName !== mainChunk.fileName,
      );
      for (const dup of dupAssets) {
        if (dup.type !== "asset") continue;
        const dupText = typeof dup.source === "string" ? dup.source : decoder.decode(dup.source);
        if (exportSignature(dupText) !== mainExports) continue;
        const dupBase = dup.fileName.slice(dup.fileName.lastIndexOf("/") + 1);
        let rewritten = false;
        for (const item of Object.values(bundle)) {
          if (item.type !== "asset" || !item.fileName.endsWith(".js")) continue;
          const text = typeof item.source === "string" ? item.source : decoder.decode(item.source);
          if (!text.includes(dupBase)) continue;
          item.source = text.replaceAll(dupBase, mainBase);
          rewritten = true;
        }
        if (rewritten) {
          delete bundle[dup.fileName];
          delete bundle[`${dup.fileName}.map`];
        }
      }
    },
  };
}

// Consolidate all app-imported lucide-react icons through a single virtual barrel during build
// so Rolldown emits one shared icon chunk instead of ~90 tiny micro-chunks (while keeping the
// ~1,200 picker-only icons inside the lazy lucideIconByName chunk).
const LUCIDE_USED_VIRTUAL_ID = "\0t3code:lucide-used-icons";
function resolveUsedLucideExports(): {
  readonly entries: ReadonlyArray<{
    readonly exportName: string;
    readonly relFile: string;
  }>;
  readonly watchedFiles: ReadonlyArray<string>;
} {
  const srcRoot = NodePath.resolve(import.meta.dirname, "src");
  const entryPath = NodePath.resolve(
    import.meta.dirname,
    "node_modules/lucide-react/dist/esm/lucide-react.js",
  );
  const usedExportNames = new Set<string>();
  const watchedFiles: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (
        /\.tsx?$/.test(entry.name) &&
        !/\.test\./.test(entry.name) &&
        !full.endsWith("lucideIconByName.ts")
      ) {
        watchedFiles.push(full);
        const text = NodeFS.readFileSync(full, "utf8");
        for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']lucide-react["']/g)) {
          for (const part of m[1]!.split(",")) {
            const clean = part.trim().replace(/^type\s+/, "");
            const name = clean.split(/\s+as\s+/)[0]?.trim();
            if (name) usedExportNames.add(name);
          }
        }
      }
    }
  };
  walk(srcRoot);
  const resolved: Array<{ readonly exportName: string; readonly relFile: string }> = [];
  if (NodeFS.existsSync(entryPath)) {
    const entrySrc = NodeFS.readFileSync(entryPath, "utf8");
    for (const m of entrySrc.matchAll(/export\s*\{([^}]+)\}\s*from\s*'\.\/([^']+)'/g)) {
      const relFile = m[2]!;
      for (const spec of m[1]!.split(",")) {
        const exported = spec
          .trim()
          .split(/\s+as\s+/)
          .pop()
          ?.trim();
        if (exported && usedExportNames.has(exported)) {
          resolved.push({ exportName: exported, relFile });
        }
      }
    }
  }
  return { entries: resolved, watchedFiles };
}
function consolidateLucideIconsPlugin(): Plugin {
  const esmDir = NodePath.resolve(import.meta.dirname, "node_modules/lucide-react/dist/esm");
  let virtualSource: string | null = null;
  return {
    name: "t3code:consolidate-lucide-icons",
    apply: "build",
    enforce: "pre",
    buildStart() {
      virtualSource = null;
    },
    watchChange(id) {
      if (/\.tsx?$/.test(id)) {
        virtualSource = null;
      }
    },
    resolveId(source, importer) {
      if (source !== "lucide-react" || !importer) return null;
      if (importer === LUCIDE_USED_VIRTUAL_ID || importer.endsWith("lucideIconByName.ts"))
        return null;
      if (/[/\\]node_modules[/\\]/.test(importer)) return null;
      return LUCIDE_USED_VIRTUAL_ID;
    },
    load(id) {
      if (id !== LUCIDE_USED_VIRTUAL_ID) return null;
      if (virtualSource === null) {
        const { entries, watchedFiles } = resolveUsedLucideExports();
        for (const file of watchedFiles) {
          this.addWatchFile(file);
        }
        const fileToVar = new Map<string, string>();
        const imports: string[] = [];
        const bindings: string[] = [];
        for (const { exportName, relFile } of entries) {
          let varName = fileToVar.get(relFile);
          if (!varName) {
            varName = `_i${fileToVar.size}`;
            fileToVar.set(relFile, varName);
            const abs = NodePath.join(esmDir, relFile).replaceAll("\\", "/");
            imports.push(`import ${varName} from ${JSON.stringify(abs)};`);
          }
          bindings.push(`${exportName}: ${varName}`);
        }
        const exportsList = entries.map(
          ({ exportName }) => `export const ${exportName} = _icons.${exportName};`,
        );
        virtualSource = [
          ...imports,
          `const _icons = { ${bindings.join(", ")} };`,
          ...exportsList,
          "",
        ].join("\n");
      }
      return virtualSource;
    },
  };
}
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
      const title = formatAppDisplayName({ baseName: "T3 Code", stageLabel });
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
      tasks: {
        test: {
          command: "vp test run --passWithNoTests --project unit --project browser",
          cache: {
            // Vitest reads and rewrites these caches while running otherwise unchanged tests.
            input: [
              { auto: true },
              "!**/node_modules/.vite/**",
              "!**/node_modules/.vitest-cache/**",
            ],
            output: [],
            untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
          },
        },
      },
    },
    assetsInclude: ["**/*.wasm"],
    plugins: [
      bootstrapTitlePlugin(),
      devCompressionPlugin(),
      desktopFrontendPlugin(),
      chunkCycleGuardPlugin(),
      dropUnreferencedAssetsPlugin(),
      dedupeHighlightsPlugin(),
      highlightsOnlyPlugin(),
      consolidateLucideIconsPlugin(),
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
        "@clerk/clerk-js",
        "@clerk/react/internal",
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
      "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": JSON.stringify(configuredClerkPublishableKey),
      "import.meta.env.VITE_CLERK_JWT_TEMPLATE": JSON.stringify(configuredClerkJwtTemplate),
      "import.meta.env.VITE_CLERK_CLI_OAUTH_CLIENT_ID": JSON.stringify(
        configuredClerkCliOAuthClientId,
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
          // PDF.js resolves decoder modules and ICC data relative to wasmUrl.
          assetFileNames: (asset) =>
            asset.originalFileNames.some((path) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(path))
              ? `assets/pdfjs-${pdfjsPkg.version}/[name][extname]`
              : "assets/[name]-[hash][extname]",
        },
      },
    },
    worker: { format: "es", plugins: () => [highlightsOnlyPlugin(), wholeCjkFontsOnlyPlugin()] },
    test: {
      ...testWorkerLimit(),
      projects: [
        ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
        ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
      ],
    },
  };
});
