// oxlint-disable effecttsgo/node-builtin-import -- builds and executes real dev bundles on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import react from "@vitejs/plugin-react";
import { createLogger, createServer, resolveConfig, type Plugin } from "vite-plus";
import { expect, it } from "vite-plus/test";

import { tailwindPlugins } from "../vite/tailwind";
import { warmBundledDevPlugin } from "../vite/warmBundledDev";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

it("initializes React refresh before a shared UI chunk runs in bundled dev", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-bootstrap-"));
  const output = NodePath.join(root, "output");
  let resolveBundle!: (files: Map<string, string>) => void;
  let rejectBundle!: (error: unknown) => void;
  const bundled = new Promise<Map<string, string>>((resolve, reject) => {
    resolveBundle = resolve;
    rejectBundle = reject;
  });
  let server: Awaited<ReturnType<typeof createServer>> | undefined;

  try {
    await NodeFSP.mkdir(NodePath.join(root, "src/lib"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(root, "package.json"), '{"type":"module"}');
    for (const file of [
      "index.html",
      "src/bootstrap.ts",
      "src/lib/bootError.ts",
      "src/lib/chunkReloadGuard.ts",
    ]) {
      await NodeFSP.copyFile(new URL(`../${file}`, import.meta.url), NodePath.join(root, file));
    }
    await NodeFSP.writeFile(
      NodePath.join(root, "src/shared.tsx"),
      "export function Shared() { return <div>ready</div>; }",
    );
    await NodeFSP.writeFile(
      NodePath.join(root, "src/main.tsx"),
      `import { Shared } from "./shared";
export const startup = Promise.resolve().then(() => globalThis.onStarted(Shared()));`,
    );

    server = await createServer({
      configFile: false,
      root,
      publicDir: NodeURL.fileURLToPath(new URL("../public", import.meta.url)),
      logLevel: "silent",
      resolve: {
        alias: { react: NodePath.dirname(NodeURL.fileURLToPath(import.meta.resolve("react"))) },
      },
      experimental: { bundledDev: true },
      plugins: [
        react(),
        {
          name: "capture-bootstrap-bundle",
          buildEnd(error) {
            if (error) rejectBundle(error);
          },
          generateBundle(_options, bundle) {
            resolveBundle(
              new Map(
                Object.values(bundle)
                  .filter((file) => file.type === "chunk")
                  .map((file) => [file.fileName, file.code]),
              ),
            );
          },
        },
      ],
      build: {
        rolldownOptions: {
          experimental: { devMode: { lazy: false } },
          output: {
            codeSplitting: {
              groups: [
                { name: "vendor", test: /node_modules|@react-refresh/, priority: 10 },
                { name: "shared-ui", test: /shared\.tsx$/, includeDependenciesRecursively: false },
              ],
            },
          },
        },
      },
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    for (const [file, code] of await bundled) {
      const target = NodePath.join(output, file);
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      await NodeFSP.writeFile(target, code);
    }

    const runner = NodePath.join(output, "check.mjs");
    await NodeFSP.writeFile(
      runner,
      `import assert from "node:assert/strict";
const started = Promise.withResolvers();
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.document = {
  createElement: () => ({ relList: { supports: () => true } }),
  getElementById: () => null,
};
globalThis.__rolldown_runtime__ = {
  registerGraph() {},
  registerModule() {},
  createModuleHotContext: () => ({ accept() {} }),
};
globalThis.onStarted = started.resolve;
console.error = (_message, error) => started.reject(error);
await import("./assets/index.js");
const element = await started.promise;
assert.equal(element.props.children, "ready");
assert.equal(typeof window.$RefreshReg$, "function");
console.log("App started with React refresh ready.");`,
    );
    const result = await execFile("node", [runner]);
    expect(result.stdout).toContain("App started with React refresh ready.");
  } finally {
    await server?.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("warms startup chunks without lucideIconByName, clears stale output, and honors T3CODE_BUNDLED_DEV_WARMUP", async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-warm-bundled-")),
  );
  const previousWarmup = process.env.T3CODE_BUNDLED_DEV_WARMUP;

  const startFixture = async (
    warmupEnv: string | undefined,
    extraPlugins: ReadonlyArray<Plugin> = [],
  ) => {
    if (warmupEnv === undefined) delete process.env.T3CODE_BUNDLED_DEV_WARMUP;
    else process.env.T3CODE_BUNDLED_DEV_WARMUP = warmupEnv;

    const warmed = Promise.withResolvers<string>();
    const baseLogger = createLogger("silent");
    const customLogger = {
      ...baseLogger,
      info(message: string) {
        if (message.includes("[t3code] pre-bundled ")) warmed.resolve(message);
      },
      warn(message: string) {
        if (message.includes("[t3code] startup chunk warmup failed:")) {
          warmed.reject(new Error(message));
        }
      },
    };
    const server = await createServer({
      configFile: false,
      root,
      customLogger,
      experimental: { bundledDev: true },
      plugins: [warmBundledDevPlugin(), ...extraPlugins],
      server: { host: "127.0.0.1", port: 0 },
    });
    return { server, warmed };
  };

  try {
    await NodeFSP.mkdir(NodePath.join(root, "src/routes"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(root, "src/lib"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(root, "package.json"), '{"type":"module"}');
    await NodeFSP.writeFile(
      NodePath.join(root, "index.html"),
      '<!doctype html><html><body><script type="module" src="/src/bootstrap.ts"></script></body></html>',
    );
    await NodeFSP.writeFile(
      NodePath.join(root, "src/bootstrap.ts"),
      'export const boot = import("./main");',
    );
    await NodeFSP.writeFile(
      NodePath.join(root, "src/main.tsx"),
      [
        'export const chat = () => import("./routes/_chat");',
        'export const icons = () => import("./lib/lucideIconByName");',
      ].join("\n"),
    );
    await NodeFSP.writeFile(
      NodePath.join(root, "src/routes/_chat.tsx"),
      'export const route = "chat";',
    );
    await NodeFSP.writeFile(
      NodePath.join(root, "src/lib/lucideIconByName.ts"),
      'export const icon = "star";',
    );

    // Default mode warms main + _chat (2 chunks), skips lucideIconByName, and flushes stale output.
    const defaultRun = await startFixture(undefined);
    const listeningWithWarmup = defaultRun.server.httpServer?.listenerCount("listening") ?? 0;
    try {
      const watcherChangesBefore = defaultRun.server.watcher.listenerCount("change");
      await defaultRun.server.listen();
      const message = await defaultRun.warmed.promise;
      expect(message).toContain("pre-bundled 2 startup chunks");
      expect(defaultRun.server.watcher.listenerCount("change")).toBe(watcherChangesBefore);
      expect(
        await defaultRun.server.environments.client.bundledDev?.prepareOutputForPageLoad(),
      ).toBe(false);
      const address = defaultRun.server.httpServer?.address();
      const port = address && typeof address === "object" ? address.port : 0;
      const html = await fetch(`http://127.0.0.1:${String(port)}/`, {
        headers: { "Sec-Fetch-Dest": "document" },
      }).then((response) => response.text());
      expect(html).not.toContain("__vite_is_fallback_page__");
    } finally {
      await defaultRun.server.close();
    }

    // "main" mode warms only src/main.tsx and flushes stale output.
    const mainRun = await startFixture("main");
    try {
      await mainRun.server.listen();
      const message = await mainRun.warmed.promise;
      expect(message).toContain("pre-bundled 1 startup chunks");
      expect(await mainRun.server.environments.client.bundledDev?.prepareOutputForPageLoad()).toBe(
        false,
      );
    } finally {
      await mainRun.server.close();
    }

    // Aborts remaining entries on watcher change and cleans up listeners.
    let abortServer: Awaited<ReturnType<typeof createServer>> | undefined;
    const abortRun = await startFixture(undefined, [
      {
        name: "abort-during-main-warmup",
        configureServer(server) {
          abortServer = server;
        },
        load(id) {
          if (id.endsWith("/src/main.tsx")) {
            abortServer?.watcher.emit("change", id);
          }
        },
      },
    ]);
    try {
      const watcherChangesBefore = abortRun.server.watcher.listenerCount("change");
      await abortRun.server.listen();
      const message = await abortRun.warmed.promise;
      expect(message).toContain("pre-bundled 1 startup chunks");
      expect(abortRun.server.watcher.listenerCount("change")).toBe(watcherChangesBefore);
    } finally {
      await abortRun.server.close();
    }

    // "0" mode disables warmup without registering a listening hook.
    const offRun = await startFixture("0");
    try {
      expect(offRun.server.httpServer?.listenerCount("listening")).toBe(listeningWithWarmup - 1);
    } finally {
      await offRun.server.close();
    }
  } finally {
    if (previousWarmup === undefined) delete process.env.T3CODE_BUNDLED_DEV_WARMUP;
    else process.env.T3CODE_BUNDLED_DEV_WARMUP = previousWarmup;
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("reuses cached Tailwind CSS on non-utility edits in bundled dev and invalidates on new utilities or CSS changes", async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tw-cache-")),
  );
  try {
    await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
    await NodeFSP.symlink(
      NodeURL.fileURLToPath(new URL("../node_modules", import.meta.url)),
      NodePath.join(root, "node_modules"),
    );
    await NodeFSP.writeFile(NodePath.join(root, "package.json"), '{"type":"module"}');
    const tokensCssPath = NodePath.join(root, "src/tokens.css");
    const cssPath = NodePath.join(root, "src/index.css");
    const mainPath = NodePath.join(root, "src/main.tsx");
    const baseCss = '@import "tailwindcss";\n@import "./tokens.css";\n';
    await NodeFSP.writeFile(tokensCssPath, ":root { --demo-token: 1px; }\n");
    await NodeFSP.writeFile(cssPath, baseCss);
    await NodeFSP.writeFile(mainPath, 'export const classes = "flex p-4";\n');

    const plugins = tailwindPlugins(true);
    const resolved = await resolveConfig(
      { configFile: false, root, logLevel: "silent", experimental: { bundledDev: true } },
      "serve",
    );
    for (const plugin of plugins) {
      const hook = plugin.configResolved;
      const fn = typeof hook === "function" ? hook : hook?.handler;
      await fn?.call({} as never, resolved);
    }

    const generator = plugins.find((plugin) => plugin.name === "@tailwindcss/vite:generate:serve");
    expect(generator).toBeDefined();
    const transformHook = generator?.transform;
    const transform = typeof transformHook === "function" ? transformHook : transformHook?.handler;
    const watchHook = generator?.watchChange;
    const watchChange = typeof watchHook === "function" ? watchHook : watchHook?.handler;
    expect(transform).toBeTypeOf("function");
    expect(watchChange).toBeTypeOf("function");

    const watchedFiles = new Set<string>();
    const ctx = {
      addWatchFile(file: string) {
        watchedFiles.add(file);
      },
    };
    const runTransform = (code: string) =>
      transform!.call(ctx as never, code, cssPath, {} as never) as Promise<{
        readonly code: string;
      }>;

    // Construct dynamically so Tailwind scanning this test file does not seed apps/web CSS.
    const novelUtility = ["bg", "fuchsia", "950"].join("-");

    // Initial compile builds existing utilities.
    const initial = await runTransform(baseCss);
    expect(initial.code).toContain(".flex");
    expect(initial.code).toContain(".p-4");
    expect(initial.code).not.toContain(`.${novelUtility}`);

    // Non-utility edit + virtual rolldown-lazy proxy notification both hit the cache.
    await NodeFSP.writeFile(
      mainPath,
      'export const hmrMarker123 = "non-utility-string";\nexport const classes = "flex p-4";\n',
    );
    watchChange!.call(ctx as never, `${mainPath}?rolldown-lazy=1`, { event: "update" });
    watchChange!.call(ctx as never, mainPath, { event: "update" });
    const cachedHit = await runTransform(baseCss);
    expect(cachedHit).toBe(initial);

    // Adding a brand-new Tailwind utility invalidates the cache and emits its rule.
    await NodeFSP.writeFile(mainPath, `export const classes = "flex p-4 ${novelUtility}";\n`);
    watchChange!.call(ctx as never, mainPath, { event: "update" });
    const withNewUtility = await runTransform(baseCss);
    expect(withNewUtility).not.toBe(initial);
    expect(withNewUtility.code).toContain(`.${novelUtility}`);

    // Editing an imported CSS dependency invalidates the cache.
    await NodeFSP.writeFile(tokensCssPath, ":root { --demo-token: 2px; }\n");
    watchChange!.call(ctx as never, tokensCssPath, { event: "update" });
    const afterImportedCssEdit = await runTransform(baseCss);
    expect(afterImportedCssEdit).not.toBe(withNewUtility);
    expect(afterImportedCssEdit.code).toContain("--demo-token: 2px");

    // Editing the root CSS file invalidates the cache.
    const updatedCss = `${baseCss}.custom-hmr-rule { color: red; }\n`;
    await NodeFSP.writeFile(cssPath, updatedCss);
    watchChange!.call(ctx as never, cssPath, { event: "update" });
    const afterRootCssEdit = await runTransform(updatedCss);
    expect(afterRootCssEdit).not.toBe(afterImportedCssEdit);
    expect(afterRootCssEdit.code).toContain(".custom-hmr-rule");
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
