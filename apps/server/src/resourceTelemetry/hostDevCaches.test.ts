import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  cleanHostDevCaches,
  devCacheCatalog,
  parseDockerDf,
  parseSimctl,
  scanHostDevCaches,
  type CacheHost,
} from "./hostDevCaches.ts";

it("resolves platform-specific paths and SDK overrides without probing the host", () => {
  const roots = (platform: NodeJS.Platform, home: string, environment = {}) =>
    Object.fromEntries(
      devCacheCatalog({ platform, home, environment }).map((item) => [item.key, item.root]),
    );
  expect(roots("darwin", "/Users/test")).toMatchObject({
    "xcode-derived-data": "/Users/test/Library/Developer/Xcode/DerivedData",
    "android-system-images": "/Users/test/Library/Android/sdk/system-images",
    "pnpm-store": "/Users/test/Library/pnpm/store",
  });
  expect(roots("linux", "/home/test", { ANDROID_HOME: "/sdk" })).toMatchObject({
    "gradle-caches": "/home/test/.gradle/caches",
    "android-system-images": "/sdk/system-images",
    "pip-cache": "/home/test/.cache/pip",
  });
  expect(roots("linux", "/home/test")).not.toHaveProperty("xcode-derived-data");
  expect(roots("win32", "C:\\Users\\test", { LOCALAPPDATA: "D:\\Local" })).toMatchObject({
    "pub-cache": "D:\\Local\\Pub\\Cache",
    "npm-cache": "D:\\Local\\npm-cache\\_cacache",
    "android-system-images": "D:\\Local\\Android\\Sdk\\system-images",
  });
});

const runtime = JSON.stringify({
  ABC: {
    identifier: "ABC-123",
    version: "18.2",
    runtimeIdentifier: "iOS",
    sizeBytes: 7800000000,
    lastUsedAt: "2026-01-01T00:00:00Z",
  },
  bad: { identifier: "--all" },
  all: { identifier: "all" },
});
const devices = JSON.stringify({
  devices: {
    iOS: [
      { name: "iPhone", udid: "D-1", dataPathSize: 123, isAvailable: false },
      { udid: "D-2", isAvailable: true },
    ],
  },
});
const df = [
  { Type: "Build Cache", Reclaimable: "14.1GB (95%)" },
  { Type: "Images", Reclaimable: "3.5MB (40%)" },
  { Type: "Containers", Reclaimable: "123B (100%)" },
  { Type: "Local Volumes", ReclaimableBytes: 1001 },
];
const nativeFixture = () => {
  const calls: string[][] = [];
  const run = (args: readonly string[]) =>
    Effect.sync(() => {
      calls.push([...args]);
      if (args.includes("df")) return df.map((r) => JSON.stringify(r)).join("\n");
      return args.includes("runtime") ? runtime : devices;
    });
  const host: CacheHost = {
    home: "/mock",
    platform: "darwin",
    environment: {},
    volumes: [],
    dockerEndpoint: Effect.succeed("unix:///a.sock"),
    execDocker: run,
    execSimctl: run,
    runningExecutables: Effect.succeed([]),
  };
  return { host, calls };
};
it.effect(
  "resolves only freshly inventoried simulator IDs and never passes caller arguments to simctl",
  () =>
    Effect.gen(function* () {
      const { host, calls } = nativeFixture();
      expect(parseSimctl(runtime, "runtime")).toMatchObject([
        {
          id: "simctl:runtime:ABC-123",
          lastUsedAt: 1767225600000,
          sizeBytes: 7800000000,
          path: null,
        },
      ]);
      const { entries } = yield* scanHostDevCaches(host, { category: "simulators" });
      expect(entries.at(-1)).toMatchObject({
        id: "simctl:unavailable",
        detail: "1",
        sizeBytes: 123,
        safety: "review",
      });
      calls.length = 0;
      const result = yield* cleanHostDevCaches(
        host,
        {
          ids: [
            "simctl:runtime:ABC-123",
            "simctl:device:D-2",
            "simctl:unavailable",
            "simctl:runtime:all",
            "simctl:device:gone",
          ],
          mode: "trash",
        },
        () => Effect.die("Unexpected file deletion"),
      );
      expect(result.failed).toHaveLength(2);
      expect(calls.filter((args) => args.includes("delete"))).toEqual([
        ["delete", "D-2"],
        ["delete", "unavailable"],
        ["runtime", "delete", "ABC-123"],
      ]);
    }),
);
it.effect("accepts Docker arrays and JSON lines, using only the fixed native prune commands", () =>
  Effect.gen(function* () {
    const { host, calls } = nativeFixture();
    const entries = parseDockerDf(JSON.stringify(df), "unix:///a.sock");
    expect(entries).toMatchObject([
      { sizeBytes: 14100000000 },
      { sizeBytes: 3500123, safety: "review" },
      { sizeBytes: 1001, safety: "review" },
    ]);
    const result = yield* cleanHostDevCaches(
      host,
      {
        ids: [...entries.map((e) => e.id), "docker:other", "docker:builder-prune"],
        mode: "permanent",
      },
      () => Effect.die("Unexpected file deletion"),
    );
    expect(result.failed.map((item) => item.id)).toEqual(["docker:other", "docker:builder-prune"]);
    expect(calls).toEqual([
      ["--host", "unix:///a.sock", "system", "df", "--format", "json"],
      ["--host", "unix:///a.sock", "builder", "prune", "-af"],
      ["--host", "unix:///a.sock", "volume", "prune", "-f"],
      ["--host", "unix:///a.sock", "system", "prune", "-af"],
    ]);
  }),
);

it.effect("rejects a Docker prune after the reviewed socket changes", () =>
  Effect.gen(function* () {
    const { host, calls } = nativeFixture();
    let endpoint = "unix:///a.sock";
    host.dockerEndpoint = Effect.sync(() => endpoint);
    const { entries } = yield* scanHostDevCaches(host, { category: "docker" });
    expect(entries).toHaveLength(3);
    endpoint = "unix:///b.sock";
    const ids = entries.map((entry) => entry.id);
    const result = yield* cleanHostDevCaches(host, { ids, mode: "permanent" }, () =>
      Effect.die("Unexpected Trash"),
    );
    expect(calls.some((args) => args.includes("prune"))).toBe(false);
    expect(result.deletedIds).toEqual([]);
    expect(new Set(result.failed.map((failure) => failure.id))).toEqual(new Set(ids));
    for (const failure of result.failed) {
      expect(failure.error).toBe("Docker context changed since scan; rescan before cleaning.");
    }
    endpoint = "unix:///a.sock";
    const switched = yield* cleanHostDevCaches(
      host,
      { ids: [entries[0]!.id], mode: "permanent" },
      () => Effect.die("Unexpected Trash"),
      Effect.sync(() => {
        endpoint = "unix:///b.sock";
      }),
    );
    expect(switched.failed).toHaveLength(1);
    expect(calls.some((args) => args.includes("prune"))).toBe(false);
  }),
);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ak-clean-" }));
  const at = (name: string) => path.join(home, name);
  const host: CacheHost = {
    platform: "darwin",
    home,
    environment: {},
    volumes: [
      { platform: "darwin", home, mount: home, privatePaths: [], protectedRoots: [], mounts: [] },
    ],
    dockerEndpoint: Effect.succeed("unix:///a.sock"),
    execDocker: () => Effect.succeed("[]"),
    execSimctl: () => Effect.succeed("{}"),
    runningExecutables: Effect.succeed([]),
  };
  const write = (name: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(at(name)), { recursive: true });
      yield* fs.writeFileString(at(name), "data");
    });
  return { host, at, fs, write };
});
it.live("scans distinct ccache locations and only cleans the chosen compiler cache", () =>
  Effect.gen(function* () {
    const { fs, host, at, write } = yield* fixture;
    const roots = [".cache/ccache", ".ccache", "custom/ccache"];
    for (const root of [...roots, ".t3/private/ccache"]) yield* write(root + "/ccache.conf");
    yield* write("my-ccache-notes/journal.md");
    yield* write(".ssh/config");
    yield* write("objects/0/CACHEDIR.TAG");
    if (symlinksSupported) yield* fs.symlink(at(".ccache"), at("alias-ccache"));
    host.volumes = host.volumes.map((v) => ({ ...v, privatePaths: [at(".t3")] }));
    const scan = (root: string) =>
      scanHostDevCaches({ ...host, environment: { CCACHE_DIR: root } }, { category: "languages" });
    const { entries } = yield* scan(at("custom/ccache"));
    expect(entries.map((e) => e.path).sort()).toEqual(roots.map(at).sort());
    expect(new Set(entries.map((e) => e.id)).size).toBe(3);
    expect(entries.every((e) => e.safety === "regenerable" && e.label === "ccache")).toBe(true);
    expect((yield* scan(at("objects"))).entries.map((e) => e.path)).toContain(at("objects"));
    for (const duplicateOrUnsafe of [
      at("my-ccache-notes"),
      at("alias-ccache"),
      at(".ssh"),
      at(".ccache"),
      at(".t3/private/ccache"),
      host.home,
      "relative",
    ]) {
      expect((yield* scan(duplicateOrUnsafe)).entries.map((e) => e.path).sort()).toEqual(
        roots.slice(0, 2).map(at).sort(),
      );
    }
    const id = entries.find((e) => e.path === at("custom/ccache"))!.id;
    const result = yield* cleanHostDevCaches(
      { ...host, environment: { CCACHE_DIR: at("custom/ccache") } },
      { mode: "permanent", ids: [id] },
      () => Effect.die("Unexpected Trash"),
    );
    expect(result.deletedIds).toEqual([id]);
    expect(yield* fs.exists(at("custom/ccache"))).toBe(false);
    expect(yield* fs.exists(at(".cache/ccache/ccache.conf"))).toBe(true);
    expect(yield* fs.exists(at(".ccache/ccache.conf"))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses a replacement MobileSync backup at the reviewed path", () =>
  Effect.gen(function* () {
    const { fs, host, at, write } = yield* fixture;
    const backup = "Library/Application Support/MobileSync/Backup/phone";
    yield* write(backup + "/old");
    const { entries } = yield* scanHostDevCaches(host, { category: "xcode" });
    const id = entries.find((entry) => entry.path === at(backup))!.id;
    yield* fs.rename(at(backup), at("original"));
    yield* write(backup + "/new");
    for (const mode of ["permanent", "trash"] as const) {
      const result = yield* cleanHostDevCaches(host, { mode, ids: [id] }, () =>
        Effect.die("Unexpected Trash"),
      );
      expect(result.failed).toEqual([
        { id, error: "Directory changed since scan; rescan before cleaning." },
      ]);
      expect(yield* fs.exists(at(backup + "/new"))).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("measures unavailable devices without trusting a simctl-supplied data path", () =>
  Effect.gen(function* () {
    const { host, write } = yield* fixture;
    yield* write("Library/Developer/CoreSimulator/Devices/A/data/file");
    host.execSimctl = (args) =>
      Effect.succeed(
        args.includes("devices")
          ? JSON.stringify({
              devices: { iOS: [{ udid: "A", isAvailable: false, dataPath: "/elsewhere" }] },
            })
          : "{}",
      );
    const { entries } = yield* scanHostDevCaches(host, { category: "simulators" });
    expect(entries[0]?.sizeBytes).toBeGreaterThan(0);
    expect(entries.at(-1)?.sizeBytes).toBe(entries[0]?.sizeBytes);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "only offers real review folders, ignores traversal and rechecks a replaced ancestor before deletion",
  () =>
    Effect.gen(function* () {
      const { fs, host, at, write } = yield* fixture;
      const archives = "Library/Developer/Xcode/Archives";
      yield* write(archives + "/2026-01-03/app");
      yield* write("Library/Android/sdk/system-images/android-36/default/arm64/image");
      yield* write(".gradle/caches/data");
      const { entries } = yield* scanHostDevCaches(host, {});
      expect(entries.filter((e) => e.safety === "review")).toHaveLength(2);
      const archive = entries.find((e) => e.path === at(archives + "/2026-01-03"))!;
      expect(archive.lastModifiedAt).toBeGreaterThan(0);
      const recycled: string[] = [];
      const result = yield* cleanHostDevCaches(
        host,
        { mode: "trash", ids: [archive.id, "subdir:xcode-archives:..%2F..", at(".gradle/caches")] },
        (file) =>
          Effect.sync(() => {
            recycled.push(file);
          }),
      );
      expect(recycled).toEqual([archive.path]);
      expect(result.failed).toHaveLength(2);
      const replaced = yield* cleanHostDevCaches(
        host,
        { ids: [archive.id], mode: "permanent" },
        () => Effect.die("Unexpected Trash"),
        Effect.gen(function* () {
          yield* fs.rename(archive.path!, at("original"));
          yield* write(archives + "/2026-01-03/new");
        }).pipe(Effect.orDie),
      );
      expect(replaced.failed).toHaveLength(1);
      expect(yield* fs.exists(at(archives + "/2026-01-03/new"))).toBe(true);
      if (!symlinksSupported) return;
      const replace = Effect.gen(function* () {
        yield* fs.rename(at(".gradle"), at("elsewhere"));
        yield* fs.symlink(at("elsewhere"), at(".gradle"));
      }).pipe(Effect.orDie);
      const rejected = yield* cleanHostDevCaches(
        host,
        { ids: ["cache:gradle-caches"], mode: "permanent" },
        () => Effect.die("Unexpected Trash"),
        replace,
      );
      expect(rejected.failed).toHaveLength(1);
      expect(yield* fs.exists(at("elsewhere/caches/data"))).toBe(true);
      expect(
        (yield* scanHostDevCaches(host, {})).entries.some((e) => e.id === "cache:gradle-caches"),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
it.live(
  "keeps running, newer and newly activated Claude versions and removes only unused binaries",
  () =>
    Effect.gen(function* () {
      if (!symlinksSupported) return;
      const { fs, host, at, write } = yield* fixture;
      const root = ".local/share/claude/versions/";
      for (const v of ["2.1.1", "2.1.2", "2.1.3", "2.1.10", "2.1.11", "settings"])
        yield* write(root + v);
      yield* fs.makeDirectory(at(".local/bin"), { recursive: true });
      const link = at(".local/bin/claude");
      yield* fs.symlink(at(root + "2.1.10"), link);
      host.runningExecutables = Effect.succeed([at(root + "2.1.2")]);
      const { entries } = yield* scanHostDevCaches(host, { category: "ai-tools" });
      expect(entries.map((e) => e.detail).sort()).toEqual(["2.1.1", "2.1.3"]);
      const activate = Effect.gen(function* () {
        yield* fs.remove(link);
        yield* fs.symlink(at(root + "2.1.3"), link);
      }).pipe(Effect.orDie);
      const clean = (v: string, before?: Effect.Effect<void>) =>
        cleanHostDevCaches(
          host,
          {
            mode: "permanent",
            ids: [entries.find((entry) => entry.detail === v)?.id ?? "claude:version:" + v],
          },
          () => Effect.die("Unexpected Trash"),
          before,
        );
      expect((yield* clean("2.1.3", activate)).failed).toHaveLength(1);
      expect((yield* clean("2.1.2")).failed).toHaveLength(1);
      expect((yield* clean("2.1.1")).failed).toEqual([]);
      expect(yield* fs.exists(at(root + "2.1.1"))).toBe(false);
      expect(yield* fs.exists(link)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "revalidates AI cache contents, skips live work and separates archives from safe cleanup",
  () =>
    Effect.gen(function* () {
      const { fs, host, at, write } = yield* fixture;
      const logs = ".codex/log";
      const archive = ".codex/sessions/2023/03/01";
      const scratch = ".t3/userdata/providers/antigravity/local/antigravity-acp/scratch/old";
      for (const file of [
        logs + "/debug.log",
        archive + "/rollout.jsonl",
        scratch + "/note.txt",
        ".claude/.credentials.json",
        ".claude/settings.json",
        ".claude/worktrees/live/.git",
        ".claude/projects/demo/memory/MEMORY.md",
        ".codex/tmp/auth.json",
        ".claude/debug/memory/note.md",
        ".local/share/opencode/opencode.db",
      ])
        yield* write(file);
      for (const file of [archive + "/rollout.jsonl", archive, scratch + "/note.txt", scratch])
        yield* fs.utimes(at(file), 1, 1);
      host.volumes = host.volumes.map((v) => ({ ...v, privatePaths: [at(".t3")] }));
      const { entries } = yield* scanHostDevCaches(host, { category: "ai-clis" });
      expect(entries.map((e) => e.path).sort()).toEqual([archive, logs, scratch].map(at).sort());
      expect(entries.filter((e) => e.safety === "regenerable").map((e) => e.path)).toEqual([
        at(logs),
      ]);
      host.runningExecutables = Effect.succeed(["/bin/antigravity-acp"]);
      yield* fs.writeFileString(at(logs + "/debug.log"), "new log data");
      const recycled: string[] = [];
      const result = yield* cleanHostDevCaches(
        host,
        { ids: entries.map((e) => e.id), mode: "trash" },
        (file) =>
          Effect.sync(() => {
            recycled.push(file);
          }),
      );
      expect(result.failed).toHaveLength(2);
      expect(recycled).toEqual([at(archive)]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
