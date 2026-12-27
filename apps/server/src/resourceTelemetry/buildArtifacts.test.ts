import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  HostStorageError,
  type HostScanBuildArtifactsInput,
} from "@t3tools/contracts/resourceTelemetry";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { cleanBuildArtifacts, scanBuildArtifacts } from "./buildArtifacts.ts";
import type { Volume } from "./storageFiles.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mount = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ak-artifacts-" }));
  const at = (file: string) => path.join(mount, file);
  const volume: Volume = {
    mount,
    home: at("home"),
    platform: "linux",
    privatePaths: [at("private")],
    protectedRoots: [at("protected/build")],
    mounts: [mount, at("external")],
  };
  const write = (file: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(at(file)), { recursive: true });
      yield* fs.writeFileString(at(file), "hello");
    });
  const scan = (input: Partial<HostScanBuildArtifactsInput> = {}) =>
    Effect.promise((signal) =>
      scanBuildArtifacts(
        [volume],
        { roots: [mount], profiles: ["node", "flutter"], ...input },
        signal,
      ),
    );
  const clean = (paths: string[], mode: "trash" | "permanent" = "permanent") =>
    cleanBuildArtifacts([volume], { paths, mode }, () => Effect.die("Unexpected Trash"));
  return { mount, at, volume, fs, write, scan, clean };
});

it.live("only matches generated Flutter paths below a project within the selected root", () =>
  Effect.gen(function* () {
    const { at, write, scan, clean, fs } = yield* fixture;
    const targets = [
      "build",
      ".dart_tool",
      "ios/Pods",
      "macos/Pods",
      "ios/.symlinks",
      "macos/.symlinks",
      "android/.gradle",
      "android/build",
      "android/app/build",
      "android/.cxx",
      "android/app/.cxx",
      "linux/flutter/ephemeral",
      "windows/flutter/ephemeral",
      "ios/Flutter/ephemeral",
      "macos/Flutter/ephemeral",
    ];
    yield* write("mobile/pubspec.yaml");
    for (const target of targets) yield* write("mobile/" + target + "/cache");
    for (const project of [
      "unrelated",
      "mobile/a/b/c",
      "private",
      "external",
      ".git",
      "protected",
    ]) {
      if (!["unrelated", "mobile/a/b/c"].includes(project)) yield* write(project + "/pubspec.yaml");
      yield* write(project + "/build/keep");
    }
    const report = yield* scan();
    expect(report.entries.map((e) => e.path).sort()).toEqual(
      targets.map((name) => at("mobile/" + name)).sort(),
    );
    expect(
      report.entries.every((e) => e.projectPath === at("mobile") && e.profile === "flutter"),
    ).toBe(true);
    expect((yield* scan({ roots: [at("mobile/ios")] })).entries).toEqual([]);
    expect((yield* scan({ maxDepth: 0 })).truncated).toBe(true);
    yield* fs.remove(at("mobile/pubspec.yaml"));
    const refused = [
      "mobile/build",
      "unrelated/build",
      "private/build",
      "external/build",
      ".git/build",
      "protected/build",
    ].map(at);
    expect((yield* clean(refused)).failed.map((f) => f.path)).toEqual(refused);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps source directories named build inside Dart and Flutter projects", () =>
  Effect.gen(function* () {
    const { at, write, scan, clean, fs } = yield* fixture;
    yield* write("mobile/pubspec.yaml");
    const sources = ["mobile/tool/build/main.dart", "mobile/scripts/build/index.ts"];
    for (const source of sources) yield* write(source);
    expect((yield* scan()).entries).toEqual([]);
    const paths = [at("mobile/tool/build"), at("mobile/scripts/build")];
    expect((yield* clean(paths)).failed.map((item) => item.path)).toEqual(paths);
    for (const source of sources) expect(yield* fs.exists(at(source))).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("only cleans direct out folders of Android ROM and kernel source trees", () =>
  Effect.gen(function* () {
    const { at, write, scan, clean, fs } = yield* fixture;
    for (const marker of [
      "rom/build/envsetup.sh",
      "soong/build/soong/soong_ui.bash",
      "manifest/.repo/manifest.xml",
      "manifest/out/soong/build.ninja",
      "docs/.repo/manifest.xml",
      "kernel/Makefile",
      "kernel/Kconfig",
      "kernel/arch/arm64/Kconfig",
      "partial/Makefile",
      "partial/Kconfig",
    ])
      yield* write(marker);
    const valid = ["rom", "soong", "manifest", "kernel"];
    const protectedProjects = ["plain", "rom/tool", "partial", "docs"];
    for (const root of [...valid, ...protectedProjects]) yield* write(root + "/out/data");
    const paths = valid.map((root) => at(root + "/out"));
    const rejected = protectedProjects.map((root) => at(root + "/out"));
    const result = yield* scan({ profiles: ["aosp"] });
    expect(result.entries.map((entry) => entry.path).sort()).toEqual([...paths].sort());
    const cleaned = yield* clean([...paths, ...rejected]);
    expect(cleaned.deletedPaths).toEqual(paths);
    expect(cleaned.failed.map((item) => item.path)).toEqual(rejected);
    for (const path of paths) expect(yield* fs.exists(path)).toBe(false);
    for (const root of protectedProjects)
      expect(yield* fs.exists(at(root + "/out/data"))).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("prunes nested packages and distinguishes Node lockfiles, manifests and file caches", () =>
  Effect.gen(function* () {
    const { at, write, scan, clean } = yield* fixture;
    for (const file of [
      "web/package.json",
      "web/node_modules/pkg/package.json",
      "web/node_modules/pkg/node_modules/data",
      "web/.next/data",
      "web/.eslintcache",
      "web/src/.cache/keep",
      "home/.cache/keep",
      "pkg/pnpm-lock.yaml",
      "pkg/node_modules/file",
      "pkg/.nuxt/keep",
    ])
      yield* write(file);
    const result = yield* scan({
      roots: [at("web"), at("web/node_modules/pkg"), at("pkg"), at("home")],
    });
    expect(result.entries.map((e) => e.path).sort()).toEqual(
      ["web/node_modules", "web/.next", "web/.eslintcache", "pkg/node_modules"].map(at).sort(),
    );
    expect(
      (yield* clean([
        at("web/node_modules/pkg/node_modules"),
        at("web/src/.cache"),
        at("pkg/.nuxt"),
      ])).deletedPaths,
    ).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("recognizes optional profiles only with their respective workspace markers", () =>
  Effect.gen(function* () {
    const { at, write, scan } = yield* fixture;
    for (const file of [
      "app/settings.gradle.kts",
      "app/sub/.gradle/data",
      "app/sub/deep/.cxx/data",
      "cli/Cargo.toml",
      "cli/target/data",
      "api/pyproject.toml",
      "api/src/lib/__pycache__/data",
      "other/venv/data",
    ])
      yield* write(file);
    expect((yield* scan()).entries).toEqual([]);
    const report = yield* scan({ profiles: ["android", "rust", "python"] });
    expect(report.entries.map((e) => e.path).sort()).toEqual(
      ["app/sub/.gradle", "cli/target", "api/src/lib/__pycache__"].map(at).sort(),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!symlinksSupported)(
  "rejects symlinked targets, ancestors and markers and unrecognized paths",
  () =>
    Effect.gen(function* () {
      const { fs, at, write, scan, clean } = yield* fixture;
      yield* write("app/package.json");
      yield* write("app/.next/data");
      yield* write("other/build/data");
      yield* fs.symlink(at("app/.next"), at("app/node_modules"));
      yield* fs.symlink(at("app"), at("alias"));
      yield* fs.symlink(at("app/package.json"), at("other/pubspec.yaml"));
      yield* write("sources/envsetup.sh");
      yield* write("plain/out/data");
      yield* fs.symlink(at("sources"), at("plain/build"));
      const report = yield* scan({ profiles: ["node", "flutter", "aosp"] });
      expect(report.entries.map((e) => e.path)).toEqual([at("app/.next")]);
      const paths = [
        at("app/node_modules"),
        at("alias/.next"),
        at("app/package.json"),
        at("other/build"),
        at("plain/out"),
        "app/.next",
        at("app") + "/../app/.next",
      ];
      expect((yield* clean(paths)).failed.map((f) => f.path)).toEqual(paths);
      expect(yield* fs.exists(at("app/.next/data"))).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "defaults to recoverable Trash, never falls back to permanent, and counts successful paths once",
  () =>
    Effect.gen(function* () {
      const { at, write, fs, volume, scan, clean } = yield* fixture;
      yield* write("app/package.json");
      yield* write("app/node_modules/data");
      yield* write("app/.eslintcache");
      const folder = at("app/node_modules");
      const file = at("app/.eslintcache");
      const report = yield* scan();
      const result = yield* cleanBuildArtifacts(
        [volume],
        { paths: [folder, folder, file] },
        (target) =>
          target === file
            ? Effect.fail(new HostStorageError({ message: "Trash unavailable" }))
            : fs.rename(target, at("trash")).pipe(Effect.orDie),
      );
      expect(result).toEqual({
        deletedPaths: [folder],
        reclaimedBytes: report.totalBytes - 5,
        failed: [{ path: file, error: "Trash unavailable" }],
      });
      expect(yield* fs.exists(at("trash/data"))).toBe(true);
      expect(yield* fs.exists(file)).toBe(true);
      yield* write("app/.next/output/nested");
      const remaining = yield* scan();
      expect(yield* clean([file, at("app/.next")])).toEqual({
        deletedPaths: [file, at("app/.next")],
        failed: [],
        reclaimedBytes: remaining.totalBytes,
      });
      expect((yield* scan()).entries).toEqual([]);
      expect(yield* fs.exists(at("app/package.json"))).toBe(true);
      yield* Effect.promise(() =>
        expect(
          scanBuildArtifacts(
            [volume],
            { profiles: ["node"], roots: [volume.mount] },
            AbortSignal.abort(),
          ),
        ).rejects.toMatchObject({ name: "AbortError" }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "rechecks the marker and directory identity after measuring, before permanent deletion",
  () =>
    Effect.gen(function* () {
      const { at, fs, write, volume } = yield* fixture;
      const file = at("client/build");
      yield* write("client/pubspec.yaml");
      yield* write("client/build/old");
      const input = { paths: [file], mode: "permanent" as const };
      const recycle = () => Effect.die("Unexpected Trash");
      const replaced = yield* cleanBuildArtifacts(
        [volume],
        input,
        recycle,
        Effect.gen(function* () {
          yield* fs.rename(file, at("backup"));
          yield* write("client/build/keep");
        }).pipe(Effect.orDie),
      );
      expect(replaced.deletedPaths).toEqual([]);
      expect(yield* fs.exists(at("client/build/keep"))).toBe(true);
      const unmarked = yield* cleanBuildArtifacts(
        [volume],
        input,
        recycle,
        fs.remove(at("client/pubspec.yaml")).pipe(Effect.orDie),
      );
      expect(unmarked.deletedPaths).toEqual([]);
      expect(yield* fs.exists(at("client/build/keep"))).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
);
