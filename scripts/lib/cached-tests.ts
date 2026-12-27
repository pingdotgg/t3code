// oxlint-disable effecttsgo/node-builtin-import -- Vite loads this before dependency installation and service initialization.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CachedTestTask {
  command: string;
  cwd?: string;
  dependsOn?: Array<string>;
  cache:
    | false
    | {
        input: Array<string | { auto: true }>;
        output: Array<string>;
        untrackedEnv: Array<string>;
      };
}

interface TaskRunSummary {
  tasks: Array<{
    task_name: string;
    command: string;
    result: { CacheHit?: { source: string; saved_duration_ms: number } };
  }>;
}

// Vite Task records every directory Vitest's `include` globs list as an input, so a new file anywhere
// would miss every cached task; generated commands set this marker to include only the named files.
// Inspect with `vp run -vv` (each cached run's inputs) or `vp run --dry-run --json` (would it hit).
const includeMarker = "T3_CACHED_TEST_INCLUDE";

/** The literal `test.include` for a generated cached test command, or undefined for any other run. */
export async function cachedTestInclude(
  env = process.env,
  argv = process.argv,
  cwd = process.cwd(),
) {
  if (env[includeMarker] !== "1") return undefined;
  const { cliTestFiles } = await import("./cli-test-files.ts");
  const files = await cliTestFiles(argv, cwd);
  const root = NodePath.resolve(import.meta.dirname, "../..");
  return files?.map((file) =>
    NodePath.relative(cwd, NodePath.join(root, file))
      .replaceAll("\\", "/")
      .replace(/[\\*?[\]{}()!+@|]/g, "\\$&"),
  );
}

// vp keeps one last-summary.json per cache, rewritten by every `vp run`, so a run is
// recognized by an uncached task that every test depends on and that carries its id.
const runTask = "test-cache:run";
const runCommand = (run: string) => `node -e "" ${run}`;

export function readRunSummary(cacheRoot: string, run: string): TaskRunSummary | undefined {
  try {
    for (const entry of NodeFS.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      try {
        const summary: TaskRunSummary = JSON.parse(
          NodeFS.readFileSync(NodePath.join(cacheRoot, entry.name, "last-summary.json"), "utf8"),
        );
        if (summary.tasks.some((task) => task.command === runCommand(run))) return summary;
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
}

export function matchesTestPath(file: string, filters: Array<string>) {
  return (
    filters.length === 0 ||
    filters.some((filter) => filter === "" || file === filter || file.startsWith(`${filter}/`))
  );
}

// Their `test` task is in their vite.config.ts, not package.json, and runs with the root config.
const rootConfigTestPackages = new Set([
  "evals",
  "infra/relay",
  "infra/task-cache",
  "oxlint-plugin-t3code",
  "packages/contracts",
  "packages/effect-acp",
  "packages/effect-codex-app-server",
  "packages/issue-tracker-jira",
  "packages/issue-tracker-linear",
  "packages/provider-acp",
  "packages/provider-acp-registry",
  "packages/provider-core",
  "packages/provider-cursor",
  "packages/provider-fx",
  "packages/provider-kiro",
  "packages/provider-muse",
  "packages/provider-opencode",
  "packages/provider-pi",
  "packages/provider-testing",
  "packages/secret-provider-core",
  "packages/secret-provider-onepassword",
  "packages/shared",
  "packages/source-control-azure-devops",
  "packages/source-control-bitbucket",
  "packages/source-control-bitbucket-data-center",
  "packages/source-control-core",
  "packages/source-control-cursor-origin",
  "packages/source-control-forgejo",
  "packages/source-control-gitcafe",
  "packages/source-control-github",
  "packages/source-control-gitlab",
  "packages/source-control-tanstack-source",
  "packages/ssh",
  "packages/tailscale",
]);

// The request arrives as a file because Linux caps one environment string at 128 KiB, which the
// checkout's full test list nearly fills.
export function cachedTestTasks(
  requestFile: string | undefined,
  root = NodePath.resolve(import.meta.dirname, "../.."),
): Record<string, CachedTestTask> {
  if (!requestFile) return {};
  const request: unknown = JSON.parse(NodeFS.readFileSync(requestFile, "utf8"));
  if (
    typeof request !== "object" ||
    request === null ||
    !("files" in request) ||
    !Array.isArray(request.files) ||
    !("groupSize" in request) ||
    typeof request.groupSize !== "number" ||
    !Number.isSafeInteger(request.groupSize) ||
    request.groupSize < 1 ||
    !("run" in request) ||
    typeof request.run !== "string" ||
    !/^[\w-]+$/.test(request.run)
  ) {
    throw new Error("Invalid cached test request");
  }
  const uncached = "uncached" in request ? request.uncached : [];
  if (!Array.isArray(uncached) || !uncached.every((file) => typeof file === "string")) {
    throw new Error("Invalid uncached test files");
  }
  const files: Array<string> = [];
  for (const file of request.files) {
    if (
      typeof file !== "string" ||
      NodePath.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..") ||
      !/\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file)
    ) {
      throw new Error("Cached tests must be test files inside the checkout");
    }
    files.push(file);
  }
  const tasks: Record<string, CachedTestTask> = {};
  // The server sequencer returns its longest tests first. Vite+ currently starts
  // ready siblings in descending task-name order. Keep this a scheduling hint:
  // no extra dependencies, and the command and cache inputs stay the same.
  const priority =
    "preserveFileOrder" in request && request.preserveFileOrder === true
      ? new Map(files.map((file, index) => [file, files.length - index]))
      : undefined;
  const sorted = [...new Set(files)].sort();
  const packages = new Map<string, Array<string>>();
  const owners = new Map<string, string>();
  for (const file of sorted) {
    const folder = NodePath.dirname(NodePath.join(root, file));
    let directory = owners.get(folder);
    if (directory === undefined) {
      directory = folder;
      while (directory !== root && !NodeFS.existsSync(NodePath.join(directory, "package.json"))) {
        directory = NodePath.dirname(directory);
      }
      owners.set(folder, directory);
    }
    const entries = packages.get(directory) ?? [];
    entries.push(file);
    packages.set(directory, entries);
  }
  for (const [directory, entries] of packages) {
    const name = NodePath.relative(root, directory).replaceAll("\\", "/");
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "package.json"), "utf8"),
    );
    const command =
      directory !== root &&
      typeof manifest === "object" &&
      manifest !== null &&
      "scripts" in manifest &&
      typeof manifest.scripts === "object" &&
      manifest.scripts !== null &&
      "test" in manifest.scripts &&
      typeof manifest.scripts.test === "string"
        ? manifest.scripts.test
        : rootConfigTestPackages.has(name)
          ? `vp test run --config ${NodePath.posix.relative(name, "vite.config.ts")} --dir .`
          : "vp test run";
    if (!command.startsWith("vp test run")) {
      throw new Error(`Unsupported test command in ${directory}`);
    }
    const cacheable = entries.filter((file) => !uncached.includes(file));
    const groups: Array<Array<string>> = [];
    for (let index = 0; index < cacheable.length; index += request.groupSize) {
      groups.push(cacheable.slice(index, index + request.groupSize));
    }
    groups.push(...entries.filter((file) => uncached.includes(file)).map((file) => [file]));
    for (const group of groups) {
      const key = NodeCrypto.createHash("sha256").update(group.join("\0")).digest("hex");
      const cached = !uncached.includes(group[0]!);
      const rank = priority?.get(group[0]!);
      const prefix =
        rank === undefined ? "" : `${String(rank).padStart(String(files.length).length, "0")}-`;
      tasks[`test-cache:${prefix}${key}`] = {
        dependsOn: [runTask],
        command: `${cached ? `${includeMarker}=1 ` : ""}${command} ${group.map((file) => `'${NodePath.relative(directory, NodePath.join(root, file)).replaceAll("'", "'\"'\"'")}'`).join(" ")}`,
        ...(directory === root ? {} : { cwd: NodePath.relative(root, directory) }),
        cache: cached
          ? {
              // Vitest reads and rewrites these caches while running otherwise unchanged tests.
              input: [
                { auto: true },
                "!**/node_modules/.vite/**",
                "!**/node_modules/.vitest-cache/**",
              ],
              output: [],
              // Vite+ withholds GITHUB_* from cached tasks; Vitest needs these for CI annotations
              // and the job summary.
              untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
            }
          : false,
      };
    }
  }
  return {
    ...tasks,
    [runTask]: { command: runCommand(request.run), cache: false },
    "test-cache": { command: 'node -e ""', dependsOn: Object.keys(tasks), cache: false },
  };
}
