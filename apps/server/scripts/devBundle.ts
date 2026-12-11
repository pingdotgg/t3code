// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone Node dev bundler outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { isExternalCliDependency } from "../../../scripts/lib/cli-external-packages.ts";

const DEV_BUNDLE_DIR_NAME = ".dev-bundle";
export const DEV_BUNDLE_ENTRY = `${DEV_BUNDLE_DIR_NAME}/bin.mjs`;
const STAMP_FILE_NAME = "stamp.json";
const STAMP_VERSION = 1;

const BUILTIN_MODULES = new Set(NodeModule.builtinModules);

const FRESHNESS_PATHSPECS = [
  "apps/server/src",
  "apps/server/package.json",
  "apps/server/scripts/dev.ts",
  "apps/server/scripts/devBundle.ts",
  "scripts/lib/cli-external-packages.ts",
  "packages",
  "pnpm-lock.yaml",
] as const;

interface DevBundleStamp {
  readonly version: number;
  readonly head: string;
  readonly dirtyHash: string;
}

function nthFieldTail(line: string, fieldIndex: number): string {
  let pos = 0;
  for (let i = 0; i < fieldIndex; i += 1) {
    const next = line.indexOf(" ", pos);
    if (next === -1) return "";
    pos = next + 1;
  }
  return line.slice(pos);
}

/**
 * Computes a fast git-based freshness stamp using HEAD + mtime/size of dirty
 * files only (never inode/ctime, which container snapshots rewrite).
 */
function computeDevBundleStamp(repoRoot: string): DevBundleStamp | null {
  let raw: string;
  try {
    raw = NodeChildProcess.execFileSync(
      "git",
      ["status", "--porcelain=v2", "--branch", "-z", "--", ...FRESHNESS_PATHSPECS],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return null;
  }

  let head = "";
  const dirtyPaths: Array<string> = [];
  const entries = raw.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.length === 0) continue;
    if (entry.startsWith("# branch.oid ")) {
      head = entry.slice("# branch.oid ".length);
      continue;
    }
    if (entry.startsWith("# ")) continue;
    if (entry.startsWith("? ") || entry.startsWith("! ")) {
      dirtyPaths.push(entry.slice(2));
    } else if (entry.startsWith("1 ")) {
      dirtyPaths.push(nthFieldTail(entry, 8));
    } else if (entry.startsWith("2 ")) {
      dirtyPaths.push(nthFieldTail(entry, 9));
      // Porcelain v2 `-z` emits the original path as the following NUL entry.
      i += 1;
    } else if (entry.startsWith("u ")) {
      dirtyPaths.push(nthFieldTail(entry, 10));
    }
  }

  if (head.length === 0 || head === "(initial)") return null;
  if (dirtyPaths.length === 0) {
    return { version: STAMP_VERSION, head, dirtyHash: "" };
  }

  const hash = NodeCrypto.createHash("sha256");
  for (const relPath of dirtyPaths.toSorted()) {
    const absPath = NodePath.join(repoRoot, relPath);
    const stat = NodeFS.statSync(absPath, { throwIfNoEntry: false });
    hash.update(
      stat ? `${relPath}\0${String(stat.mtimeMs)}\0${String(stat.size)}\n` : `${relPath}\0gone\n`,
    );
  }
  return { version: STAMP_VERSION, head, dirtyHash: hash.digest("hex") };
}

export function isDevBundleFresh(serverDir: string, repoRoot: string): boolean {
  const bundleDir = NodePath.join(serverDir, DEV_BUNDLE_DIR_NAME);
  if (
    !NodeFS.existsSync(NodePath.join(bundleDir, "bin.mjs")) ||
    !NodeFS.existsSync(NodePath.join(bundleDir, "claude-history-worker.mjs"))
  ) {
    return false;
  }
  const stampPath = NodePath.join(bundleDir, STAMP_FILE_NAME);
  let saved: unknown;
  try {
    saved = JSON.parse(NodeFS.readFileSync(stampPath, "utf8"));
  } catch {
    return false;
  }
  if (typeof saved !== "object" || saved === null) return false;
  const current = computeDevBundleStamp(repoRoot);
  if (!current) return false;
  const record = saved as Partial<DevBundleStamp>;
  return (
    record.version === current.version &&
    record.head === current.head &&
    record.dirtyHash === current.dirtyHash
  );
}

function writeDevBundleStamp(serverDir: string, repoRoot: string): void {
  const stamp = computeDevBundleStamp(repoRoot);
  if (!stamp) return;
  const stampPath = NodePath.join(serverDir, DEV_BUNDLE_DIR_NAME, STAMP_FILE_NAME);
  NodeFS.writeFileSync(stampPath, `${JSON.stringify(stamp)}\n`, "utf8");
}

function createRolldownOptions(serverDir: string) {
  const bundleDir = NodePath.join(serverDir, DEV_BUNDLE_DIR_NAME);
  return {
    cwd: serverDir,
    input: {
      bin: NodePath.join(serverDir, "src/bin.ts"),
      "claude-history-worker": NodePath.join(serverDir, "src/claude-history-worker.ts"),
    },
    platform: "node" as const,
    // jsonc-parser's UMD main requires its own files at runtime, which the bundle cannot follow.
    resolve: { alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" } },
    external: (id: string) =>
      id.startsWith("node:") || BUILTIN_MODULES.has(id) || isExternalCliDependency(id),
    output: {
      dir: bundleDir,
      format: "esm" as const,
      entryFileNames: "[name].mjs",
      // Keep chunks flat beside bin.mjs so import.meta.dirname / ./bin.mjs depth matches src/ and dist/.
      chunkFileNames: "chunk-[name].mjs",
      sourcemap: false,
      minify: false,
    },
  };
}

export async function buildDevBundle(serverDir: string, repoRoot: string): Promise<number> {
  const startedAt = performance.now();
  const { Rolldown } = await import("vite-plus/pack");
  const bundleDir = NodePath.join(serverDir, DEV_BUNDLE_DIR_NAME);
  NodeFS.mkdirSync(bundleDir, { recursive: true });
  await Rolldown.build(createRolldownOptions(serverDir));
  writeDevBundleStamp(serverDir, repoRoot);
  return Math.round(performance.now() - startedAt);
}

export async function startDevBundleWatcher(
  serverDir: string,
  repoRoot: string,
  callbacks: {
    readonly onBuildStart: () => void;
    readonly onBundleReady: (durationMs: number) => void;
    readonly onBuildError: (error: unknown) => void;
  },
): Promise<{ close(): Promise<void> }> {
  const { Rolldown } = await import("vite-plus/pack");
  const bundleDir = NodePath.join(serverDir, DEV_BUNDLE_DIR_NAME);
  NodeFS.mkdirSync(bundleDir, { recursive: true });
  const watcher = Rolldown.watch({
    ...createRolldownOptions(serverDir),
    watch: {
      exclude: [/[\\/]node_modules[\\/]/, /[\\/]\.dev-bundle[\\/]/],
    },
  });
  watcher.on("event", (event) => {
    if (event.code === "BUNDLE_START") {
      callbacks.onBuildStart();
    } else if (event.code === "BUNDLE_END") {
      const durationMs = Math.round(event.duration);
      void event.result.close().finally(() => {
        writeDevBundleStamp(serverDir, repoRoot);
        callbacks.onBundleReady(durationMs);
      });
    } else if (event.code === "ERROR") {
      callbacks.onBuildError(event.error);
    }
  });
  return watcher;
}
