import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { findEsmImportsOfExternalPackages } from "./cli-executable-imports.ts";

import {
  isRuntimeExternalCliDependency,
  findInlinedExternalPackages,
  selectCliRuntimeExternalDependencies,
  shouldBundleCliDependency,
} from "./cli-external-packages.ts";

// Native bindings live in optionalDependencies; checking dependencies alone misses them.
const PackageManifest = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependenciesMeta: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ optional: Schema.optional(Schema.Boolean) })),
  ),
});
type PackageManifest = typeof PackageManifest.Type;

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest));

describe("shouldBundleCliDependency", () => {
  it("leaves native addons and their dlopen wrappers external", () => {
    for (const id of [
      "node-pty",
      "ffi-rs",
      "@yuuang/ffi-rs-win32-x64-msvc",
      "@ff-labs/fff-node",
      "@napi-rs/keyring",
      "transcribe-cpp",
      "@transcribe-cpp/win32-x64-cpu-vulkan",
      "koffi",
      "onnxruntime-node",
      "@clerk/electron-passkeys",
      "node-addon-api",
    ]) {
      assert.strictEqual(shouldBundleCliDependency(id), false, id);
    }
  });
});

it.layer(NodeServices.layer)("external package dependency closure", (it) => {
  // Read the pnpm store directly: isolation hides transitive names and exports maps can block package.json.
  const readInstalledPackages = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const storeDir = path.resolve(
      path.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../../node_modules/.pnpm",
    );

    // Paths under store files such as lock.yaml raise ENOTDIR, not absence.
    const isPresent = (candidate: string) =>
      fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));

    const installed = new Map<string, PackageManifest>();
    if (!(yield* isPresent(storeDir))) return installed;

    for (const entry of yield* fileSystem.readDirectory(storeDir)) {
      const modulesDir = path.join(storeDir, entry, "node_modules");
      if (!(yield* isPresent(modulesDir))) continue;

      for (const owner of yield* fileSystem.readDirectory(modulesDir)) {
        const names = owner.startsWith("@")
          ? (yield* fileSystem.readDirectory(path.join(modulesDir, owner))).map(
              (scoped) => `${owner}/${scoped}`,
            )
          : [owner];

        for (const name of names) {
          if (installed.has(name)) continue;
          const manifestPath = path.join(modulesDir, name, "package.json");
          if (!(yield* isPresent(manifestPath))) continue;
          installed.set(name, decodeManifest(yield* fileSystem.readFileString(manifestPath)));
        }
      }
    }
    return installed;
  }).pipe(Effect.cached, Effect.runSync);

  const isRuntimeExternal = isRuntimeExternalCliDependency;
  // Only onnxruntime-node's postinstall requires these; its runtime needs onnxruntime-common.
  const installScriptOnly = new Set([
    "onnxruntime-node -> adm-zip",
    "onnxruntime-node -> global-agent",
  ]);

  it.effect("keeps every runtime dependency of an external package external too", () =>
    Effect.gen(function* () {
      const installed = yield* readInstalledPackages;
      const violations: string[] = [];
      const seen = new Set<string>();
      const queue = [...installed.keys()].filter(isRuntimeExternal);

      for (const name of queue) {
        if (seen.has(name)) continue;
        seen.add(name);

        const manifest = installed.get(name);
        if (!manifest) continue;

        const declared = {
          ...manifest.dependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        };
        for (const dependency of Object.keys(declared)) {
          if (installScriptOnly.has(`${name} -> ${dependency}`)) continue;
          if (!isRuntimeExternal(dependency)) {
            violations.push(`${name} -> ${dependency}`);
          }
          if (!seen.has(dependency)) queue.push(dependency);
        }
      }

      assert.deepStrictEqual(
        violations,
        [],
        `these dependencies of external packages would be bundled away and fail to resolve under WSL: ${violations.join(", ")}`,
      );
    }),
  );

  // Workspace packages are bundled into the server, but their external imports are staged only from apps/server.
  it.effect("stages every external package a bundled workspace package depends on", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = path.resolve(path.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
      const WorkspaceManifest = Schema.Struct({
        name: Schema.optional(Schema.String),
        dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
        devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      });
      const decodeWorkspace = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceManifest));
      const readWorkspace = (relative: string) =>
        fileSystem
          .readFileString(path.join(repoRoot, relative, "package.json"))
          .pipe(Effect.flatMap(decodeWorkspace));

      const workspaces = new Map<string, typeof WorkspaceManifest.Type>();
      for (const group of ["apps", "packages"]) {
        for (const entry of yield* fileSystem.readDirectory(path.join(repoRoot, group))) {
          const manifest = yield* readWorkspace(`${group}/${entry}`).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (manifest?.name) workspaces.set(manifest.name, manifest);
        }
      }

      const server = yield* readWorkspace("apps/server");
      const staged = new Set(Object.keys(server.dependencies ?? {}));
      const visited = new Set<string>();
      const queue = Object.keys({ ...server.dependencies, ...server.devDependencies });
      const missing = new Set<string>();
      for (const name of queue) {
        const manifest = workspaces.get(name);
        if (!manifest || visited.has(name)) continue;
        visited.add(name);
        for (const dependency of Object.keys(manifest.dependencies ?? {})) {
          if (workspaces.has(dependency)) queue.push(dependency);
          else if (isRuntimeExternal(dependency) && !staged.has(dependency)) {
            missing.add(`${name} -> ${dependency}`);
          }
        }
      }

      assert.deepStrictEqual(
        [...missing].sort(),
        [],
        `these external packages are imported by bundled workspace code but never staged; add them to apps/server dependencies: ${[...missing].join(", ")}`,
      );
    }),
  );

  // The stage installs only externals the server lists, so a required peer must be reachable from them.
  it.effect("stages a provider for every required peer of a staged external", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const installed = yield* readInstalledPackages;
      const server = decodeManifest(
        yield* fileSystem.readFileString(
          path.resolve(
            path.dirname(NodeURL.fileURLToPath(import.meta.url)),
            "../../apps/server/package.json",
          ),
        ),
      );

      const staged = new Set<string>();
      const queue = Object.keys(selectCliRuntimeExternalDependencies(server.dependencies ?? {}));
      for (const name of queue) {
        if (staged.has(name)) continue;
        staged.add(name);
        const manifest = installed.get(name);
        queue.push(
          ...Object.keys({ ...manifest?.dependencies, ...manifest?.optionalDependencies }),
        );
      }

      const missing = [...staged].flatMap((name) => {
        const manifest = installed.get(name);
        return Object.keys(manifest?.peerDependencies ?? {})
          .filter((peer) => !manifest?.peerDependenciesMeta?.[peer]?.optional && !staged.has(peer))
          .map((peer) => `${name} -> ${peer}`);
      });

      assert.deepStrictEqual(
        missing,
        [],
        `these peers of staged external packages are missing from the packaged app; add them to apps/server dependencies: ${missing.join(", ")}`,
      );
    }),
  );
});

describe("findInlinedExternalPackages", () => {
  it("flags an external package that was inlined", () => {
    const result = findInlinedExternalPackages([
      "\0rolldown/runtime.js",
      "../../node_modules/.pnpm/node-addon-api@7.1.1/node_modules/node-addon-api/index.js",
      "../../node_modules/.pnpm/node-gyp-build-optional-packages@5.2.2/node_modules/node-gyp-build-optional-packages/index.js",
      "../src/server/main.ts",
    ]);

    assert.deepStrictEqual(result.inlined, ["node-addon-api", "node-gyp-build-optional-packages"]);
    assert.strictEqual(result.moduleCount, 4);
  });
});

describe("findEsmImportsOfExternalPackages", () => {
  it("flags static and dynamic imports of file-backed packages", () => {
    const source = [
      'import { FileFinder } from "@ff-labs/fff-node";',
      'import * as fs from "fs";',
      'import { createRequire } from "node:module";',
      'const pty = () => import("node-pty");',
      'const data = () => import("@ff-labs/fff-bin-linux-x64-gnu", { with: { type: "json" } });',
      'const lazy = () => import(/* @vite-ignore */ "ffi-rs");',
      'const local = () => import("./chunk-abc.mjs");',
    ].join("\n");

    assert.deepStrictEqual(findEsmImportsOfExternalPackages(source), [
      "@ff-labs/fff-bin-linux-x64-gnu",
      "@ff-labs/fff-node",
      "ffi-rs",
      "node-pty",
    ]);
  });
});
