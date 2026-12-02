#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone CLI runner for TLA+ specs under specs/tla/.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const DEFAULT_LOCAL_EVERYSTATE =
  "/Volumes/MARCUS_S7/CACHE/npm/_npx/b912da394b45f857/node_modules/everystate/native/darwin-arm64/everystate";

interface EverystateJsonResult {
  readonly status?: string;
  readonly generated?: number;
  readonly distinct?: number;
  readonly depth?: number;
}

export function resolveEverystateBinary(repoRoot: string): string | null {
  const fromEnv = process.env.EVERYSTATE_BIN?.trim();
  if (fromEnv && NodeFS.existsSync(fromEnv)) {
    return fromEnv;
  }

  const localBin = NodePath.join(repoRoot, "node_modules/.bin/everystate");
  if (NodeFS.existsSync(localBin)) {
    return localBin;
  }

  const which = NodeChildProcess.spawnSync("which", ["everystate"], { encoding: "utf8" });
  if (which.status === 0) {
    const resolved = which.stdout.trim();
    if (resolved && NodeFS.existsSync(resolved)) {
      return resolved;
    }
  }

  if (NodeFS.existsSync(DEFAULT_LOCAL_EVERYSTATE)) {
    return DEFAULT_LOCAL_EVERYSTATE;
  }

  return null;
}

function resolveEmbeddedConfig(
  tlaPath: string,
  base: string,
): {
  readonly cfgPath: string;
  readonly cleanup: () => void;
} | null {
  const source = NodeFS.readFileSync(tlaPath, "utf8");
  const match = /\(\*\s*TLC_CFG\r?\n([\s\S]*?)\r?\n\*\)/.exec(source);
  if (!match?.[1]) {
    return null;
  }
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `verify-tla-${base}-`));
  const cfgPath = NodePath.join(tmpDir, `${base}.cfg`);
  NodeFS.writeFileSync(cfgPath, `${match[1].trim()}\n`, "utf8");
  return {
    cfgPath,
    cleanup: () => {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const requireBinary = args.has("--require-everystate");
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const tlaDir = NodePath.join(repoRoot, "specs", "tla");

  if (!NodeFS.existsSync(tlaDir)) {
    console.error(`Missing specs directory: ${tlaDir}`);
    process.exit(1);
  }

  const binary = resolveEverystateBinary(repoRoot);
  if (binary === null) {
    const message = "everystate binary not found (set EVERYSTATE_BIN or install everystate).";
    if (requireBinary) {
      console.error(message);
      process.exit(1);
    }
    console.log(`Skipping TLA+ model check: ${message}`);
    process.exit(0);
  }

  const specs = NodeFS.readdirSync(tlaDir)
    .filter((entry) => entry.endsWith(".tla"))
    .toSorted();

  let failures = 0;
  for (const file of specs) {
    const base = file.slice(0, -".tla".length);
    const tlaPath = NodePath.join(tlaDir, file);
    const explicitCfgPath = NodePath.join(tlaDir, `${base}.cfg`);
    const embedded = NodeFS.existsSync(explicitCfgPath)
      ? null
      : resolveEmbeddedConfig(tlaPath, base);
    const cfgPath = embedded ? embedded.cfgPath : explicitCfgPath;
    if (!NodeFS.existsSync(cfgPath)) {
      console.error(`FAIL ${base}: missing config ${explicitCfgPath}`);
      failures += 1;
      continue;
    }

    try {
      const startedAt = performance.now();
      const run = NodeChildProcess.spawnSync(
        binary,
        ["-workers", "auto", "-json", "-config", cfgPath, tlaPath],
        { encoding: "utf8", cwd: repoRoot },
      );
      const elapsedMs = Math.round(performance.now() - startedAt);

      let parsed: EverystateJsonResult = {};
      try {
        parsed = JSON.parse(run.stdout.trim()) as EverystateJsonResult;
      } catch {
        // Fallback when non-JSON error output is emitted.
      }

      if (run.status !== 0) {
        failures += 1;
        console.error(
          `FAIL ${base} (exit ${run.status ?? "null"}, ${elapsedMs}ms): ${parsed.status ?? "error"}`,
        );
        if (run.stdout.trim()) console.error(run.stdout.trim());
        if (run.stderr.trim()) console.error(run.stderr.trim());
      } else {
        console.log(
          `PASS ${base}: distinct=${parsed.distinct ?? "?"} generated=${parsed.generated ?? "?"} depth=${parsed.depth ?? "?"} (${elapsedMs}ms)`,
        );
      }
    } finally {
      embedded?.cleanup();
    }
  }

  if (failures > 0) {
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
