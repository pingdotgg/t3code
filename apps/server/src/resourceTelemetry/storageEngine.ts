// oxlint-disable effecttsgo/node-builtin-import -- Abortable, shell-free child process at the filesystem traversal boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { MAC_TCC_USER_RELATIVE_PATHS } from "@t3tools/shared/macFullDiskAccess";
import type { Volume } from "./storageFiles.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const valid = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

interface CachedSize {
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
    function get(path: string) {
      const item = sizes.get(path);
      if (!item || item.scope !== scope || item.expires <= performance.now()) return;
      sizes.delete(path);
      sizes.set(path, item);
      return item;
    }
    async function scan(root: string, signal: AbortSignal, listing: boolean) {
      if (!binary || (restricted && root === "/Volumes")) return;
      const version = generation;
      const ignored = excluded.filter((path) => below(root, path));
      const process = run(
        binary,
        [
          "--disk-usage",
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
        dirSizes: Record<string, number>;
      };
      if (
        result.engine !== "dua-core" ||
        !valid(result.totalBytes) ||
        !Array.isArray(result.entries)
      )
        return;
      const partial = result.partial || tcc.some((path) => below(root, path));
      if (generation === version && !signal.aborted) {
        const expires = performance.now() + 60_000;
        for (const [path, bytes] of Object.entries(result.dirSizes)) {
          if (!valid(bytes) || !below(root, path)) continue;
          sizes.delete(path);
          sizes.set(path, { scope, bytes, expires, partial });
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
      let bytes = 0;
      const entries = new Map<string, number>();
      for (const line of output.stdout.split(/\r?\n/)) {
        if (!line) continue;
        const match = /^\s*(\d+)\s+(?:b\s+)?(.+)$/i.exec(line);
        if (!match) return;
        const value = Number(match[1]);
        bytes += value;
        if (!valid(bytes)) return;
        entries.set(NodePath.resolve(root, match[2]!), value);
      }
      return { bytes, partial: false, entries };
    }
    return { scan, get, aggregate };
  }
  return { invalidate, forVolume };
}
export type StorageEngine = ReturnType<typeof createStorageEngine>;
