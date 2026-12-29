// oxlint-disable effecttsgo/node-builtin-import -- Abortable, shell-free child process at the filesystem traversal boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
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

export function createStorageEngine(binary: string | undefined, dua = "dua") {
  const sizes = new Map<string, CachedSize>();
  let generation = 0;
  let missingCli = false;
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
    const scope = JSON.stringify([volume.mount, volume.fullDiskAccess, excluded]);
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
    async function scan(root: string, signal: AbortSignal, listing: boolean, index?: string) {
      if (!binary || (restricted && root === "/Volumes")) return;
      const version = generation;
      const mountInfo =
        root === volume.mount ? null : await NodeFSP.lstat(volume.mount, { bigint: true });
      const ignored = excluded.filter((path) => below(root, path));
      const process = run(
        binary,
        [
          "--disk-usage",
          ...(index ? ["--index", index, "--cache-depth", "0"] : []),
          "--root",
          root,
          "--stay-on-filesystem",
          "--apparent-size",
          "--max-entries",
          listing ? "4096" : "0",
          ...ignored.flatMap((path) => ["--ignore", path]),
        ],
        { signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      );
      // A pre-upgrade monitor speaks the streaming protocol and waits for stdin.
      process.child.stdin?.end();
      const { stdout } = await process;
      const result = JSON.parse(stdout) as {
        engine: string;
        totalBytes: number;
        partial: boolean;
        entries: { path: string; bytes: number; directory: boolean }[];
        rootMeta: Identity;
        dirSizes: Record<string, Identity & { bytes: number }>;
      };
      if (
        result.engine !== "dua-core" ||
        !valid(result.totalBytes) ||
        !Array.isArray(result.entries)
      )
        return;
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
      if (restricted || missingCli) return;
      const ambiguous = (path: string) => /[\r\n]/.test(path) || path.trim() !== path;
      if (ambiguous(root)) return null;
      const output = await run(
        dua,
        [
          "aggregate",
          "--format",
          "bytes",
          "--no-total",
          "--stay-on-filesystem",
          "--apparent-size",
          ...excluded.flatMap((path) => (below(root, path) ? ["--ignore-dirs", path] : [])),
          "--",
          root,
        ],
        { signal, windowsHide: true },
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") missingCli = true;
        return null;
      });
      if (!output) return;
      // The CLI prints unescaped paths. Require a bijection with actual children
      // before accepting any line, including lines that look like extra totals.
      const lines = output.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
      const expected = new Set<string>();
      for await (const entry of await NodeFSP.opendir(root)) {
        signal.throwIfAborted();
        if (ambiguous(entry.name) || expected.size >= lines.length) return null;
        expected.add(NodePath.join(root, entry.name));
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
            excluded.filter((path) => below(volume.mount, path)),
          ]),
        )
        .digest("hex")
        .slice(0, 32);
    }
    async function buildIndex(dir: string, signal: AbortSignal) {
      const id = (await fingerprint()) + NodeCrypto.randomBytes(16).toString("hex");
      await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
      const result = await scan(volume.mount, signal, false, NodePath.join(dir, id + ".sqlite"));
      if (!result) throw new Error("Storage index unavailable");
      return id;
    }
    async function readIndex(
      dir: string,
      id: string,
      path: string,
      offset: number,
      search: string | undefined,
      signal: AbortSignal,
    ) {
      if (!binary || !/^[a-f0-9]{64}$/.test(id) || !id.startsWith(await fingerprint())) {
        throw new Error("Storage index no longer matches this disk");
      }
      const child = run(
        binary,
        [
          "--disk-list",
          NodePath.join(dir, id + ".sqlite"),
          path,
          String(offset),
          ...(search === undefined ? [] : [search]),
        ],
        { signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      );
      child.child.stdin?.end();
      const { stdout } = await child;
      const page = JSON.parse(stdout) as {
        entries: { path: string; directory: boolean; ino: string; bytes: number }[];
        totalBytes: number;
        partial: boolean;
        more: boolean;
      };
      if (
        !valid(page.totalBytes) ||
        page.entries.length > 100 ||
        page.entries.some((entry) => !valid(entry.bytes))
      ) {
        throw new Error("Invalid disk index page");
      }
      return { ...page, partial: page.partial || tcc.some((p) => below(volume.mount, p)) };
    }
    return { scan, get, aggregate, buildIndex, readIndex };
  }
  return { invalidate, forVolume, available: !!binary, version: () => generation };
}
export type StorageEngine = ReturnType<typeof createStorageEngine>;
