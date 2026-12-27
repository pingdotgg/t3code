#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { build, type Plugin, transform } from "esbuild";
import { compile } from "tailwindcss";

import gtConfig from "../apps/web/gt.config.json" with { type: "json" };
import { providerClients } from "../packages/client-runtime/src/providerClients.ts";

class MobileWrappedBuildError extends Schema.TaggedError<MobileWrappedBuildError>()(
  "MobileWrappedBuildError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const Catalog = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeCatalog = Schema.decodeUnknownEffect(Catalog);
const encodeCatalog = Schema.encodeEffect(Catalog);
const encodeString = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

/** The catalog keys of the story's own strings, so the bundle ships those and not the whole app's. */
const storyCatalogKeys = Effect.fn("storyCatalogKeys")(function* (webDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-wrapped-" });
  const config = path.join(dir, "gt.config.json");
  yield* fs.writeFileString(
    config,
    yield* encodeCatalog({
      ...gtConfig,
      src: ["src/components/wrapped/**/*.{ts,tsx}"],
      files: { gt: { output: path.join(dir, "[locale].json") } },
    }),
  );
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      process.execPath,
      ["node_modules/gt/bin/main.js", "generate", "--config", config],
      { cwd: webDir, stdout: "ignore", stderr: "inherit" },
    ),
  );
  if (exitCode !== 0) {
    return yield* new MobileWrappedBuildError({ message: "Could not extract the story's strings" });
  }
  return Object.keys(
    yield* fs.readFileString(path.join(dir, "en.json")).pipe(Effect.flatMap(decodeCatalog)),
  );
});

/** Providers' names and logos alone: their registry also loads every settings form. */
const providerLogos: Plugin = {
  name: "provider-logos",
  setup({ onLoad, onResolve }) {
    onResolve({ filter: /^@t3tools\/client-runtime\/provider-clients$/ }, ({ path }) => ({
      path,
      namespace: "provider-logos",
    }));
    onLoad({ filter: /.*/, namespace: "provider-logos" }, () => ({
      contents: `const clients = ${JSON.stringify(
        Object.fromEntries(
          providerClients.definitions.map(({ driverKind, label, icon }) => [
            driverKind,
            { label, icon },
          ]),
        ),
      )}; export const getProviderClient = (driver) => clients[driver];`,
    }));
  },
};

/* The web app's order of layers and its names for the theme tokens the story's controls read. The
   story sets those tokens itself, from the colours of the slide it is on. */
const STYLES = `
@layer theme, base, components, utilities;
@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/preflight.css" layer(base);
@import "tailwindcss/utilities.css" layer(utilities);
@custom-variant dark (&:is(.dark, .dark *));
@theme inline {
  --color-background: var(--background);
  --color-ring: var(--contrast-ring);
  --color-secondary: var(--secondary);
  --color-secondary-foreground: var(--contrast-secondary-foreground);
}
`;

/** The Tailwind classes the bundle names. The page has no other stylesheet to take them from. */
const compileStyles = Effect.fn("compileStyles")(function* (js: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const root = path.dirname(
    yield* path.fromFileUrl(new URL(import.meta.resolve("tailwindcss/package.json"))),
  );
  const css = yield* Effect.tryPromise({
    try: async () => {
      const { build: buildCss } = await compile(STYLES, {
        loadStylesheet: async (id, base) => {
          const file = path.join(root, id.replace(/^tailwindcss\//u, ""));
          return {
            path: file,
            base,
            content: await Effect.runPromiseWith(context)(fs.readFileString(file)),
          };
        },
      });
      /* Class names hold single quotes, so esbuild always writes them in the other two kinds. */
      return buildCss(js.split(/[\s"`]+/u));
    },
    catch: (cause) =>
      new MobileWrappedBuildError({
        message: "Failed to compile the story's Tailwind classes",
        cause,
      }),
  });
  const minified = yield* Effect.tryPromise({
    try: () => transform(css, { loader: "css", minify: true, target: "es2022" }),
    catch: (cause) =>
      new MobileWrappedBuildError({ message: "Failed to minify the story's styles", cause }),
  });
  return minified.code;
});

const generateMobileWrapped = Effect.fn("generateMobileWrapped")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootDir = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const entryPoint = path.join(rootDir, "apps/web/src/components/wrapped/mobileWrappedEntry.tsx");
  const outputFile = path.join(
    rootDir,
    "apps/mobile/src/features/wrapped/wrappedWebBundle.generated.json",
  );

  const result = yield* Effect.tryPromise({
    try: () =>
      build({
        entryPoints: [entryPoint],
        bundle: true,
        write: false,
        format: "iife",
        target: "es2022",
        jsx: "automatic",
        minify: true,
        plugins: [providerLogos],
        define: {
          "process.env.NODE_ENV": '"production"',
        },
        alias: {
          "~/lib/utils": path.join(
            rootDir,
            "apps/web/src/components/wrapped/mobileWrappedUtilsShim.ts",
          ),
          "~": path.join(rootDir, "apps/web/src"),
        },
        nodePaths: [
          path.join(rootDir, "apps/web/node_modules"),
          path.join(rootDir, "node_modules"),
        ],
      }),
    catch: (cause) =>
      new MobileWrappedBuildError({ message: "Failed to bundle mobile wrapped web bundle", cause }),
  });

  const js = result.outputFiles[0]?.text ?? "";
  if (!js) {
    return yield* new MobileWrappedBuildError({
      message: "Empty output from mobile wrapped web bundle",
    });
  }

  const css = yield* compileStyles(js);
  const keys = yield* storyCatalogKeys(path.join(rootDir, "apps/web"));
  const catalogs = path.join(rootDir, "apps/web/src/i18n/translations");
  const translations: string[] = [];
  for (const locale of gtConfig.locales) {
    const catalog = yield* fs
      .readFileString(path.join(catalogs, `${locale}.json`))
      .pipe(Effect.flatMap(decodeCatalog));
    const strings = Object.fromEntries(
      keys.filter((key) => key in catalog).map((key) => [key, catalog[key]]),
    );
    translations.push(
      `    ${yield* encodeString(locale)}: ${yield* encodeString(yield* encodeCatalog(strings))}`,
    );
  }

  // Each catalog stays JSON text: the app writes the active one straight into the page.
  yield* fs.writeFileString(
    outputFile,
    `{\n  "js": ${yield* encodeString(js)},\n  "css": ${yield* encodeString(css)},\n  "translations": {\n${translations.join(",\n")}\n  }\n}\n`,
  );
  yield* Effect.log(
    `Wrote ${path.relative(rootDir, outputFile)} (${(Buffer.byteLength(js) / 1024).toFixed(1)} KB of script, ${(Buffer.byteLength(css) / 1024).toFixed(1)} KB of styles)`,
  );
});

generateMobileWrapped().pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
