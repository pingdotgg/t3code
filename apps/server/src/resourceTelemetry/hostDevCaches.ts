// Adapted from https://github.com/XcodesOrg/XcodesCleanupKit (MIT, Copyright (c) 2026 XcodesCleanupKit contributors)
// and https://github.com/jemishavasoya/dev-cleaner (MIT, Copyright (c) 2025 Jemish Vasoya).
// oxlint-disable effecttsgo/node-builtin-import -- Cross-platform path resolution and link-safe bigint file identity checks.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  HostStorageError,
  type HostDevCacheEntry,
  type HostDevCacheCategory,
  type HostDevCacheSafety,
  type HostScanDevCachesInput,
  type HostScanDevCachesResult,
  type HostCleanDevCachesInput,
  type HostCleanDevCachesResult,
} from "@t3tools/contracts/resourceTelemetry";
import { devCacheMessages } from "@t3tools/shared/devCacheMessages";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import { canChange, directory, folderSize, metadata, within, type Volume } from "./storageFiles.ts";

type Key = keyof typeof devCacheMessages;
interface Host {
  platform: NodeJS.Platform;
  home: string;
  environment: Readonly<Record<string, string | undefined>>;
}
type Runner = (args: readonly string[]) => Effect.Effect<string, HostStorageError>;
export interface CacheHost extends Host {
  volumes: readonly Volume[];
  execDocker: Runner;
  execSimctl: Runner;
  runningExecutables: Effect.Effect<readonly string[], HostStorageError>;
}

function copy(key: Key) {
  const [label, explanation] = devCacheMessages[key];
  return { label, explanation };
}

export function devCacheCatalog({ platform, home, environment }: Host) {
  const win = platform === "win32";
  const mac = platform === "darwin";
  const { join, isAbsolute } = win ? NodePath.win32 : NodePath.posix;
  const local = environment.LOCALAPPDATA || join(home, "AppData", "Local");
  const cache = mac ? join(home, "Library", "Caches") : win ? local : join(home, ".cache");
  const sdk =
    environment.ANDROID_HOME ||
    environment.ANDROID_SDK_ROOT ||
    (win ? join(local, "Android", "Sdk") : join(home, mac ? "Library/Android/sdk" : "Android/Sdk"));
  const entries: {
    key: Key;
    category: HostDevCacheCategory;
    root: string;
    depth: number;
    safety: HostDevCacheSafety;
  }[] = [];
  const add = (
    key: Key,
    category: HostDevCacheCategory,
    root: string,
    depth = 0,
    safety: HostDevCacheSafety = depth ? "review" : "regenerable",
  ) => {
    if (isAbsolute(root) && !isNetworkPath(root))
      entries.push({ key, category, root, depth, safety });
  };
  if (mac) {
    const xcode = join(home, "Library/Developer/Xcode");
    add("xcode-derived-data", "xcode", join(xcode, "DerivedData"));
    add("xcode-caches", "xcode", join(cache, "com.apple.dt.Xcode"));
    add("xcode-previews", "xcode", join(xcode, "UserData/Previews"));
    add("xcode-docs-cache", "xcode", join(xcode, "DocumentationCache"));
    add("xcode-xctest-devices", "xcode", join(home, "Library/Developer/XCTestDevices"));
    add(
      "core-simulator-caches",
      "simulators",
      join(home, "Library/Developer/CoreSimulator/Caches"),
    );
    add("cocoapods-cache", "xcode", join(cache, "CocoaPods"));
    add("swiftpm-cache", "xcode", join(cache, "org.swift.swiftpm"));
    for (const [key, name] of [
      ["ios-device-support", "iOS DeviceSupport"],
      ["watchos-device-support", "watchOS DeviceSupport"],
      ["tvos-device-support", "tvOS DeviceSupport"],
      ["visionos-device-support", "visionOS DeviceSupport"],
      ["ios-device-logs", "iOS Device Logs"],
      ["xcode-archives", "Archives"],
    ] as const)
      add(key, "xcode", join(xcode, name), 1);
    add("mobile-backups", "xcode", join(home, "Library/Application Support/MobileSync/Backup"), 1);
  }
  add("gradle-caches", "android", join(home, ".gradle/caches"));
  add("android-build-cache", "android", join(home, ".android/build-cache"));
  add("android-system-images", "android", join(sdk, "system-images"), 3);
  add(
    "pub-cache",
    "flutter",
    win ? join(local, "Pub/Cache") : join(home, ".pub-cache"),
    0,
    "review",
  );
  add("npm-cache", "node", win ? join(local, "npm-cache/_cacache") : join(home, ".npm/_cacache"));
  add("yarn-cache", "node", join(cache, win ? "Yarn/Cache" : mac ? "Yarn" : "yarn"));
  add("bun-cache", "node", join(home, ".bun/install/cache"));
  add(
    "pnpm-store",
    "node",
    win
      ? join(local, "pnpm/store")
      : join(home, mac ? "Library/pnpm/store" : ".local/share/pnpm/store"),
    0,
    "review",
  );
  add("cargo-cache", "languages", join(home, ".cargo/registry/cache"));
  add("go-build", "languages", join(cache, "go-build"));
  add("pip-cache", "languages", join(cache, win ? "pip/Cache" : "pip"));
  add("uv-cache", "languages", join(cache, win ? "uv/cache" : "uv"));
  add(
    "claude-old-versions",
    "ai-tools",
    join(home, ".local/share/claude/versions"),
    1,
    "regenerable",
  );
  return entries;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function bytes(value: unknown) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)\s*([kmgtp]?)(i?)b?(?:\s*\([\d.]+%\))?$/i.exec(value.trim());
  if (!match) return null;
  const size = Math.round(
    Number(match[1]) * (match[3] ? 1024 : 1000) ** " kmgtp".indexOf(match[2]?.toLowerCase() || " "),
  );
  return Number.isSafeInteger(size) ? size : null;
}
function timestamp(value: unknown) {
  const ms = typeof value === "string" ? Date.parse(value) : value;
  return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
}
function identifier(value: unknown) {
  return typeof value === "string" &&
    /^[a-z0-9][a-z0-9._-]{0,160}$/i.test(value) &&
    !["all", "unavailable", "booted"].includes(value.toLowerCase())
    ? value
    : null;
}

export function parseSimctl(text: string, kind: "runtime" | "device"): HostDevCacheEntry[] {
  const parsed: unknown = JSON.parse(text);
  const source = kind === "device" ? record(parsed).devices : (record(parsed).runtimes ?? parsed);
  const rows = Array.isArray(source)
    ? source
    : Object.entries(record(source)).flatMap(([key, value]) =>
        kind === "runtime" && typeof value === "object" && value !== null
          ? [
              {
                ...record(value),
                identifier: record(value).identifier ?? record(value).uuid ?? key,
              },
            ]
          : value,
      );
  const entries: HostDevCacheEntry[] = [];
  let unavailable = 0;
  let total: number | null = 0;
  for (const row of rows) {
    const item = record(row);
    const id = identifier(kind === "runtime" ? (item.identifier ?? item.uuid) : item.udid);
    if (!id) continue;
    const name = kind === "runtime" ? (item.name ?? item.runtimeIdentifier) : item.name;
    const sizeBytes = bytes(
      item.sizeBytes ?? item.size ?? item.diskSize ?? item.dataPathSize ?? item.diskSizeBytes,
    );
    const lastUsedAt = timestamp(
      item.lastUsedAt ?? item.lastUsage ?? item.lastUsed ?? item.lastBootedAt,
    );
    const orphan = kind === "device" && item.isAvailable === false;
    if (orphan) {
      unavailable++;
      total = total === null || sizeBytes === null ? null : total + sizeBytes;
    }
    entries.push({
      ...copy(kind),
      id: "simctl:" + kind + ":" + id,
      category: "simulators",
      actionKind: kind === "runtime" ? "simctl-runtime" : "simctl-device",
      safety: "review",
      path: null,
      detail: [name, item.version, id].filter((s) => typeof s === "string").join(" · "),
      sizeBytes,
      lastModifiedAt: null,
      lastUsedAt,
      ...(orphan ? { unavailable: true } : {}),
    });
  }
  if (unavailable)
    entries.push({
      ...copy("unavailable"),
      id: "simctl:unavailable",
      category: "simulators",
      actionKind: "simctl-unavailable",
      detail: String(unavailable),
      path: null,
      safety: "review",
      sizeBytes: total,
      lastModifiedAt: null,
    });
  return entries;
}

const dockerPrunes = {
  builder: ["builder", "prune", "-af"],
  system: ["system", "prune", "-af"],
  volume: ["volume", "prune", "-f"],
} as const;
export function parseDockerDf(text: string): HostDevCacheEntry[] {
  const rows: unknown[] = text.trimStart().startsWith("[")
    ? JSON.parse(text)
    : text
        .split(/\r?\n/)
        .filter((s) => s.trim())
        .map((s) => JSON.parse(s));
  const sizes = new Map<string, number>();
  for (const row of rows) {
    const { Type, Reclaimable, ReclaimableBytes } = record(row);
    const size = bytes(ReclaimableBytes ?? Reclaimable);
    if (typeof Type === "string" && size !== null) sizes.set(Type.toLowerCase(), size);
  }
  const entries: HostDevCacheEntry[] = [];
  for (const key of ["builder", "system", "volume"] as const) {
    const sizeBytes =
      key === "builder"
        ? sizes.get("build cache")
        : key === "volume"
          ? sizes.get("local volumes")
          : (sizes.get("images") ?? 0) + (sizes.get("containers") ?? 0);
    if (!sizeBytes) continue;
    entries.push({
      ...copy(key),
      id: "docker:" + key + "-prune",
      category: "docker",
      actionKind: "docker-prune",
      detail: "docker " + dockerPrunes[key].join(" "),
      sizeBytes,
      lastModifiedAt: null,
      path: null,
      safety: key === "builder" ? "regenerable" : "review",
    });
  }
  return entries;
}

type CatalogItem = ReturnType<typeof devCacheCatalog>[number];
const failed = (message: string) => () => new HostStorageError({ message });
const version = /^\d+\.\d+\.\d+(?:\.exe)?$/;
const compareVersion = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

const unusedVersions = Effect.fnUntraced(function* (
  host: CacheHost,
  root: string,
  names: string[],
) {
  const launcher = NodePath.join(
    host.home,
    ".local/bin",
    host.platform === "win32" ? "claude.exe" : "claude",
  );
  const target = yield* Effect.tryPromise({
    try: async () => ((await metadata(launcher)) ? NodeFSP.realpath(launcher) : null),
    catch: failed("Could not verify the Claude launcher."),
  });
  const running = yield* host.runningExecutables;
  const normalize = (file: string) => (host.platform === "win32" ? file.toLowerCase() : file);
  const protectedFiles = new Set([...running, ...(target ? [target] : [])].map(normalize));
  const active = names.filter((name) => {
    const file = NodePath.join(root, name);
    return protectedFiles.has(normalize(file));
  });
  // When the launcher cannot be resolved, a running version is the only reliable cutoff.
  const cutoff =
    active.find((name) => target && normalize(NodePath.join(root, name)) === normalize(target)) ??
    active.sort(compareVersion).at(-1);
  if (!cutoff) return [];
  return names.filter((name) => !active.includes(name) && compareVersion(name, cutoff) < 0);
});

async function children(volume: Volume, item: CatalogItem, signal: AbortSignal) {
  if (!item.depth) return [""];
  let names = [""];
  for (let depth = 0; depth < item.depth; depth++) {
    const next: string[] = [];
    for (const name of names) {
      const folder = await directory(volume, NodePath.join(item.root, name));
      for await (const child of await NodeFSP.opendir(folder)) {
        signal.throwIfAborted();
        if (child.name.startsWith(".") || child.isSymbolicLink()) continue;
        if (
          item.key === "claude-old-versions"
            ? child.isFile() && version.test(child.name)
            : child.isDirectory()
        ) {
          next.push(NodePath.join(name, child.name));
          if (next.length > 2000) throw new HostStorageError({ message: "Too many items." });
        }
      }
    }
    names = next;
  }
  return names;
}

async function inspect(volume: Volume, file: string, binary: boolean) {
  const info = await metadata(file);
  if (
    !info ||
    (binary ? !info.isFile() || info.nlink !== 1n : !info.isDirectory()) ||
    !(await canChange(volume, file, info))
  )
    return null;
  return info;
}

function revision(info: NonNullable<Awaited<ReturnType<typeof metadata>>>) {
  return [info.dev, info.ino, info.ctimeNs].join("-");
}

const files = Effect.fnUntraced(function* (
  host: CacheHost,
  input: HostScanDevCachesInput,
  requested?: Set<string>,
) {
  const entries: HostDevCacheEntry[] = [];
  const revisions = new Map<string, string>();
  let partial = false;
  const deadline = AbortSignal.timeout(120000);
  for (const item of devCacheCatalog(host)) {
    if (input.category && input.category !== item.category) continue;
    const binary = item.key === "claude-old-versions";
    const prefix = binary
      ? "claude:version:"
      : item.depth
        ? "subdir:" + item.key + ":"
        : "cache:" + item.key;
    if (
      requested &&
      ![...requested].some((id) => (item.depth ? id.startsWith(prefix) : id === prefix))
    )
      continue;
    const volume = host.volumes.find((v) => within(v.mount, item.root));
    if (!volume) continue;
    if (deadline.aborted) {
      partial = true;
      break;
    }
    const names = yield* Effect.tryPromise({
      try: async (signal) =>
        (await metadata(item.root))
          ? children(volume, item, AbortSignal.any([deadline, signal]))
          : [],
      catch: failed("Could not list cache folders."),
    }).pipe(
      Effect.filterOrElse(
        (names) => !binary || names.length === 0,
        (names) => unusedVersions(host, item.root, names),
      ),
      Effect.orElseSucceed(() => {
        partial = true;
        return [];
      }),
    );
    for (const name of names) {
      if (deadline.aborted || entries.length >= 500) {
        partial = true;
        break;
      }
      const id = prefix + encodeURIComponent(name);
      if (requested && !requested.has(id)) continue;
      const file = NodePath.join(item.root, name);
      const candidate = yield* Effect.tryPromise({
        try: async (signal) => {
          const info = await inspect(volume, file, binary);
          if (!info) return null;
          if (requested) {
            revisions.set(file, revision(info));
            return { sizeBytes: null, lastModifiedAt: Number(info.mtimeMs) };
          }
          const size = binary
            ? { bytes: Number(info.size), partial: false }
            : await folderSize(volume, file, AbortSignal.any([deadline, signal]));
          if (size.partial) partial = true;
          return {
            sizeBytes: size.partial ? null : size.bytes,
            lastModifiedAt: Number(info.mtimeMs),
          };
        },
        catch: failed("Could not measure this cache."),
      }).pipe(
        Effect.orElseSucceed(() => {
          partial = true;
          return null;
        }),
      );
      if (candidate)
        entries.push({
          ...copy(item.key),
          ...candidate,
          id,
          path: file,
          detail: name,
          category: item.category,
          safety: item.safety,
          actionKind: "file",
        });
    }
  }
  return { entries, partial, revisions };
});

// Some simctl versions omit dataPathSize. Measure only the standard device directory,
// never a path supplied by the tool, and keep all deletion inside simctl.
async function measureDevices(host: CacheHost, entries: HostDevCacheEntry[], signal: AbortSignal) {
  const deadline = AbortSignal.timeout(45000);
  const stop = AbortSignal.any([deadline, signal]);
  let unavailable: number | null = 0;
  const measured: HostDevCacheEntry[] = [];
  for (const entry of entries) {
    signal.throwIfAborted();
    if (entry.actionKind === "simctl-unavailable") {
      measured.push({ ...entry, sizeBytes: unavailable });
      continue;
    }
    let sizeBytes = entry.sizeBytes;
    if (sizeBytes === null && !deadline.aborted) {
      const file = NodePath.join(
        host.home,
        "Library/Developer/CoreSimulator/Devices",
        entry.id.slice("simctl:device:".length),
      );
      const volume = host.volumes.find((v) => within(v.mount, file));
      if (volume) {
        const size = await directory(volume, file)
          .then((root) => folderSize(volume, root, stop))
          .catch(() => null);
        if (size && !size.partial) sizeBytes = size.bytes;
      }
    }
    if (entry.unavailable)
      unavailable = unavailable === null || sizeBytes === null ? null : unavailable + sizeBytes;
    measured.push({ ...entry, sizeBytes });
  }
  return measured;
}

function managed(host: CacheHost, input: HostScanDevCachesInput, requested?: Set<string>) {
  const include = (category: HostDevCacheCategory, prefix: string) =>
    (!input.category || input.category === category) &&
    (!requested || [...requested].some((id) => id.startsWith(prefix)));
  const query = (result: ReturnType<Runner>, parse: (text: string) => HostDevCacheEntry[]) =>
    result.pipe(
      Effect.flatMap((text) =>
        Effect.try({ try: () => parse(text), catch: failed("Invalid inventory.") }),
      ),
      Effect.orElseSucceed(() => [] as HostDevCacheEntry[]),
    );
  return Effect.all(
    [
      host.platform === "darwin" && include("simulators", "simctl:runtime:")
        ? query(host.execSimctl(["runtime", "list", "-j"]), (text) => parseSimctl(text, "runtime"))
        : Effect.succeed([]),
      host.platform === "darwin" &&
      (include("simulators", "simctl:device:") || include("simulators", "simctl:unavailable"))
        ? query(host.execSimctl(["list", "devices", "-j"]), (text) =>
            parseSimctl(text, "device"),
          ).pipe(
            Effect.filterOrElse(
              () => requested !== undefined,
              (entries) => Effect.promise((signal) => measureDevices(host, entries, signal)),
            ),
          )
        : Effect.succeed([]),
      include("docker", "docker:")
        ? query(host.execDocker(["system", "df", "--format", "json"]), parseDockerDf)
        : Effect.succeed([]),
    ],
    { concurrency: 3 },
  ).pipe(Effect.map((groups) => groups.flat()));
}

export const scanHostDevCaches = Effect.fn("HostStorage.scanDevCaches")(function* (
  host: CacheHost,
  input: HostScanDevCachesInput,
): Effect.fn.Return<HostScanDevCachesResult, HostStorageError> {
  const [local, native] = yield* Effect.all([files(host, input), managed(host, input)], {
    concurrency: 2,
  });
  return { entries: [...native, ...local.entries], partial: local.partial };
});

function nativeAction(host: CacheHost, entry: HostDevCacheEntry) {
  switch (entry.actionKind) {
    case "docker-prune": {
      const key = (["builder", "system", "volume"] as const).find(
        (k) => entry.id === "docker:" + k + "-prune",
      );
      if (key) return host.execDocker(dockerPrunes[key]);
      break;
    }
    case "simctl-runtime":
      return host.execSimctl(["runtime", "delete", entry.id.slice("simctl:runtime:".length)]);
    case "simctl-device":
      return host.execSimctl(["delete", entry.id.slice("simctl:device:".length)]);
    case "simctl-unavailable":
      return host.execSimctl(["delete", "unavailable"]);
  }
  return Effect.fail(failed("Unknown native action.")());
}

type Recycle = (file: string, directory: boolean) => Effect.Effect<void, HostStorageError>;
const removeFile = Effect.fnUntraced(function* (
  host: CacheHost,
  file: string,
  expected: string | undefined,
  binary: boolean,
  mode: HostCleanDevCachesInput["mode"],
  recycle: Recycle,
) {
  const volume = host.volumes.find((v) => within(v.mount, file));
  const changed = failed("Cache changed or protected. Scan again.");
  if (!volume) return yield* changed();
  if (binary) {
    const name = NodePath.basename(file);
    // Re-read both the symlink and live processes immediately before removing a version.
    const names = yield* Effect.tryPromise({
      try: () => NodeFSP.readdir(NodePath.dirname(file)),
      catch: changed,
    });
    if (
      !(yield* unusedVersions(
        host,
        NodePath.dirname(file),
        names.filter((n) => version.test(n)),
      )).includes(name)
    )
      return yield* changed();
  }
  yield* Effect.tryPromise({
    try: async () => {
      const info = await inspect(volume, file, binary);
      if (!info || revision(info) !== expected) throw changed();
      if (mode === "permanent") await NodeFSP.rm(file, { recursive: !binary });
    },
    catch: changed,
  });
  if (mode === "trash") yield* recycle(file, !binary);
});

export const cleanHostDevCaches = Effect.fn("HostStorage.cleanDevCaches")(function* (
  host: CacheHost,
  input: HostCleanDevCachesInput,
  recycle: Recycle,
  beforeChange?: Effect.Effect<void, HostStorageError>,
): Effect.fn.Return<HostCleanDevCachesResult, HostStorageError> {
  const ids = new Set(input.ids);
  const local = yield* files(host, {}, ids);
  const native = yield* managed(host, {}, ids);
  const inventory = new Map([...local.entries, ...native].map((entry) => [entry.id, entry]));
  const deletedIds: string[] = [];
  const failures: { id: string; error: string }[] = [];
  // Removing runtimes or containers first could make additional devices or volumes eligible for pruning.
  const last = (id: string) =>
    Number(id === "docker:system-prune" || inventory.get(id)?.actionKind === "simctl-runtime");
  for (const id of [...ids].sort((a, b) => last(a) - last(b))) {
    const entry = inventory.get(id);
    if (!entry) {
      failures.push({ id, error: "Unknown, active or protected item. Scan again." });
      continue;
    }
    if (beforeChange) yield* beforeChange;
    const action: Effect.Effect<unknown, HostStorageError> =
      entry.path === null
        ? nativeAction(host, entry)
        : removeFile(
            host,
            entry.path,
            local.revisions.get(entry.path),
            entry.category === "ai-tools",
            input.mode,
            recycle,
          );
    const error = yield* action.pipe(
      Effect.match({ onFailure: (e) => e.message, onSuccess: () => null }),
      Effect.uninterruptible,
    );
    if (error) failures.push({ id, error });
    else deletedIds.push(id);
  }
  return { deletedIds, failed: failures };
});
