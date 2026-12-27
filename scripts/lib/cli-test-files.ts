// oxlint-disable effecttsgo/node-builtin-import -- Vite bundles this config helper before workspace dependencies can resolve.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const TEST_FILE = /\.(test|spec|story)\.[cm]?[jt]sx?$/;

/**
 * Repo-relative paths of the test files a `vitest run` command line names, or undefined
 * unless every filter is an existing test file. Configs use it to set up only the
 * projects that own those files; undefined keeps every project.
 */
export async function cliTestFiles(argv = process.argv, cwd = process.cwd()) {
  const vitest = argv.findIndex((arg) => /[\\/]vitest(\.mjs)?$/.test(arg));
  if (vitest === -1 || argv[vitest + 1] !== "run") return undefined;
  // Loaded only for test runs so dev servers and builds skip it.
  const { parseCLI } = await import("vite-plus/test/node");
  const { filter, options } = parseCLI(["vitest", ...argv.slice(vitest + 1)]);
  if (options.root !== undefined || filter.length === 0) return undefined;
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const files: string[] = [];
  for (const arg of filter) {
    const file = NodePath.resolve(cwd, arg.replace(/:\d+$/, ""));
    if (!TEST_FILE.test(file)) return undefined;
    files.push(file);
  }
  // Bound outstanding filesystem requests even when the entire suite is passed by name.
  for (let index = 0; index < files.length; index += 16) {
    const batch = files.slice(index, index + 16);
    const stats = await Promise.all(batch.map((file) => NodeFSP.stat(file).catch(() => undefined)));
    if (stats.some((info) => !info?.isFile())) return undefined;
  }
  return files.map((file) => NodePath.relative(repoRoot, file).replaceAll("\\", "/"));
}
