import * as NodeURL from "node:url";

import { vite as gtCompiler } from "@generaltranslation/compiler";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import * as Hash from "effect/Hash";
import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";

import { cliTestFiles } from "../../scripts/lib/cli-test-files";
import { thirdPartyLicensesPlugin } from "../../scripts/lib/third-party-licenses";
import { desktopFrontendPlugin } from "../web/vite/desktopFrontend";
import webPkg from "../web/package.json" with { type: "json" };
import { loadRepoEnv } from "../../scripts/lib/public-config";

// T3 Connect's public identifiers from the repo root .env, as apps/web reads them.
const repoEnv = loadRepoEnv();
const publicEnv = (name: string) => JSON.stringify(repoEnv[name]?.trim() || "");

// The workspace's own modules, which declare only components, schemas and helpers at top level.
const WORKSPACE_SOURCE = /\/(apps\/web-effect|packages\/[^/]+)\/src\//;

const port = Number(process.env.PORT ?? 5744);
const explicitHost = process.env.HOST?.trim();
const serverPort = process.env.T3CODE_PORT?.trim() || process.env.T3CODE_SERVER_PORT?.trim();
const devProxyTarget =
  process.env.T3CODE_DEV_PROXY_TARGET?.trim() ||
  (serverPort ? `http://127.0.0.1:${serverPort}` : "http://127.0.0.1:3773");

// Effect's dist marks its top-level calls `#__PURE__`; the workspace's TypeScript doesn't, so
// every unused `Schema.Struct(...)`, layer or memory fixture shipped and ran at startup. Marks
// top-level calls rooted in an `effect`/`@effect/*` import, `.pipe(...)`-style calls, and calls
// of a top-level arrow returning one (`makeMemory`). Other calls keep their side effects.
interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}
const child = (node: AstNode, key: string) => node[key] as AstNode;
const nameOf = (node: AstNode) => node["name"] as string;

const PURE = "/*#__PURE__*/ ";
const PURE_METHODS = new Set(["pipe", "annotate", "annotateKey", "check", "brand"]);
const PURE_CONSTRUCTORS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "ClassBody",
]);

const rootIdentifier = (node: AstNode): string | null => {
  let current = node;
  for (;;) {
    if (current.type === "Identifier") return nameOf(current);
    if (current.type === "MemberExpression") current = child(current, "object");
    else if (current.type === "CallExpression") current = child(current, "callee");
    else if (current.type === "ParenthesizedExpression") current = child(current, "expression");
    else return null;
  }
};

const pureTopLevelCalls = (include: RegExp): Plugin => ({
  name: "t3-pure-top-level-calls",
  apply: "build",
  enforce: "post",
  transform(code, id) {
    if (!include.test(id) || !/\.ts$/.test(id.replace(/\?.*$/, ""))) return null;
    const body = (this.parse(code) as unknown as AstNode)["body"] as ReadonlyArray<AstNode>;
    const effectish = new Set<string>();
    for (const statement of body) {
      if (statement.type !== "ImportDeclaration") continue;
      if (!/^(effect|@effect\/)/.test(child(statement, "source")["value"] as string)) continue;
      for (const specifier of statement["specifiers"] as ReadonlyArray<AstNode>) {
        effectish.add(nameOf(child(specifier, "local")));
      }
    }
    const factories = new Set<string>();
    const marked: Array<AstNode> = [];
    const eligible = (call: AstNode): boolean => {
      const callee = child(call, "callee");
      if (call.type === "NewExpression") {
        return callee.type === "Identifier" && PURE_CONSTRUCTORS.has(nameOf(callee));
      }
      if (
        callee.type === "MemberExpression" &&
        callee["computed"] !== true &&
        PURE_METHODS.has(nameOf(child(callee, "property")))
      ) {
        return true;
      }
      const root = rootIdentifier(callee);
      return (
        root !== null &&
        (effectish.has(root) || (callee.type === "Identifier" && factories.has(root)))
      );
    };
    const visit = (node: unknown): void => {
      if (node === null || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      const n = node as AstNode;
      if (typeof n.type !== "string" || FUNCTION_TYPES.has(n.type)) return;
      if ((n.type === "CallExpression" || n.type === "NewExpression") && eligible(n)) {
        marked.push(n);
      }
      for (const key in n) if (key !== "type") visit(n[key]);
    };
    for (const raw of body) {
      const declaration = raw.type === "ExportNamedDeclaration" ? child(raw, "declaration") : null;
      const statement = declaration ?? raw;
      if (statement.type === "VariableDeclaration") {
        for (const declarator of statement["declarations"] as ReadonlyArray<AstNode>) {
          const init = child(declarator, "init");
          const target = child(declarator, "id");
          if (init === null) continue;
          if (
            target.type === "Identifier" &&
            init.type === "ArrowFunctionExpression" &&
            child(init, "body").type === "CallExpression"
          ) {
            const bodyRoot = rootIdentifier(child(init, "body"));
            if (bodyRoot !== null && effectish.has(bodyRoot)) factories.add(nameOf(target));
          }
          visit(init);
          const root = rootIdentifier(init);
          if (target.type === "Identifier" && root !== null && effectish.has(root)) {
            effectish.add(nameOf(target));
          }
        }
      } else if (statement.type === "ClassDeclaration") {
        visit(statement["superClass"]);
      }
    }
    if (marked.length === 0) return null;
    // Calls in one chain share a start (`a.b().c()`); each inner one is parenthesised so its
    // own mark binds to it.
    const inserts: Array<{ readonly at: number; readonly text: string; readonly rank: number }> =
      [];
    const depthAt = new Map<number, number>();
    marked.sort((a, b) => a.start - b.start || b.end - a.end);
    for (const call of marked) {
      const depth = depthAt.get(call.start) ?? 0;
      depthAt.set(call.start, depth + 1);
      if (depth === 0) inserts.push({ at: call.start, text: PURE, rank: 0 });
      else {
        inserts.push({ at: call.start, text: `(${PURE}`, rank: depth });
        inserts.push({ at: call.end, text: ")", rank: -depth });
      }
    }
    inserts.sort((a, b) => b.at - a.at || b.rank - a.rank);
    let out = code;
    for (const insert of inserts) {
      out = out.slice(0, insert.at) + insert.text + out.slice(insert.at);
    }
    return { code: out, map: null };
  },
});

const unitTestProject = {
  extends: true,
  test: {
    name: "unit",
    include: ["src/**/*.test.ts", "stories/**/*.story.ts"],
    exclude: ["src/**/*.browser.test.ts"],
    setupFiles: ["../../packages/shared/src/testing/i18n.ts", "src/test-setup.ts"],
  },
} satisfies TestProjectInlineConfiguration;

// As apps/web's: starting the browser project costs seconds, so a run naming only unit test files
// skips it, and the reverse. Ports are hashed per checkout so parallel worktrees don't collide.
const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.ts$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.ts$/.test(file));
const browserTestApiPort = 24_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

type Point = { readonly x: number; readonly y: number };

const browserTestProject = {
  extends: true,
  // Pre-bundle lazy dependencies (apps/web's image and office workers, the devtools) to avoid mid-run reloads:
  // a reload loads a second copy of effect, so ui parts stop recognizing its element builders.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@effect/vitest",
      "effect/testing",
      // Imported lazily, so the scan never finds it.
      "effect/ui/html/BrowserRouter",
      "@effect/ui-devtools",
      "tiff",
      "@betteroffice/docx/editor",
      "@betteroffice/docx/layout",
      "@betteroffice/docx/layout/render",
      "@betteroffice/docx/yrs",
      "@betteroffice/fonts",
      "@betteroffice/pptx",
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.ts"],
    setupFiles: ["../../packages/shared/src/testing/i18n.ts", "src/test-browser-setup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      // A desktop window, so popups sit beside their triggers instead of flipping below them.
      viewport: { width: 1280, height: 800 },
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test; parked off the page before each one.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // A real pointer path through several points, for hover intent across other elements.
        movePointer: async ({ page }, x: number, y: number, steps: number) => {
          await page.mouse.move(x, y, { steps });
        },
        // Turns the wheel where the pointer is; userEvent.wheel moves to its target first.
        wheelPointer: async ({ page }, deltaY: number) => {
          await page.mouse.wheel(0, deltaY);
        },
        // A press and release where the pointer is, without moving it first as a click would.
        pressPointer: async ({ page }) => {
          await page.mouse.down();
          await page.mouse.up();
        },
        // A press held where the pointer is, for a drag the page changes under before it ends.
        holdPointer: async ({ page }) => {
          await page.mouse.down();
        },
        releasePointer: async ({ page }) => {
          await page.mouse.up();
        },
        // A held press from one point to another, as a drag of a resize handle.
        dragPointer: async ({ page }, from: Point, to: Point, steps: number) => {
          await page.mouse.move(from.x, from.y);
          await page.mouse.down();
          await page.mouse.move(to.x, to.y, { steps });
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

export default defineConfig({
  // The server pairs against apps/web's release version, which this client stands in for.
  define: {
    "import.meta.env.APP_VERSION": JSON.stringify(
      process.env.APP_VERSION?.trim() || webPkg.version,
    ),
    "import.meta.env.VITE_T3CODE_RELAY_URL": publicEnv("VITE_T3CODE_RELAY_URL"),
    "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": publicEnv("VITE_CLERK_PUBLISHABLE_KEY"),
    "import.meta.env.VITE_CLERK_JWT_TEMPLATE": publicEnv("VITE_CLERK_JWT_TEMPLATE"),
    "import.meta.env.VITE_CLERK_CLI_OAUTH_CLIENT_ID": publicEnv("VITE_CLERK_CLI_OAUTH_CLIENT_ID"),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_URL": publicEnv("VITE_RELAY_OTLP_TRACES_URL"),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET": publicEnv("VITE_RELAY_OTLP_TRACES_DATASET"),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN": publicEnv("VITE_RELAY_OTLP_TRACES_TOKEN"),
  },
  plugins: [
    {
      // Each `Effect.fn` captures its definition's stack as it is declared, and startup declares
      // hundreds (about 10 ms); in a minified build those stacks name minified code. Production
      // skips them while the modules evaluate, and keeps full stacks afterwards.
      name: "t3-boot-stack-trace-limit",
      apply: "build",
      transformIndexHtml: () => [
        {
          tag: "script",
          injectTo: "head",
          children:
            "(()=>{const l=Error.stackTraceLimit;Error.stackTraceLimit=0;" +
            'document.addEventListener("DOMContentLoaded",()=>{Error.stackTraceLimit=l},{once:true})})()',
        },
      ],
    },
    // As apps/web: hashes each message template at build time, so the runtime does not.
    { ...gtCompiler(), apply: "build" },
    // Lets the desktop app load this dev server as a custom frontend, as apps/web.
    desktopFrontendPlugin(),
    pureTopLevelCalls(WORKSPACE_SOURCE),
    tailwindcss(),
    thirdPartyLicensesPlugin({
      bundleName: "web",
      configFile: new URL("../../third-party-licenses.config.json", import.meta.url),
      packageManifests: [
        { bundle: "web", path: new URL("./package.json", import.meta.url) },
        { bundle: "server", path: new URL("../server/package.json", import.meta.url) },
        { bundle: "desktop", path: new URL("../desktop/package.json", import.meta.url) },
      ],
    }),
  ],
  resolve: {
    tsconfigPaths: true,
    // lucide's `module` field names a file it doesn't ship, so the resolver falls back to its
    // `main`, one CJS module holding every icon; its real ESM entry lets named imports tree-shake.
    alias: [
      {
        find: /^lucide$/,
        replacement: NodeURL.fileURLToPath(
          new URL("./node_modules/lucide/dist/esm/lucide/src/lucide.js", import.meta.url),
        ),
      },
    ],
  },
  server: {
    host: explicitHost || "localhost",
    port,
    strictPort: false,
    // Electron's app protocol page can't derive the HMR socket from its origin (`ws://app`), so
    // the desktop dev runner names the host; elsewhere the origin works for Tailscale/LAN.
    ...(explicitHost ? { hmr: { protocol: "ws", host: explicitHost, clientPort: port } } : {}),
    proxy: Object.fromEntries(
      DEV_PROXIED_PATH_PREFIXES.map((prefix) => [
        prefix,
        {
          target: devProxyTarget,
          changeOrigin: false,
          ...(prefix === "/ws" || prefix === "/api" ? { ws: true } : {}),
        },
      ]),
    ),
  },
  // Preview workers import their engines on demand, which classic (IIFE) workers cannot split.
  worker: { format: "es" },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      treeshake: {
        // The workspace's modules only declare components, schemas and helpers at their top
        // level, so a module nothing uses is dropped instead of riding along with a barrel
        // (`ui/index.ts`) into the startup chunk. CSS keeps its side effect.
        moduleSideEffects: (id: string) => !(WORKSPACE_SOURCE.test(id) && /\.ts$/.test(id)),
      },
      output: {
        codeSplitting: {
          groups: [
            // An icon the first paint shares with a lazy page would otherwise be its own
            // few-hundred-byte chunk and request; icon modules import nothing.
            {
              name: "icons",
              tags: ["$initial"],
              test: /node_modules[\\/]lucide[\\/]dist[\\/]esm[\\/]lucide[\\/]src[\\/]icons[\\/]/,
              includeDependenciesRecursively: false,
            },
            // The first paint's modules in a few layers instead of 75 chunks cut by which lazy
            // page shares them. Each layer is its own module script, so the browser evaluates
            // `effect` while the app layers still download; one chunk would wait for all of it.
            {
              name: "boot-effect",
              tags: ["$initial"],
              test: /node_modules[\\/]\.pnpm[\\/]effect@/,
            },
            {
              name: "boot-effect-ui",
              tags: ["$initial"],
              test: /node_modules[\\/]\.pnpm[\\/]@effect\+/,
            },
            { name: "boot-vendor", tags: ["$initial"], test: /node_modules/ },
            { name: "boot-contracts", tags: ["$initial"], test: /packages[\\/]contracts[\\/]/ },
            { name: "boot-runtime", tags: ["$initial"], test: /packages[\\/]/ },
            { name: "boot-ui", tags: ["$initial"], test: /src[\\/](ui|lib|i18n|services)[\\/]/ },
            { name: "boot", tags: ["$initial"] },
          ],
        },
      },
    },
  },
  test: {
    projects: [
      ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
      ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
    ],
  },
});
