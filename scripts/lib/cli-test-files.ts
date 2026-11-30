// @effect-diagnostics nodeBuiltinImport:off - Vite loads this while reading test configs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
// Flags whose value is the next token; that value must not be read as a test file filter.
const VALUE_FLAGS = new Set([
  "-t",
  "--testNamePattern",
  "--project",
  "--reporter",
  "--outputFile",
  "--pool",
  "--shard",
  "--maxWorkers",
  "--testTimeout",
  "--hookTimeout",
  "--bail",
  "--retry",
  "--environment",
  "--dir",
  "--exclude",
  "-c",
  "--config",
  "--mode",
]);
// Flags that take no value. Any other flag may take the next token, so it keeps every project.
const BOOLEAN_FLAGS = new Set([
  "--passWithNoTests",
  "--coverage",
  "--silent",
  "--allowOnly",
  "-u",
  "--update",
]);

/**
 * Repo-relative paths of the test files a `vitest run` command line names, or undefined
 * unless every filter is an existing test file. Configs use it to set up only the
 * projects that own those files; undefined keeps every project.
 */
export function cliTestFiles(argv = process.argv, cwd = process.cwd()) {
  const vitest = argv.findIndex((arg) => /[\\/]vitest(\.mjs)?$/.test(arg));
  if (vitest === -1 || argv[vitest + 1] !== "run") return undefined;
  const files: string[] = [];
  const args = argv.slice(vitest + 2);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--root" || arg === "-r" || arg.startsWith("--root=")) return undefined;
    if (arg.startsWith("-")) {
      if (VALUE_FLAGS.has(arg)) index++;
      else if (!arg.includes("=") && !BOOLEAN_FLAGS.has(arg)) return undefined;
      continue;
    }
    const file = NodePath.resolve(cwd, arg.replace(/:\d+$/, ""));
    if (!TEST_FILE.test(file) || !NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      return undefined;
    }
    files.push(NodePath.relative(REPO_ROOT, file).replaceAll("\\", "/"));
  }
  return files.length > 0 ? files : undefined;
}
