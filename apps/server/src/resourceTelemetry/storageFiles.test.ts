import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import type { HostStorageAnalysis } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as Config from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as HostResources from "./HostResources.ts";
import * as HostStorage from "./HostStorage.ts";
import { makeStorageAnalysis } from "./storageAnalysis.ts";
import { createStorageEngine } from "./storageEngine.ts";
import * as StorageFiles from "./storageFiles.ts";

const { analyzeDirectory, analyzeStoragePath, planStorageChange } = StorageFiles;
type Volume = StorageFiles.Volume;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-storage-" }));
  const mount = path.join(root, "disk");
  yield* fs.makeDirectory(mount);
  const at = (...parts: string[]) => path.join(mount, ...parts);
  const volume: Volume = {
    mount,
    home: at("home"),
    platform: yield* HostProcess.Platform,
    privatePaths: [],
    protectedRoots: [],
    mounts: [mount],
  };
  return { fs, path, root, at, volume };
});

const scan = (volume: Volume, folder = volume.mount) =>
  Effect.promise((signal) => analyzeDirectory(volume, folder, signal));

const refused = (operation: (signal: AbortSignal) => Promise<unknown>) =>
  Effect.promise((signal) =>
    expect(operation(signal)).rejects.toMatchObject({ _tag: "HostStorageError" }),
  );

function editableItem(analysis: HostStorageAnalysis, name: string) {
  const entry = analysis.entries.find((entry) => entry.name === name);
  if (!entry?.revision) assert.fail("Expected an editable item: " + name);
  return { mount: analysis.mount, path: entry.path, revision: entry.revision };
}

describe("host storage", () => {
  it.live("keeps one host scan across disconnects and restores only completed reports", () =>
    Effect.gen(function* () {
      const { root, path, at, volume, fs } = yield* fixture;
      const { mount } = volume;
      yield* fs.writeFileString(at("keep"), "contents");
      const folder = { ...(yield* scan(volume)), indexId: "a".repeat(64) };
      const otherMount = path.join(root, "other");
      const other = {
        ...folder,
        mount: otherMount,
        path: otherMount,
        entries: [],
        indexId: "b".repeat(64),
      };
      const make = makeStorageAnalysis().pipe(
        Effect.provide(Config.layerTest(root, path.join(root, "state"))),
      );
      const host = yield* make;
      yield* fs.makeDirectory(host.indexDir, { recursive: true });
      const database = (id: string) => path.join(host.indexDir, id + ".sqlite");
      yield* fs.writeFileString(database(folder.indexId), "first");
      yield* fs.writeFileString(database(other.indexId), "second");
      const current = (manager: typeof host) =>
        manager.watchAnalysis(mount).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(yield* current(host)).toEqual({ startedAt: null, report: null, error: null });
      const gate = yield* Deferred.make<void>();
      const scanResult = {
        folder,
        additionalFolders: [other],
        builds: null,
        dev: null,
        profiles: [],
        disk: false,
        appData: null,
        worktrees: [],
        incomplete: true,
      };
      const startedAt = yield* Effect.scoped(
        host.start(mount, Deferred.await(gate).pipe(Effect.as(scanResult)), true),
      );
      expect((yield* current(host)).startedAt).toBe(startedAt);
      expect(yield* host.start(mount, Effect.die("must not run twice"))).toBe(startedAt);
      expect(yield* host.start(otherMount, Effect.die("already included"))).toBe(startedAt);
      yield* Deferred.succeed(gate, undefined);
      const done = yield* host.watchAnalysis(mount).pipe(
        Stream.filter((value) => value.startedAt === null),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      if (!done.report) assert.fail(done.error ?? "No completed report");
      expect(done.report.folder).toEqual(folder);
      const restarted = yield* make;
      expect(yield* current(restarted)).toEqual(done);
      const next = yield* restarted.start(mount, Effect.never);
      yield* restarted.cancelAnalysis(mount, next + 1);
      expect((yield* current(restarted)).startedAt).toBe(next);
      yield* restarted.cancelAnalysis(mount, next);
      expect(yield* current(restarted)).toEqual(done);
      yield* restarted.clearAnalysis(mount, done.report.completedAt + 1);
      expect(yield* current(restarted)).toEqual(done);
      yield* restarted.clearAnalysis(mount, done.report.completedAt);
      expect((yield* current(yield* make)).report).toBeNull();
      expect(yield* fs.exists(database(folder.indexId))).toBe(false);
      expect(yield* fs.exists(database(other.indexId))).toBe(true);
      expect(yield* (yield* make).savedFolder(otherMount)).toEqual(other);
      expect(yield* fs.readFileString(at("keep"))).toBe("contents");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("discards an in-flight listing when manage renames a file", () =>
    Effect.gen(function* () {
      const { at, volume, fs, root, path } = yield* fixture;
      const { mount } = volume;
      yield* fs.writeFileString(at("foo"), "data");
      const layer = HostStorage.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Config.layerTest(root, path.join(root, "state")),
            ProcessRunner.layer,
            Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
              Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layer)),
            ),
            Layer.succeed(HostResources.HostResources, {
              readStorage: Effect.succeed({
                sampledAt: 0,
                cpuUtilization: null,
                cpuCount: 1,
                availableMemoryBytes: 0,
                totalMemoryBytes: 0,
                disks: [{ mount, freeBytes: 1, totalBytes: 2 }],
              }),
            } as Pick<
              HostResources.HostResources["Service"],
              "readStorage"
            > as HostResources.HostResources["Service"]),
          ),
        ),
      );
      const service = Context.get(yield* Layer.build(layer), HostStorage.HostStorage);
      const ready = Promise.withResolvers<HostStorageAnalysis>();
      const resume = Promise.withResolvers<void>();
      const spy = vi
        .spyOn(StorageFiles, "analyzeStoragePath")
        .mockImplementationOnce(async (...args) => {
          const result = await analyzeStoragePath(...args);
          ready.resolve(result);
          await resume.promise;
          return result;
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          resume.resolve();
          spy.mockRestore();
        }),
      );
      const pending = yield* service.analyze({ mount }).pipe(Effect.forkChild);
      const old = yield* Effect.promise(() => ready.promise);
      yield* service.manage({ ...editableItem(old, "foo"), action: "rename", destination: "bar" });
      resume.resolve();
      const current = yield* Fiber.join(pending);
      expect(current.entries.map((entry) => entry.name)).toEqual(["bar"]);

      spy.mockClear().mockImplementation(async (...args) => {
        const result = await analyzeStoragePath(...args);
        args[0].engine!.invalidate();
        return result;
      });
      expect(yield* Effect.flip(service.analyze({ mount }))).toMatchObject({
        _tag: "HostStorageError",
        message: "Folder changed during scan. Try again.",
      });
      expect(spy).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("rejects cached totals after replacement of a directory or its mount", () =>
    Effect.gen(function* () {
      const { at, volume, fs, root, path } = yield* fixture;
      if (volume.platform === "win32") return;
      const binary = path.join(root, "monitor");
      const engine = createStorageEngine(binary, path.join(root, "no-dua"));
      const guarded = { ...volume, engine, privatePaths: [at("parent", "child", "private")] };
      const child = at("parent", "child");
      yield* fs.makeDirectory(child, { recursive: true });
      yield* fs.writeFileString(at("parent", "child", "file"), "x".repeat(10));
      const identity = (file: string) =>
        Effect.promise(async () => {
          const info = (await StorageFiles.metadata(file))!;
          return { dev: String(info.dev), ino: String(info.ino) };
        });
      const report = {
        engine: "dua-core",
        totalBytes: 10,
        partial: false,
        rootMeta: yield* identity(volume.mount),
        entries: [{ path: at("parent"), directory: true, bytes: 10 }],
        dirSizes: { [child]: { ...(yield* identity(child)), bytes: 10 } },
      };
      yield* fs.writeFileString(
        binary,
        "#!/bin/sh\ncat <<'END'\n" + JSON.stringify(report) + "\nEND\n",
      );
      yield* fs.chmod(binary, 0o755);
      expect((yield* scan(guarded)).totalBytes).toBe(10);
      yield* fs.remove(binary);
      const cache = engine.forVolume(guarded);
      const info = (yield* Effect.promise(() => StorageFiles.metadata(child)))!;
      const mountInfo = (yield* Effect.promise(() => StorageFiles.metadata(volume.mount)))!;
      expect(cache.get(child, info, mountInfo)?.bytes).toBe(10);
      yield* fs.rename(child, path.join(root, "old"));
      yield* fs.makeDirectory(child);
      yield* fs.writeFileString(at("parent", "child", "file"), "x".repeat(123));
      expect((yield* scan(guarded, at("parent"))).totalBytes).toBe(123);
      yield* fs.rename(volume.mount, path.join(root, "disk-old"));
      yield* fs.makeDirectory(at("parent"), { recursive: true });
      yield* fs.rename(path.join(root, "old"), child);
      yield* fs.writeFileString(at("parent", "child", "file"), "x".repeat(123));
      expect((yield* scan(guarded, at("parent"))).totalBytes).toBe(123);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("never interprets a newline in a dua filename as another file", () =>
    Effect.gen(function* () {
      const { at, volume, fs, root, path } = yield* fixture;
      if (volume.platform === "win32") return;
      const dua = path.join(root, "dua");
      yield* fs.writeFileString(dua, "#!/bin/sh\nprintf '10 b foo\\n123 b ghost\\n'\n");
      yield* fs.chmod(dua, 0o755);
      yield* fs.makeDirectory(at("folder"));
      yield* fs.writeFileString(at("folder", "foo\n123 b ghost"), "0123456789");
      const disk = { ...volume, engine: createStorageEngine(undefined, dua) };
      expect((yield* scan(disk)).totalBytes).toBe(10);
      expect((yield* scan(disk, at("folder"))).entries).toMatchObject([
        { name: "foo\n123 b ghost", bytes: 10 },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "only returns totals for private app data and linked worktrees, keeping both out of the disk browser",
    () =>
      Effect.gen(function* () {
        const { at, volume, fs } = yield* fixture;
        const config = {
          baseDir: at(".t3"),
          stateDir: at(".t3", "userdata"),
          worktreesDir: at(".t3", "worktrees"),
          secretsDir: at(".t3", "userdata", "secrets"),
        };
        const guarded = { ...volume, privatePaths: Object.values(config) };
        const tree = at(".t3", "worktrees", "app", "fix");
        yield* fs.makeDirectory(tree, { recursive: true });
        yield* fs.makeDirectory(config.secretsDir, { recursive: true });
        yield* fs.writeFileString(at(".t3", "userdata", "statev2.sqlite"), "12345");
        yield* fs.writeFileString(at(".t3", "userdata", "secrets", "hidden"), "private");
        const analyze = (path: string) =>
          Effect.promise((signal) => analyzeStoragePath(guarded, path, config, signal));
        yield* refused((signal) => analyzeStoragePath(guarded, tree, config, signal));
        yield* fs.writeFileString(at(".t3", "worktrees", "app", "fix", ".git"), "gitdir: /repo");
        expect(yield* analyze("~/.t3")).toMatchObject({
          totalBytes: 5,
          entries: [],
          appData: { database: 5, other: 0 },
        });
        const measured = yield* analyze(tree);
        expect(measured.entries).toEqual([]);
        expect(measured.totalBytes).toBeGreaterThan(0);
        expect(measured.partial).toBe(false);
        expect((yield* scan(guarded)).entries).toEqual([]);
        yield* refused((signal) => analyzeStoragePath(guarded, config.stateDir, config, signal));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("measures a folder with shell metacharacters and counts immediate file bytes once", () =>
    Effect.gen(function* () {
      const { at, volume, fs } = yield* fixture;
      const folder = "--cache $(false) & 'old'";
      yield* fs.makeDirectory(at(folder, "nested"), { recursive: true });
      yield* fs.writeFile(at(folder, "nested", "build.bin"), new Uint8Array(8192).fill(17));
      yield* fs.writeFileString(at("note"), "three");

      const report = yield* scan(volume);
      expect(report.partial).toBe(false);
      expect(report.parent).toBeNull();
      expect(report.entries).toMatchObject([
        { name: folder, directory: true, bytes: expect.any(Number) },
        { name: "note", directory: false, bytes: 5 },
      ]);
      const bytes = report.entries[0]!.bytes;
      expect(bytes).toBeGreaterThanOrEqual(8192);
      expect(report.totalBytes).toBe(bytes + 5);
      const item = editableItem(report, folder);
      yield* refused(() =>
        planStorageChange(volume, {
          ...item,
          action: "move",
          destination: at(folder, "nested"),
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("excludes nested mounts and private paths from both sizes and edit targets", () =>
    Effect.gen(function* () {
      const { at, volume, fs, path } = yield* fixture;
      const nestedMount = at("downloads", "external");
      const privatePath = at("settings", "private");
      const guarded = {
        ...volume,
        mounts: [...volume.mounts, nestedMount],
        privatePaths: [privatePath],
      };
      for (const dir of ["downloads", "settings"]) {
        yield* fs.makeDirectory(at(dir));
        yield* fs.writeFileString(at(dir, "visible"), "abc");
      }
      for (const root of [nestedMount, privatePath]) {
        yield* fs.makeDirectory(root);
        yield* fs.writeFileString(path.join(root, "hidden"), "excluded content");
        yield* refused((signal) => analyzeDirectory(guarded, root, signal));
      }
      const report = yield* scan(guarded);
      expect(report.totalBytes).toBe(6);
      expect(report.entries).toHaveLength(2);
      for (const entry of report.entries) {
        expect(entry.bytes).toBe(3);
        expect(entry.revision).toBeNull();
        const inside = yield* scan(guarded, entry.path);
        expect(inside.entries.map((child) => child.name)).toEqual(["visible"]);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!symlinksSupported)("refuses links as roots, sources and move destinations", () =>
    Effect.gen(function* () {
      const { fs, at, path, root, volume } = yield* fixture;
      const outside = path.join(root, "outside");
      yield* fs.makeDirectory(outside);
      yield* fs.writeFileString(path.join(outside, "private"), "outside");
      yield* fs.symlink(outside, at("link"));
      yield* fs.makeDirectory(at("inside"));
      yield* fs.writeFileString(at("inside", "source"), "keep");
      yield* fs.symlink(at("inside"), at("alias"));
      const report = yield* scan(volume);
      expect(report.entries.map((entry) => entry.name)).toEqual(["inside"]);
      yield* refused((signal) => analyzeDirectory(volume, at("link"), signal));
      const source = editableItem(yield* scan(volume, at("inside")), "source");
      yield* refused(() =>
        planStorageChange(volume, {
          ...source,
          path: at("alias", "source"),
          action: "rename",
          destination: "other",
        }),
      );
      yield* refused(() =>
        planStorageChange(volume, {
          ...source,
          action: "move",
          destination: at("link"),
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "rechecks project protection and never offers a home, repository or Git metadata for edits",
    () =>
      Effect.gen(function* () {
        const { at, fs, volume } = yield* fixture;
        yield* fs.makeDirectory(at("work", "project"), { recursive: true });
        yield* fs.makeDirectory(at("repo", ".git"), { recursive: true });
        yield* fs.makeDirectory(volume.home);
        const report = yield* scan(volume);
        const item = editableItem(report, "work");
        const registered = { ...volume, protectedRoots: [at("work", "project")] };
        yield* refused(() =>
          planStorageChange(registered, {
            ...item,
            action: "rename",
            destination: "moved",
          }),
        );
        const guarded = yield* scan(registered);
        expect(guarded.entries.map((entry) => entry.revision)).toEqual([null, null, null]);
        const repo = yield* scan(volume, at("repo"));
        expect(repo.entries).toMatchObject([{ name: ".git", revision: null }]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("accepts a fresh rename or move, refusing conflicts, escapes and a stale revision", () =>
    Effect.gen(function* () {
      const { at, fs, volume, path } = yield* fixture;
      yield* fs.makeDirectory(at("destination"));
      yield* fs.writeFileString(at("source"), "original");
      yield* fs.writeFileString(at("existing"), "keep");
      const item = editableItem(yield* scan(volume), "source");
      const rename = (destination: string, disk = volume) =>
        planStorageChange(disk, { ...item, action: "rename", destination });
      const move = (destination: string) =>
        planStorageChange(volume, { ...item, action: "move", destination });

      expect(yield* Effect.promise(() => rename("new name"))).toMatchObject({
        file: item.path,
        target: at("new name"),
        directory: false,
      });
      expect(yield* Effect.promise(() => move(at("destination")))).toMatchObject({
        file: item.path,
        target: at("destination", "source"),
      });
      for (const name of ["existing", "../escape", "..\\escape", ".git", "name\0tail"]) {
        yield* refused(() => rename(name));
      }
      for (const name of ["existing:stream", "NUL.txt"]) {
        yield* refused(() => rename(name, { ...volume, platform: "win32" }));
      }
      yield* refused(() => move([at("destination"), "..", "destination"].join(path.sep)));
      yield* fs.writeFileString(at("destination", "source"), "keep");
      yield* refused(() => move(at("destination")));
      yield* fs.writeFileString(item.path, "different content");
      yield* refused(() => rename("new name"));
      expect(yield* fs.readFileString(at("destination", "source"))).toBe("keep");
      expect(yield* fs.readFileString(item.path)).toBe("different content");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("skips macOS TCC-protected folders without Full Disk Access to avoid prompt storms", () =>
    Effect.gen(function* () {
      const { at, fs, volume } = yield* fixture;
      const home = at("home");
      yield* fs.makeDirectory(at("home", "Documents"), { recursive: true });
      yield* fs.makeDirectory(at("home", "code"), { recursive: true });
      yield* fs.writeFileString(at("home", "Documents", "secret.txt"), "private");
      yield* fs.writeFileString(at("home", "code", "app.ts"), "export const ok = 1;");

      const macNoFda: Volume = {
        ...volume,
        home,
        platform: "darwin",
        fullDiskAccess: false,
      };
      const report = yield* scan(macNoFda, home);
      expect(report.partial).toBe(true);
      expect(report.entries.map((entry) => entry.name)).toEqual(["code"]);

      yield* refused((signal) => analyzeDirectory(macNoFda, at("home", "Documents"), signal));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
