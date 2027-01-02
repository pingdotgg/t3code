// oxlint-disable effecttsgo/node-builtin-import -- The build writes one folder per browser before any Effect runtime.
import "vite-plus/test/config";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import JSZip from "jszip";
import { build, defineConfig, type Plugin } from "vite-plus";

import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version.ts";
import serverPackageJson from "../server/package.json" with { type: "json" };

const root = import.meta.dirname;
// The server hands out this build, so it carries the server's version. Browsers take only
// dot-separated numbers as `version`; the full release version is shown where it is allowed.
const releaseVersion = resolveTaggedSourceVersion(
  NodePath.join(root, "../.."),
  serverPackageJson.version,
);
const manifestVersion = /^\d+(\.\d+){0,3}/.exec(releaseVersion)?.[0] ?? "0.0.0";
const versionDefine = { __T3_EXTENSION_VERSION__: JSON.stringify(releaseVersion) };
const storeDefine = (store: boolean) => ({ __T3_STORE_BUILD__: String(store) });
const ICONS = { 16: "favicon-16x16", 32: "favicon-32x32", 128: "icon-192x192" } as const;
const iconPaths = Object.fromEntries(Object.keys(ICONS).map((size) => [size, `icons/${size}.png`]));

type Target = "chromium" | "firefox" | "safari";

// Chromium drives pages through `debugger`. Firefox and Safari have no such API and inject
// scripts instead, which takes access to the pages themselves.
const manifest = (target: Target, store = false) => ({
  manifest_version: 3,
  name: "T3 Code",
  version: manifestVersion,
  // Firefox and Safari ignore `version_name`; Chromium shows it in place of `version`.
  ...(target === "chromium" ? { version_name: releaseVersion } : {}),
  description: "Lets T3 Code agents open and use tabs of their own in this browser.",
  icons: iconPaths,
  action: {
    default_title: "T3 Code",
    default_popup: "popup.html",
    default_icon: { 16: iconPaths[16], 32: iconPaths[32] },
  },
  permissions: [
    // Access to every page already covers it, and the store asks for a reason per permission.
    ...(store ? [] : ["activeTab"]),
    "alarms",
    "scripting",
    "storage",
    "tabs",
    // Safari has neither: it serves only an environment allowed on the local network.
    ...(target === "safari" ? [] : ["declarativeNetRequest", "webRequest"]),
    ...(target === "chromium" ? ["debugger"] : []),
  ],
  // Scripting a page, and hearing from `webRequest` which address answered a tab, take access
  // to every page. Chromium's `debugger` already asks the user for as much.
  host_permissions: ["<all_urls>"],
  // Firefox's default adds upgrade-insecure-requests, which turns the ws:// socket to a plain
  // HTTP environment into wss:// and so never connects.
  content_security_policy: { extension_pages: "script-src 'self'" },
  background:
    target === "firefox"
      ? { scripts: ["background.js"], type: "module" }
      : target === "safari"
        ? // Safari lists a service worker but never ran ours, so it gets a background page, as
          // Apple's own template does, with one classic script.
          { scripts: ["background.js"], persistent: false }
        : { service_worker: "background.js", type: "module" },
  ...(target === "firefox"
    ? {
        browser_specific_settings: {
          // 128 is the first Firefox that can run a script in the page's own world.
          gecko: { id: "browser-extension@t3.codes", strict_min_version: "128.0" },
        },
      }
    : {}),
});

const TARGET_DIRECTORIES: Record<Target, string> = {
  chromium: "dist",
  firefox: "dist-firefox",
  safari: "dist-safari",
};

// One fixed date, so the same source builds the same zip.
// oxlint-disable-next-line effecttsgo/global-date -- JSZip takes a Date.
const ZIP_DATE = new Date("2026-01-01T00:00:00Z");

const zipDirectory = async (directory: string) => {
  const zip = new JSZip();
  const files = NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" }).toSorted();
  for (const file of files) {
    const absolute = NodePath.join(directory, file);
    if (NodeFS.statSync(absolute).isFile()) {
      zip.file(file.replaceAll(NodePath.sep, "/"), NodeFS.readFileSync(absolute), {
        date: ZIP_DATE,
        createFolders: false,
      });
    }
  }
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
};

/**
 * Safari decodes a background page's script without assuming UTF-8, so a "·" reads as "Â·".
 * Escaped, every character survives whatever the file is decoded as.
 */
const asciiOnly = (file: string) =>
  NodeFS.writeFileSync(
    file,
    NodeFS.readFileSync(file, "utf8").replace(
      /[^\x00-\x7f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  );

/** The service worker as one self-contained classic script, written over the module one. */
const buildClassicBackground = (outDir: string) =>
  build({
    configFile: false,
    logLevel: "warn",
    root,
    define: { ...versionDefine, ...storeDefine(false) },
    build: {
      outDir,
      emptyOutDir: false,
      target: ["safari16.4"],
      modulePreload: false,
      rollupOptions: {
        input: { background: NodePath.join(root, "src/background.ts") },
        output: { format: "iife", entryFileNames: "[name].js", codeSplitting: false },
      },
    },
  });

const copyPages = (out: string) => {
  NodeFS.copyFileSync(NodePath.join(root, "src/popup.html"), NodePath.join(out, "popup.html"));
  NodeFS.mkdirSync(NodePath.join(out, "icons"), { recursive: true });
  for (const [size, name] of Object.entries(ICONS)) {
    NodeFS.copyFileSync(
      NodePath.join(root, `../../assets/prod/t3-black-web-${name}.png`),
      NodePath.join(out, iconPaths[size]!),
    );
  }
};

/**
 * Completes `dist` and copies it once per browser, each with its own manifest. The server
 * ships these folders, and the zips for a browser on another machine.
 */
const extensionTargets = (): Plugin => ({
  name: "t3code:extension-targets",
  apply: "build",
  config: () => ({ define: versionDefine }),
  async closeBundle() {
    const dist = NodePath.join(root, TARGET_DIRECTORIES.chromium);
    copyPages(dist);
    for (const [target, directory] of Object.entries(TARGET_DIRECTORIES) as Array<
      [Target, string]
    >) {
      const out = NodePath.join(root, directory);
      if (out !== dist) {
        NodeFS.rmSync(out, { recursive: true, force: true });
        NodeFS.cpSync(dist, out, { recursive: true });
      }
      if (target === "safari") {
        await buildClassicBackground(out);
        asciiOnly(NodePath.join(out, "background.js"));
      }
      NodeFS.writeFileSync(
        NodePath.join(out, "manifest.json"),
        `${JSON.stringify(manifest(target), null, 2)}\n`,
      );
      NodeFS.mkdirSync(NodePath.join(root, "dist-zip"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(root, "dist-zip", `${target}.zip`),
        await zipDirectory(out),
      );
    }
  },
});

const STORE_DIRECTORY = "dist-store";
const STORE_DROPS_UNUSED =
  /\/PageEngineDom\.ts$|\/packages\/(?:client-runtime|contracts|shared)\/src\//;
const DYNAMIC_CODE = /\beval\b|\bnew Function\b|\bAsyncFunction\b|\bimportScripts\b/;

/** The Chrome Web Store's package: Chromium only, readable, and with no code made from text. */
const storeTarget = (): Plugin => ({
  name: "t3code:extension-store",
  apply: "build",
  config: () => ({ define: versionDefine }),
  async closeBundle() {
    if (releaseVersion.includes("-")) {
      throw new Error(
        `The store takes each version number once, so only a stable release goes there, not ${releaseVersion}.`,
      );
    }
    const out = NodePath.join(root, STORE_DIRECTORY);
    copyPages(out);
    NodeFS.copyFileSync(
      NodePath.join(root, "store/icon-128.png"),
      NodePath.join(out, iconPaths[128]!),
    );
    NodeFS.writeFileSync(
      NodePath.join(out, "manifest.json"),
      `${JSON.stringify(manifest("chromium", true), null, 2)}\n`,
    );
    for (const file of NodeFS.readdirSync(out, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".js")) continue;
      const found = DYNAMIC_CODE.exec(NodeFS.readFileSync(NodePath.join(out, file), "utf8"));
      if (found !== null) throw new Error(`${file} holds ${found[0]}, which the store refuses.`);
    }
    NodeFS.writeFileSync(NodePath.join(root, "dist-store.zip"), await zipDirectory(out));
  },
});

export default defineConfig(({ mode }) => ({
  define: storeDefine(mode === "store"),
  plugins: [mode === "store" ? storeTarget() : extensionTargets()],
  build: {
    outDir: mode === "store" ? STORE_DIRECTORY : TARGET_DIRECTORIES.chromium,
    // Reviewers read the package.
    minify: mode !== "store",
    emptyOutDir: true,
    target: ["chrome125", "firefox128", "safari16.4"],
    modulePreload: false,
    rollupOptions: {
      // The store build leaves out the page engine it never picks, and the shared modules it only
      // reaches through another's imports: less to review, and fewer releases that differ.
      treeshake: {
        moduleSideEffects: (id) => mode !== "store" || !STORE_DROPS_UNUSED.test(id),
      },
      input: { background: "src/background.ts", popup: "src/popup.ts" },
      output: {
        // The manifest and popup.html name these files. No hashes: the browser loads them from
        // disk, and an install written over the last one must leave no stale chunk behind.
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
}));
