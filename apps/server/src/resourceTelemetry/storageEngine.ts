// oxlint-disable effecttsgo/node-builtin-import -- Abortable, shell-free child process at the filesystem traversal boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { HostStorageError, type HostStorageProgress } from "@t3tools/contracts/resourceTelemetry";
import { MAC_TCC_USER_RELATIVE_PATHS } from "@t3tools/shared/macFullDiskAccess";
import type { Volume } from "./storageFiles.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const valid = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

interface Identity {
  dev: string;
  ino: string;
}

function matches(id: Identity, live: { dev: bigint; ino: bigint }) {
  return id.dev === String(live.dev) && id.ino === String(live.ino);
}

interface CachedSize {
  directory: Identity;
  mount: Identity;
  bytes: number;
  partial: boolean;
  expires: number;
  scope: string;
}

function below(root: string, path: string) {
  const rel = NodePath.relative(root, path);
  return !!rel && !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep);
}

type Progress = (current: HostStorageProgress) => void;

export function createStorageEngine(
  monitors: string | readonly string[] | undefined,
  dua: string | (() => Promise<string | undefined>) = "dua",
  environment?: NodeJS.ProcessEnv,
) {
  const binaries = typeof monitors === "string" ? [monitors] : (monitors ?? []);
  const unsupported = new Set<string>();
  const noIndex = new Set<string>();
  let resolvedCli: Promise<string | undefined> | undefined;
  const cliEnv =
    environment &&
    Object.fromEntries(Object.entries(environment).filter(([name]) => !/^DUA_/i.test(name)));
  async function monitor(
    args: string[],
    signal: AbortSignal,
    progress?: (entries: number, bytes: number) => void,
  ) {
    const indexed = args[0] === "--disk-list" || args[1] === "--index";
    for (const binary of binaries) {
      signal.throwIfAborted();
      if (unsupported.has(binary) || (indexed && noIndex.has(binary))) continue;
      const child = run(binary, args, { signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      // Older telemetry-only helpers send a hello and wait for commands.
      child.child.stdin?.end();
      if (progress) {
        let pending = "";
        child.child.stderr?.on("data", (chunk: string) => {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop()!.slice(-128);
          for (const line of lines) {
            const match = /^scan (\d+) (\d+)\r?$/.exec(line);
            if (!match || signal.aborted) continue;
            const entries = Number(match[1]);
            const bytes = Number(match[2]);
            if (valid(entries) && valid(bytes)) progress(entries, bytes);
          }
        });
      }
      try {
        const { stdout } = await child;
        const result: unknown = JSON.parse(stdout);
        if (
          typeof result === "object" &&
          result !== null &&
          "type" in result &&
          result.type === "hello"
        ) {
          unsupported.add(binary);
          continue;
        }
        return result;
      } catch (error) {
        signal.throwIfAborted();
        const { code, stderr } = error as NodeJS.ErrnoException & { stderr?: string };
        if (code === "ENOENT" || code === "EACCES" || code === "ENOEXEC") {
          unsupported.add(binary);
          continue;
        }
        if (stderr?.includes("invalid disk usage arguments")) {
          if (args[1] === "--index") {
            // Old helpers may create their private output before parsing new flags.
            await NodeFSP.unlink(args[2]!).catch(() => {});
            noIndex.add(binary);
          }
          continue;
        }
        if (/database or disk is full|no space left on device|disk full/i.test(stderr ?? "")) {
          throw new HostStorageError({ message: "Not enough free space to save the disk index." });
        }
        throw error;
      }
    }
    return undefined;
  }
  const sizes = new Map<string, CachedSize>();
  let generation = 0;

  function invalidate() {
    generation++;
    sizes.clear();
  }
  function forVolume(volume: Volume) {
    const restricted = volume.platform === "darwin" && volume.fullDiskAccess === false;
    const tcc = restricted
      ? ["/Volumes", ...MAC_TCC_USER_RELATIVE_PATHS.map((path) => NodePath.join(volume.home, path))]
      : [];
    const excluded = [...new Set([...volume.mounts, ...volume.privatePaths, ...tcc])].sort();
    const devices = volume.devices ?? [];
    const devicesUnder = (root: string) => devices.filter((item) => below(root, item.path));
    const scope = JSON.stringify([volume.mount, volume.fullDiskAccess, excluded, devices]);
    // Linux mount tables can have thousands of volatile children under /run and /sys.
    // An excluded ancestor already prunes them and they must not invalidate the index.
    function ignoredUnder(root: string) {
      const ignored = new Set<string>();
      for (const path of excluded) {
        if (!below(root, path)) continue;
        let parent = NodePath.dirname(path);
        while (parent !== root && parent !== NodePath.dirname(parent) && !ignored.has(parent))
          parent = NodePath.dirname(parent);
        if (!ignored.has(parent)) ignored.add(path);
      }
      return [...ignored];
    }
    function get(path: string, directory: NodeFS.BigIntStats, mount: NodeFS.BigIntStats) {
      const item = sizes.get(path);
      if (
        !item ||
        item.scope !== scope ||
        item.expires <= performance.now() ||
        !matches(item.directory, directory) ||
        !matches(item.mount, mount)
      )
        return;
      sizes.delete(path);
      sizes.set(path, item);
      return item;
    }
    async function scan(
      root: string,
      signal: AbortSignal,
      listing: boolean,
      index?: string,
      progress?: Progress,
    ) {
      if (!binaries.length || (restricted && root === "/Volumes")) return;
      const version = generation;
      const mountInfo =
        root === volume.mount ? null : await NodeFSP.lstat(volume.mount, { bigint: true });
      const ignored = ignoredUnder(root);
      const result = (await monitor(
        [
          "--disk-usage",
          ...(index ? ["--index", index, "--cache-depth", "0"] : []),
          "--root",
          root,
          "--stay-on-filesystem",
          "--apparent-size",
          "--max-entries",
          listing ? "4096" : "0",
          ...devicesUnder(root).flatMap(({ dev }) => ["--include-device", dev]),
          ...ignored.flatMap((path) => ["--ignore", path]),
        ],
        signal,
        progress && ((entries, bytes) => progress({ mount: volume.mount, entries, bytes })),
      )) as
        | undefined
        | {
            engine: string;
            totalBytes: number;
            partial: boolean;
            entries: { path: string; bytes: number; directory: boolean }[];
            rootMeta: Identity;
            dirSizes: Record<string, Identity & { bytes: number }>;
          };
      if (result === undefined) return;
      if (
        result.engine !== "dua-core" ||
        !valid(result.totalBytes) ||
        typeof result.partial !== "boolean" ||
        !Array.isArray(result.entries) ||
        !result.rootMeta ||
        !result.dirSizes
      )
        throw new Error("Invalid disk scan report");
      const partial = result.partial || tcc.some((path) => below(root, path));
      if (generation === version && !signal.aborted && result.rootMeta) {
        const mount = mountInfo
          ? { dev: String(mountInfo.dev), ino: String(mountInfo.ino) }
          : result.rootMeta;
        const expires = performance.now() + 60_000;
        for (const [path, directory] of Object.entries(result.dirSizes)) {
          const { bytes } = directory;
          if (!valid(bytes) || !below(root, path)) continue;
          sizes.delete(path);
          sizes.set(path, { scope, bytes, expires, partial, directory, mount });
          if (sizes.size > 8000) sizes.delete(sizes.keys().next().value!);
        }
      }
      return {
        bytes: result.totalBytes,
        partial,
        entries: new Map(
          result.entries.filter((item) => valid(item.bytes)).map((item) => [item.path, item]),
        ),
      };
    }
    async function aggregate(root: string, signal: AbortSignal) {
      // dua canonicalizes its ignore list. Never let that probe a TCC location.
      if (restricted || devicesUnder(root).length) return;
      const executable =
        typeof dua === "string" ? dua : await (resolvedCli ??= dua().catch(() => undefined));
      if (!executable) return;
      signal.throwIfAborted();
      const ignored = ignoredUnder(root);
      const ambiguous = (path: string) => /[\r\n]/.test(path) || path.trim() !== path;
      if (ambiguous(root)) return null;
      const output = await run(
        executable,
        [
          "aggregate",
          "--format",
          "bytes",
          "--no-total",
          "--stay-on-filesystem",
          "--apparent-size",
          ...ignored.flatMap((path) => ["--ignore-dirs", path]),
          "--",
          root,
        ],
        { signal, windowsHide: true, env: cliEnv, maxBuffer: 4 * 1024 * 1024 },
      ).catch(() => {
        signal.throwIfAborted();
        return null;
      });
      if (!output) return;
      // The CLI prints unescaped paths. Require a bijection with actual children
      // before accepting any line, including lines that look like extra totals.
      const lines = output.stdout === "" ? [] : output.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
      const key = (path: string) => (volume.platform === "linux" ? path : path.toLowerCase());
      const skipped = new Set(ignored.map(key));
      const expected = new Set<string>();
      for await (const entry of await NodeFSP.opendir(root)) {
        signal.throwIfAborted();
        const file = NodePath.join(root, entry.name);
        if (entry.isSymbolicLink() || skipped.has(key(file))) continue;
        if (ambiguous(entry.name) || expected.size >= lines.length) return null;
        expected.add(file);
      }
      let bytes = 0;
      const entries = new Map<string, number>();
      for (const line of lines) {
        const match = /^\s*(\d+)\s+(?:b\s+)?(.+)$/i.exec(line);
        if (!match) return null;
        const name = match[2]!;
        const path = NodePath.isAbsolute(name) ? name : NodePath.join(root, name);
        if ((name !== path && name !== NodePath.basename(path)) || !expected.delete(path))
          return null;
        const value = Number(match[1]);
        bytes += value;
        if (!valid(bytes)) return null;
        entries.set(path, value);
      }
      if (expected.size) return null;
      return { bytes, partial: false, entries };
    }
    async function fingerprint() {
      const info = await NodeFSP.lstat(volume.mount, { bigint: true });
      return NodeCrypto.createHash("sha256")
        .update(
          JSON.stringify([
            volume.mount,
            String(info.dev),
            String(info.ino),
            volume.fullDiskAccess,
            ignoredUnder(volume.mount),
            ...devices,
          ]),
        )
        .digest("hex")
        .slice(0, 32);
    }
    async function buildIndex(dir: string, signal: AbortSignal, progress?: Progress) {
      if (binaries.every((path) => unsupported.has(path) || noIndex.has(path))) return;
      const id = (await fingerprint()) + NodeCrypto.randomBytes(16).toString("hex");
      await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
      const file = NodePath.join(dir, id + ".sqlite");
      let complete = false;
      try {
        const result = await scan(volume.mount, signal, false, file, progress);
        signal.throwIfAborted();
        if (!result) return;
        if (!(await NodeFSP.stat(file)).size) throw new Error("Empty disk index");
        complete = true;
        return id;
      } finally {
        if (!complete) await NodeFSP.unlink(file).catch(() => {});
      }
    }
    async function readIndex(
      dir: string,
      id: string,
      path: string,
      offset: number,
      search: string | undefined,
      signal: AbortSignal,
    ) {
      if (!binaries.length || !/^[a-f0-9]{64}$/.test(id) || !id.startsWith(await fingerprint())) {
        throw new Error("Storage index no longer matches this disk");
      }
      const page = (await monitor(
        [
          "--disk-list",
          NodePath.join(dir, id + ".sqlite"),
          path,
          String(offset),
          ...(search === undefined ? [] : [search]),
        ],
        signal,
      )) as
        | undefined
        | {
            entries: { path: string; directory: boolean; ino: string; bytes: number }[];
            totalBytes: number;
            partial: boolean;
            more: boolean;
          };
      if (
        !page ||
        !valid(page.totalBytes) ||
        !Array.isArray(page.entries) ||
        typeof page.partial !== "boolean" ||
        typeof page.more !== "boolean" ||
        page.entries.length > 100 ||
        page.entries.some((entry) => !valid(entry.bytes))
      ) {
        throw new Error("Invalid disk index page");
      }
      return { ...page, partial: page.partial || tcc.some((p) => below(volume.mount, p)) };
    }
    return { scan, get, aggregate, buildIndex, readIndex };
  }
  return { invalidate, forVolume, version: () => generation };
}
export type StorageEngine = ReturnType<typeof createStorageEngine>;
