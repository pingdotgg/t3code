import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

const existingTestFiles = Effect.fn("cliTestFiles.existingTestFiles")(function* (
  filter: ReadonlyArray<string>,
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const files: string[] = [];
  for (const arg of filter) {
    const file = path.resolve(cwd, arg.replace(/:\d+$/, ""));
    if (!TEST_FILE.test(file)) return undefined;
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return undefined;
    files.push(path.relative(repoRoot, file).replaceAll("\\", "/"));
  }
  return files;
});

/**
 * Repo-relative paths of the test files a `vitest run` command line names, or undefined
 * unless every filter is an existing test file. Configs use it to set up only the
 * projects that own those files; undefined keeps every project.
 */
export async function cliTestFiles(argv = process.argv, cwd = process.cwd()) {
  const vitest = argv.findIndex((arg) => /[\\/]vitest(\.mjs)?$/.test(arg));
  if (vitest === -1 || argv[vitest + 1] !== "run") return undefined;
  // Loaded only for test runs so dev servers and builds skip them.
  const [{ parseCLI }, NodeServices] = await Promise.all([
    import("vite-plus/test/node"),
    import("@effect/platform-node/NodeServices"),
  ]);
  const { filter, options } = parseCLI(["vitest", ...argv.slice(vitest + 1)]);
  if (options.root !== undefined || filter.length === 0) return undefined;
  return Effect.runPromise(existingTestFiles(filter, cwd).pipe(Effect.provide(NodeServices.layer)));
}
