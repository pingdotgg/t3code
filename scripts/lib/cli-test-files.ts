const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

const loadEffect = () =>
  Promise.all([
    import("effect/Effect"),
    import("effect/FileSystem"),
    import("effect/Option"),
    import("effect/Path"),
  ]);

const existingTestFiles = (
  [Effect, FileSystem, Option, Path]: Awaited<ReturnType<typeof loadEffect>>,
  filter: ReadonlyArray<string>,
  cwd: string,
) =>
  Effect.gen(function* () {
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
  }).pipe(Effect.withSpan("cliTestFiles.existingTestFiles"));

/**
 * Repo-relative paths of the test files a `vitest run` command line names, or undefined
 * unless every filter is an existing test file. Configs use it to set up only the
 * projects that own those files; undefined keeps every project.
 */
export async function cliTestFiles(argv = process.argv, cwd = process.cwd()) {
  const vitest = argv.findIndex((arg) => /[\\/]vitest(\.mjs)?$/.test(arg));
  if (vitest === -1 || argv[vitest + 1] !== "run") return undefined;
  // Loaded only for test runs: filtered installs (the relay deploy) load this config without effect.
  const [{ parseCLI }, NodeServices, effect] = await Promise.all([
    import("vite-plus/test/node"),
    import("@effect/platform-node/NodeServices"),
    loadEffect(),
  ]);
  const { filter, options } = parseCLI(["vitest", ...argv.slice(vitest + 1)]);
  if (options.root !== undefined || filter.length === 0) return undefined;
  const [Effect] = effect;
  return Effect.runPromise(
    existingTestFiles(effect, filter, cwd).pipe(Effect.provide(NodeServices.layer)),
  );
}
