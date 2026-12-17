// oxlint-disable-next-line effecttsgo/node-builtin-import -- A build tool that runs without an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A build tool that runs without an Effect runtime.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Schema from "effect/Schema";

import {
  ADDON_FILES,
  ADDON_HOST_MODULES,
  ADDON_HOST_MODULES_KEY,
  ADDON_MANIFEST_FILE,
  ADDON_SIGNATURE_FILE,
  addonFileHash,
  type AddonManifest,
  type AddonSurface,
  encodeAddonManifest,
} from "../../packages/contracts/src/addon.ts";
import { EXTENSION_API_VERSION } from "../../packages/extension-api/src/index.ts";
import { resolveExtensionSlot, EXTENSION_DIR_ENV } from "./extension-slot.ts";

/**
 * Builds an extension directory into the runtime add-on format (docs/internals/19_runtime-addon.md).
 * Signing is separate: see `signAddonManifest`.
 */

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const HOST_APP_DIRS: Readonly<Record<AddonSurface, string>> = {
  server: NodePath.join(REPO_ROOT, "apps/server"),
  web: NodePath.join(REPO_ROOT, "apps/web"),
};
const HOST_NAMESPACE = "truhub-addon-host";

/**
 * Packages only the host may provide. An add-on that imports one outside the allowlist would load
 * a second copy, so the build fails instead (the allowlist needs a TruHub release to grow).
 */
const HOST_ONLY_PACKAGE = /^(?:effect|react|react-dom|scheduler|@t3tools\/[^/]+)(?:\/|$)/u;

export class AddonBuildError extends Schema.TaggedError<AddonBuildError>()("AddonBuildError", {
  message: Schema.String,
}) {}

const hostModulesPlugin = (surface: AddonSurface) => {
  const shared = new Map<string, ReadonlyArray<AddonSurface>>(
    ADDON_HOST_MODULES.map((entry) => [entry.specifier, entry.surfaces]),
  );
  return {
    name: "truhub-addon-host-modules",
    setup(build: {
      onResolve: (
        options: { filter: RegExp },
        callback: (args: { path: string; importer: string }) => unknown,
      ) => void;
      onLoad: (
        options: { filter: RegExp; namespace: string },
        callback: (args: { path: string }) => unknown,
      ) => void;
    }) {
      // esbuild filters are Go regular expressions, which reject the u flag.
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        const surfaces = shared.get(args.path);
        if (surfaces !== undefined) {
          if (!surfaces.includes(surface)) {
            return {
              errors: [{ text: `"${args.path}" is not shared with the add-on's ${surface} code.` }],
            };
          }
          return { path: args.path, namespace: HOST_NAMESPACE };
        }
        if (HOST_ONLY_PACKAGE.test(args.path)) {
          return {
            errors: [
              {
                text:
                  `"${args.path}" is provided by TruHub only through the add-on allowlist ` +
                  "(ADDON_HOST_MODULES), and it is not on it.",
              },
            ],
          };
        }
        return undefined;
      });
      // CommonJS, so the bundler reads named imports off the host's module object at run time.
      build.onLoad({ filter: /.*/, namespace: HOST_NAMESPACE }, (args) => ({
        contents: [
          `const modules = globalThis[Symbol.for(${JSON.stringify(ADDON_HOST_MODULES_KEY)})];`,
          `const module_ = modules && modules.get(${JSON.stringify(args.path)});`,
          `if (module_ === undefined) throw new Error(${JSON.stringify(
            `TruHub does not provide ${args.path} to add-ons.`,
          )});`,
          "module.exports = module_;",
        ].join("\n"),
        loader: "js",
      }));
    },
  };
};

type EsbuildModule = typeof import("esbuild");
const loadEsbuild = async (): Promise<EsbuildModule> => import("esbuild");

const bundle = async (
  esbuild: EsbuildModule,
  surface: AddonSurface,
  entries: { readonly contracts: string; readonly module: string; readonly register: string },
  extensionDir: string,
): Promise<Uint8Array> => {
  const result = await esbuild.build({
    stdin: {
      contents: [
        `export { extensionContracts } from ${JSON.stringify(entries.contracts)};`,
        `export { ${entries.register} } from ${JSON.stringify(entries.module)};`,
      ].join("\n"),
      resolveDir: extensionDir,
      sourcefile: `truhub-addon-${surface}.js`,
      loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: surface === "server" ? "node" : "browser",
    target: "es2022",
    jsx: "automatic",
    // Bare imports the add-on does not resolve itself resolve as the host app would.
    nodePaths: [NodePath.join(HOST_APP_DIRS[surface], "node_modules")],
    conditions: surface === "web" ? ["browser", "import"] : ["node", "import"],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    minifySyntax: true,
    minifyWhitespace: true,
    keepNames: true,
    legalComments: "none",
    charset: "ascii",
    write: false,
    logLevel: "silent",
    plugins: [hostModulesPlugin(surface) as never],
  });
  const output = result.outputFiles?.[0];
  if (output === undefined)
    throw new AddonBuildError({ message: `The ${surface} bundle produced no output.` });
  return output.contents;
};

interface TailwindSource {
  readonly base: string;
  readonly pattern: string;
  readonly negated: boolean;
}
interface TailwindNode {
  compile(
    css: string,
    options: { readonly base: string; readonly onDependency: (path: string) => void },
  ): Promise<{
    readonly sources: ReadonlyArray<TailwindSource>;
    build(candidates: ReadonlyArray<string>): string;
  }>;
  optimize(css: string, options: { readonly minify: boolean }): { readonly code: string };
}
interface TailwindOxide {
  readonly Scanner: new (options: { readonly sources: ReadonlyArray<TailwindSource> }) => {
    scan(): ReadonlyArray<string>;
  };
}

/** The Tailwind utilities the add-on's own sources use, against the web app's theme. */
const buildWebCss = async (extensionDir: string): Promise<Uint8Array> => {
  const webRequire = NodeModule.createRequire(NodePath.join(HOST_APP_DIRS.web, "package.json"));
  const viteEntry = webRequire.resolve("@tailwindcss/vite");
  const pluginRequire = NodeModule.createRequire(viteEntry);
  // Resolved through the web app's Tailwind plugin, so the add-on builds with the app's Tailwind.
  const tailwindNode = (await import(
    NodeURL.pathToFileURL(pluginRequire.resolve("@tailwindcss/node")).href
  )) as TailwindNode;
  const oxide = (await import(
    NodeURL.pathToFileURL(pluginRequire.resolve("@tailwindcss/oxide")).href
  )) as TailwindOxide;
  const webSrc = NodePath.join(HOST_APP_DIRS.web, "src");
  // The app's theme by reference. This sheet loads after the app's, in the same `utilities` layer,
  // so it carries the app's utilities too, in one order: app breakpoints (`hidden md:block`) and
  // the add-on's (`flex-col @3xl:flex-row`) each still follow the bases they override.
  const input = [
    `@reference ${JSON.stringify(NodePath.join(webSrc, "index.css"))};`,
    '@import "tailwindcss/utilities.css" layer(utilities) source(none);',
    // The app's own sources, as its Vite build detects them from apps/web.
    `@source ${JSON.stringify(HOST_APP_DIRS.web)};`,
    `@source ${JSON.stringify(extensionDir)};`,
  ].join("\n");
  const compiler = await tailwindNode.compile(input, { base: webSrc, onDependency: () => {} });
  const scanner = new oxide.Scanner({ sources: compiler.sources });
  const css = tailwindNode.optimize(compiler.build(scanner.scan()), { minify: true }).code;
  return new TextEncoder().encode(css);
};

export interface BuildAddonOptions {
  /** A directory in the extension slot's layout: contracts.ts, server.ts and web.ts(x). */
  readonly extensionDir: string;
  readonly outDir: string;
  /** The extension's id, as its contracts declare it. */
  readonly id: string;
  /** The TruHub version this add-on is built for; it loads into that version only. */
  readonly truhubVersion: string;
  /** This build of the add-on; defaults to the TruHub version. */
  readonly addonVersion?: string;
}

/** Builds the add-on into `outDir` and returns its manifest. Leaves signing to the caller. */
export async function buildAddon(options: BuildAddonOptions): Promise<AddonManifest> {
  const slot = resolveExtensionSlot({ [EXTENSION_DIR_ENV]: options.extensionDir });
  if (slot === null) throw new AddonBuildError({ message: "No extension directory was given." });
  const esbuild = await loadEsbuild();
  let server: Uint8Array;
  let web: Uint8Array;
  try {
    server = await bundle(
      esbuild,
      "server",
      {
        contracts: slot.entries.contracts,
        module: slot.entries.server,
        register: "registerServerExtension",
      },
      slot.dir,
    );
    web = await bundle(
      esbuild,
      "web",
      {
        contracts: slot.entries.contracts,
        module: slot.entries.web,
        register: "registerWebExtension",
      },
      slot.dir,
    );
  } catch (error) {
    const errors = (error as { errors?: ReadonlyArray<{ text: string }> }).errors;
    if (errors === undefined) throw error;
    throw new AddonBuildError({ message: errors.map((entry) => entry.text).join("\n") });
  }
  const files: Record<(typeof ADDON_FILES)[number], Uint8Array> = {
    "server.js": server,
    "web.js": web,
    "web.css": await buildWebCss(slot.dir),
  };

  const manifest: AddonManifest = {
    id: options.id,
    truhubVersion: options.truhubVersion,
    apiVersion: EXTENSION_API_VERSION,
    addonVersion: options.addonVersion ?? options.truhubVersion,
    files: Object.fromEntries(
      await Promise.all(
        ADDON_FILES.map(async (name) => [name, await addonFileHash(files[name])] as const),
      ),
    ),
  };
  NodeFS.mkdirSync(options.outDir, { recursive: true });
  for (const name of ADDON_FILES)
    NodeFS.writeFileSync(NodePath.join(options.outDir, name), files[name]);
  NodeFS.writeFileSync(
    NodePath.join(options.outDir, ADDON_MANIFEST_FILE),
    encodeAddonManifest(manifest),
  );
  NodeFS.rmSync(NodePath.join(options.outDir, ADDON_SIGNATURE_FILE), { force: true });
  return manifest;
}

const PEM_BODY = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/u;

const decodeBase64 = (value: string) =>
  Uint8Array.from(atob(value.replaceAll(/\s+/gu, "")), (c) => c.charCodeAt(0));
const encodeBase64 = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(Array.from(new Uint8Array(bytes), (byte) => String.fromCharCode(byte)).join(""));

/**
 * The detached signature file for `manifest`: base64 of its Ed25519 signature. `privateKey` is a
 * PKCS#8 key, as PEM or base64 DER (what `generateAddonKeyPair` prints).
 */
export async function signAddonManifest(
  manifest: Uint8Array,
  privateKey: string,
): Promise<Uint8Array> {
  const pem = PEM_BODY.exec(privateKey)?.[1];
  let der: Uint8Array;
  try {
    der = decodeBase64(pem ?? privateKey);
  } catch {
    throw new AddonBuildError({ message: "The add-on signing key is not PKCS#8 PEM or base64." });
  }
  const key = await crypto.subtle
    .importKey("pkcs8", new Uint8Array(der), { name: "Ed25519" }, false, ["sign"])
    .catch(() => {
      throw new AddonBuildError({
        message: "The add-on signing key is not an Ed25519 PKCS#8 key.",
      });
    });
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, new Uint8Array(manifest));
  return new TextEncoder().encode(`${encodeBase64(signature)}\n`);
}

/** Signs `dir`'s manifest with `privateKey`, writing `manifest.sig` beside it. */
export async function signAddonDirectory(dir: string, privateKey: string): Promise<void> {
  const manifest = NodeFS.readFileSync(NodePath.join(dir, ADDON_MANIFEST_FILE));
  NodeFS.writeFileSync(
    NodePath.join(dir, ADDON_SIGNATURE_FILE),
    await signAddonManifest(new Uint8Array(manifest), privateKey),
  );
}

/**
 * A new signing key pair: the private key as base64 PKCS#8 (for the release environment's secret)
 * and the public key as base64 of its 32 raw bytes (TRUHUB_ADDON_PUBLIC_KEY for app builds).
 */
export async function generateAddonKeyPair(): Promise<{
  readonly privateKey: string;
  readonly publicKey: string;
}> {
  type Key = Parameters<typeof crypto.subtle.exportKey>[1];
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as { readonly publicKey: Key; readonly privateKey: Key };
  return {
    privateKey: encodeBase64(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
    publicKey: encodeBase64(await crypto.subtle.exportKey("raw", pair.publicKey)),
  };
}
