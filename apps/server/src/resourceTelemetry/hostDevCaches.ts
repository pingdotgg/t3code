// Adapted from https://github.com/XcodesOrg/XcodesCleanupKit (MIT, Copyright (c) 2026 XcodesCleanupKit contributors)
// and https://github.com/jemishavasoya/dev-cleaner (MIT, Copyright (c) 2025 Jemish Vasoya).
// oxlint-disable effecttsgo/node-builtin-import -- Cross-platform path resolution and link-safe bigint file identity checks.
import * as NodeCrypto from "node:crypto";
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
import {
  cacheDirectoryChanged,
  devCacheMessages,
  dockerContextChanged,
} from "@t3tools/shared/devCacheMessages";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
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
  dockerEndpoint: Effect.Effect<string, HostStorageError>;
  execDocker: Runner;
  execSimctl: Runner;
  runningExecutables: Effect.Effect<readonly string[], HostStorageError>;
  registeredWorktrees?: Effect.Effect<ReadonlySet<string>, HostStorageError>;
}

function copy(key: Key) {
  const [label, explanation] = devCacheMessages[key];
  return { label, explanation };
}

export function devCacheCatalog({ platform, home, environment }: Host) {
  const win = platform === "win32";
  const mac = platform === "darwin";
  const { join, isAbsolute, resolve, sep } = win ? NodePath.win32 : NodePath.posix;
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
  const ccacheRoots = new Set([join(home, ".cache/ccache"), join(home, ".ccache")]);
  const override = environment.CCACHE_DIR;
  if (
    override &&
    isAbsolute(override) &&
    !isNetworkPath(override) &&
    !override.split(sep).includes("..")
  ) {
    ccacheRoots.add(resolve(override));
  }
  for (const root of ccacheRoots) add("ccache", "languages", root);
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
  add("codex-tmp", "ai-clis", join(home, ".codex/tmp"));
  add("codex-log", "ai-clis", join(home, ".codex/log"));
  add("codex-archives", "ai-clis", join(home, ".codex/sessions"), 3);
  add("claude-debug", "ai-clis", join(home, ".claude/debug"));
  add("claude-snapshots", "ai-clis", join(home, ".claude/shell-snapshots"));
  add("claude-history", "ai-clis", join(home, ".claude/file-history"), 1);
  add("claude-worktrees", "ai-clis", join(home, ".claude/worktrees"), 1);
  add("opencode-cache", "ai-clis", join(home, ".cache/opencode"));
  add("opencode-log", "ai-clis", join(home, ".local/share/opencode/log"));
  const providers = join(home, ".t3/userdata/providers/antigravity");
  add("antigravity-logs", "ai-clis", providers, 3);
  add("antigravity-scratch", "ai-clis", providers, 4);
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
function fingerprint(value: string) {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function dockerId(key: keyof typeof dockerPrunes, endpoint: string) {
  return "docker:" + key + "-prune:" + fingerprint(endpoint);
}

export function parseDockerDf(text: string, endpoint: string): HostDevCacheEntry[] {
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
      id: dockerId(key, endpoint),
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

// Only the two fixed ACP leaves may cross the app-data exclusion. Never expose a general storage path.
function cacheVolume(host: CacheHost, file: string, antigravity: boolean) {
  const volume = host.volumes.find((v) => within(v.mount, file));
  if (!volume || !antigravity) return volume;
  const root = NodePath.join(host.home, ".t3/userdata/providers/antigravity");
  if (!within(root, file)) return undefined;
  return { ...volume, privatePaths: volume.privatePaths.filter((p) => !within(p, root)) };
}

async function aiRevision(
  volume: Volume,
  file: string,
  key: Key,
  now: number,
  signal: AbortSignal,
) {
  if (key === "antigravity-scratch") {
    const brain = NodePath.join(
      NodePath.dirname(NodePath.dirname(file)),
      "brain",
      NodePath.basename(file),
    );
    if (await metadata(brain)) return null;
  }
  const pending = [file];
  const revisions: string[] = [];
  const cold = key === "codex-archives" || key.startsWith("antigravity-");
  const cutoff = now - 30 * 86400000;
  while (pending.length) {
    signal.throwIfAborted();
    const current = pending.pop()!;
    if (
      /^(?:memory|brain|auth|tokens?|credentials?|secrets?|settings|\.credentials)(?:\.|$)/i.test(
        NodePath.basename(current),
      )
    )
      return null;
    const info = await metadata(current);
    if (
      !info ||
      revisions.length >= 10000 ||
      !(await canChange(volume, current, info)) ||
      (cold && Number(info.mtimeMs) > cutoff) ||
      (info.isFile() && info.nlink !== 1n)
    )
      return null;
    revisions.push(revision(current, info));
    if (!info.isDirectory()) continue;
    for await (const entry of await NodeFSP.opendir(current)) {
      if (
        key === "claude-worktrees" ||
        entry.isSymbolicLink() ||
        pending.length >= 10000 ||
        (key === "codex-archives" && (!entry.isFile() || !entry.name.endsWith(".jsonl")))
      )
        return null;
      pending.push(NodePath.join(current, entry.name));
    }
  }
  return fingerprint(revisions.sort().join("-"));
}

async function children(volume: Volume, item: CatalogItem, signal: AbortSignal) {
  if (!item.depth) return [""];
  let names = [""];
  for (let depth = 0; depth < item.depth; depth++) {
    const next: string[] = [];
    for (const name of names) {
      const target = NodePath.join(item.root, name);
      if (item.key.startsWith("antigravity-") && !(await metadata(target))) continue;
      const folder = await directory(volume, target);
      for await (const child of await NodeFSP.opendir(folder)) {
        signal.throwIfAborted();
        if (child.name.startsWith(".") || child.isSymbolicLink()) continue;
        if (item.key.startsWith("antigravity-")) {
          if (depth === 1 && child.name !== "antigravity-acp") continue;
          if (depth === 2 && child.name !== (item.key === "antigravity-logs" ? "logs" : "scratch"))
            continue;
        }
        if (
          item.key === "codex-archives" &&
          !(depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(child.name)
        )
          continue;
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

async function isCompilerCache(root: string) {
  // Require concrete ccache artifacts inside the directory; a matching folder name alone is never enough.
  if (
    (await metadata(NodePath.join(root, "ccache.conf")))?.isFile() ||
    (await metadata(NodePath.join(root, "CACHEDIR.TAG")))?.isFile() ||
    (await metadata(NodePath.join(root, "ccache.db")))?.isFile()
  )
    return true;
  for (const shard of "0123456789abcdef") {
    const dir = NodePath.join(root, shard);
    if (
      (await metadata(dir))?.isDirectory() &&
      ((await metadata(NodePath.join(dir, "CACHEDIR.TAG")))?.isFile() ||
        (await metadata(NodePath.join(dir, "stats")))?.isFile())
    )
      return true;
  }
  return false;
}

function revision(file: string, info: NonNullable<Awaited<ReturnType<typeof metadata>>>) {
  return fingerprint(
    [file, info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs].join("-"),
  );
}

function normalizeWorktreePath(platform: NodeJS.Platform, file: string) {
  const normalized = NodePath.resolve(file);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function resolveGitCommonDir(repoRoot: string): Promise<string | null> {
  const dotGit = NodePath.join(repoRoot, ".git");
  const info = await metadata(dotGit);
  if (!info) return null;
  if (info.isDirectory()) return dotGit;
  if (!info.isFile()) return null;
  const content = await NodeFSP.readFile(dotGit, "utf8").catch(() => "");
  const match = /^gitdir:\s*(.+)$/im.exec(content);
  if (!match?.[1]) return null;
  const gitdir = NodePath.resolve(repoRoot, match[1].trim());
  const commondir = await NodeFSP.readFile(NodePath.join(gitdir, "commondir"), "utf8").catch(
    () => "",
  );
  return commondir.trim() ? NodePath.resolve(gitdir, commondir.trim()) : gitdir;
}

async function scanGitRegisteredWorktrees(
  platform: NodeJS.Platform,
  roots: readonly string[],
  out: Set<string>,
) {
  const visited = new Set<string>();
  for (const root of roots) {
    const common = await resolveGitCommonDir(root).catch(() => null);
    if (!common || visited.has(common)) continue;
    visited.add(common);
    const worktreesDir = NodePath.join(common, "worktrees");
    const entries = await NodeFSP.readdir(worktreesDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const gitdirFile = NodePath.join(worktreesDir, entry.name, "gitdir");
      const raw = await NodeFSP.readFile(gitdirFile, "utf8").catch(() => "");
      const line = raw.trim();
      if (!line) continue;
      const wtPath = NodePath.dirname(NodePath.resolve(NodePath.dirname(gitdirFile), line));
      out.add(normalizeWorktreePath(platform, wtPath));
      const realWt = await NodeFSP.realpath(wtPath).catch(() => null);
      if (realWt) out.add(normalizeWorktreePath(platform, realWt));
    }
  }
}

const collectRegisteredWorktrees = Effect.fnUntraced(function* (host: CacheHost) {
  const result = new Set<string>();
  if (host.registeredWorktrees) {
    const explicit = yield* host.registeredWorktrees;
    for (const p of explicit) result.add(normalizeWorktreePath(host.platform, p));
  }
  const roots = new Set<string>();
  for (const volume of host.volumes) {
    for (const r of volume.protectedRoots) roots.add(r);
  }
  // Also inspect direct top-level directories under home (shallow, no recursion) to catch standalone repos.
  const homeChildren = yield* Effect.tryPromise({
    try: () => NodeFSP.readdir(host.home, { withFileTypes: true }),
    catch: () => new HostStorageError({ message: "Could not read home directory." }),
  }).pipe(Effect.orElseSucceed(() => []));
  for (const child of homeChildren) {
    if (child.isDirectory() && !child.name.startsWith("."))
      roots.add(NodePath.join(host.home, child.name));
  }
  yield* Effect.tryPromise({
    try: () => scanGitRegisteredWorktrees(host.platform, [...roots], result),
    catch: () => new HostStorageError({ message: "Could not inspect registered Git worktrees." }),
  });
  return result;
});

function antigravityActive(host: CacheHost) {
  return host.runningExecutables.pipe(
    Effect.map((paths) =>
      paths.some((p) => /antigravity|agy-acp|(?:^|[\\/])agy(?:\.exe)?$/i.test(p)),
    ),
    Effect.orElseSucceed(() => true),
  );
}
const files = Effect.fnUntraced(function* (
  host: CacheHost,
  input: HostScanDevCachesInput,
  requested?: Set<string>,
) {
  const entries: HostDevCacheEntry[] = [];
  const revisions = new Map<string, string>();
  const requestedNames =
    requested && new Set([...requested].map((id) => id.replace(/:[0-9a-f]{24}$/, "")));
  let partial = false;
  const now = yield* Clock.currentTimeMillis;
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
      requestedNames &&
      ![...requestedNames].some((id) => (item.depth ? id.startsWith(prefix) : id === prefix))
    )
      continue;
    const ai = item.category === "ai-clis";
    const antigravity = item.key.startsWith("antigravity-");
    const volume = cacheVolume(host, item.root, antigravity);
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
    if (antigravity && names.length && (yield* antigravityActive(host))) continue;
    let registered: ReadonlySet<string> | null = null;
    if (item.key === "claude-worktrees" && names.length) {
      const regResult = yield* Effect.result(collectRegisteredWorktrees(host));
      if (regResult._tag === "Failure") {
        // Fail closed when registered worktree status cannot be verified.
        partial = true;
        continue;
      }
      registered = regResult.success;
    }
    for (const name of names) {
      if (deadline.aborted || entries.length >= 500) {
        partial = true;
        break;
      }
      const baseId = prefix + encodeURIComponent(name);
      if (requestedNames && !requestedNames.has(baseId)) continue;
      const file = NodePath.join(item.root, name);
      if (registered) {
        const normalizedFile = normalizeWorktreePath(host.platform, file);
        const realFile = yield* Effect.tryPromise({
          try: () => NodeFSP.realpath(file),
          catch: () => new HostStorageError({ message: "Could not resolve worktree path." }),
        }).pipe(
          Effect.map((p) => normalizeWorktreePath(host.platform, p)),
          Effect.orElseSucceed(() => normalizedFile),
        );
        if (registered.has(normalizedFile) || registered.has(realFile)) continue;
      }
      const candidate = yield* Effect.tryPromise({
        try: async (signal) => {
          const info = await inspect(volume, file, binary);
          if (!info || (item.key === "ccache" && !(await isCompilerCache(file)))) return null;
          const current = ai
            ? await aiRevision(volume, file, item.key, now, AbortSignal.any([deadline, signal]))
            : revision(file, info);
          if (!current) return null;
          const id = ai || item.depth || item.key === "ccache" ? baseId + ":" + current : baseId;
          if (requested) {
            revisions.set(file, current);
            return { id, sizeBytes: null, lastModifiedAt: Number(info.mtimeMs) };
          }
          const size = binary
            ? { bytes: Number(info.size), partial: false }
            : await folderSize(volume, file, AbortSignal.any([deadline, signal]));
          if (size.partial) partial = true;
          return {
            id,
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
          path: file,
          detail: ai || item.key === "ccache" ? file : name,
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
  const docker = host.dockerEndpoint.pipe(
    Effect.flatMap((endpoint) => {
      const suffix = ":" + fingerprint(endpoint);
      if (
        requested &&
        ![...requested].some((id) => id.startsWith("docker:") && id.endsWith(suffix))
      )
        return Effect.succeed({ entries: [], suffix });
      return query(
        host.execDocker(["--host", endpoint, "system", "df", "--format", "json"]),
        (text) => parseDockerDf(text, endpoint),
      ).pipe(Effect.map((entries) => ({ entries, suffix })));
    }),
    Effect.orElseSucceed(() => null),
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
      include("docker", "docker:") ? docker : Effect.succeed(null),
    ],
    { concurrency: 3 },
  ).pipe(
    Effect.map(([runtimes, devices, daemon]) => ({
      entries: [...runtimes, ...devices, ...(daemon?.entries ?? [])],
      dockerSuffix: daemon?.suffix,
    })),
  );
}

export const scanHostDevCaches = Effect.fn("HostStorage.scanDevCaches")(function* (
  host: CacheHost,
  input: HostScanDevCachesInput,
): Effect.fn.Return<HostScanDevCachesResult, HostStorageError> {
  const [local, native] = yield* Effect.all([files(host, input), managed(host, input)], {
    concurrency: 2,
  });
  return { entries: [...native.entries, ...local.entries], partial: local.partial };
});

function nativeAction(host: CacheHost, entry: HostDevCacheEntry) {
  switch (entry.actionKind) {
    case "docker-prune": {
      return host.dockerEndpoint.pipe(
        Effect.mapError(failed(dockerContextChanged)),
        Effect.flatMap((endpoint) => {
          const key = (["builder", "system", "volume"] as const).find(
            (k) => entry.id === dockerId(k, endpoint),
          );
          return key
            ? host.execDocker(["--host", endpoint, ...dockerPrunes[key]])
            : Effect.fail(failed(dockerContextChanged)());
        }),
      );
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
  entry: HostDevCacheEntry,
  mode: HostCleanDevCachesInput["mode"],
  recycle: Recycle,
) {
  const now = yield* Clock.currentTimeMillis;
  const binary = entry.category === "ai-tools";
  const ai =
    entry.category === "ai-clis"
      ? devCacheCatalog(host).find((item) =>
          entry.id.startsWith((item.depth ? "subdir:" : "cache:") + item.key + ":"),
        )
      : undefined;
  const antigravity = ai?.key.startsWith("antigravity-") === true;
  const volume = cacheVolume(host, file, antigravity);
  const changed = failed(
    binary ? "Cache changed or protected. Scan again." : cacheDirectoryChanged,
  );
  if (
    !volume ||
    (entry.category === "ai-clis" && !ai) ||
    (antigravity && (yield* antigravityActive(host)))
  )
    return yield* changed();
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
  const emptyWorktree = ai?.key === "claude-worktrees";
  if (emptyWorktree) {
    const registered = yield* collectRegisteredWorktrees(host).pipe(Effect.mapError(changed));
    const normalizedFile = normalizeWorktreePath(host.platform, file);
    const realFile = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(file),
      catch: changed,
    }).pipe(Effect.map((p) => normalizeWorktreePath(host.platform, p)));
    if (registered.has(normalizedFile) || registered.has(realFile)) return yield* changed();
  }
  yield* Effect.tryPromise({
    try: async () => {
      const info = await inspect(volume, file, binary);
      if (
        !info ||
        (ai
          ? await aiRevision(volume, file, ai.key, now, AbortSignal.timeout(30000))
          : revision(file, info)) !== expected
      )
        throw changed();
      // Empty worktree directories must be removed non-recursively so a concurrent file creation fails closed.
      if (emptyWorktree) await NodeFSP.rmdir(file);
      else if (mode === "permanent") await NodeFSP.rm(file, { recursive: !binary });
    },
    catch: changed,
  });
  if (mode === "trash" && !emptyWorktree) yield* recycle(file, !binary);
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
  const inventory = new Map(
    [...local.entries, ...native.entries].map((entry) => [entry.id, entry]),
  );
  const deletedIds: string[] = [];
  const failures: { id: string; error: string }[] = [];
  // Removing runtimes or containers first could make additional devices or volumes eligible for pruning.
  const last = (id: string) =>
    Number(
      id.startsWith("docker:system-prune:") || inventory.get(id)?.actionKind === "simctl-runtime",
    );
  for (const id of [...ids].sort((a, b) => last(a) - last(b))) {
    const entry = inventory.get(id);
    if (!entry) {
      const staleDocker =
        id.startsWith("docker:") && (!native.dockerSuffix || !id.endsWith(native.dockerSuffix));
      const staleFile = /^(subdir:|claude:version:|cache:ccache:)/.test(id);
      failures.push({
        id,
        error: staleDocker
          ? dockerContextChanged
          : staleFile
            ? cacheDirectoryChanged
            : "Unknown, active or protected item. Scan again.",
      });
      continue;
    }
    if (beforeChange) yield* beforeChange;
    const action: Effect.Effect<unknown, HostStorageError> =
      entry.path === null
        ? nativeAction(host, entry)
        : removeFile(host, entry.path, local.revisions.get(entry.path), entry, input.mode, recycle);
    const error = yield* action.pipe(
      Effect.match({ onFailure: (e) => e.message, onSuccess: () => null }),
      Effect.uninterruptible,
    );
    if (error) failures.push({ id, error });
    else deletedIds.push(id);
  }
  return { deletedIds, failed: failures };
});
