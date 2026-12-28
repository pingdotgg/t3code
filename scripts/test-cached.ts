// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone script with no Effect runtime: shells out to the test runner and prints its results
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { matchesTestPath, readRunSummary } from "./lib/cached-tests.ts";
import { shardedTestFiles } from "./lib/sharded-tests.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const { values, positionals } = NodeUtil.parseArgs({
  args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
  allowPositionals: true,
  options: {
    "group-size": { type: "string", default: "1" },
    concurrency: { type: "string", default: "1" },
    shard: { type: "string" },
    "verify-hits": { type: "string", default: "0" },
    uncached: { type: "string", multiple: true, default: [] },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(
    "vp run test:cached [--group-size 1] [--concurrency 1] [--shard index/count] [--uncached file] [test files or directories]",
  );
  process.exit(0);
}
const groupSize = Number(values["group-size"]);
const concurrency = Number(values.concurrency);
const verifyHits = Number(values["verify-hits"]);
if (!Number.isSafeInteger(verifyHits) || verifyHits < 0)
  throw new Error("Invalid verification count");
if (![groupSize, concurrency].every((value) => Number.isSafeInteger(value) && value > 0)) {
  throw new Error("Group size and concurrency must be positive integers");
}
if (values.shard && positionals.length !== 1) {
  throw new Error("Sharding requires exactly one test project directory");
}
const candidates = values.shard
  ? (await shardedTestFiles(NodePath.resolve(positionals[0]!), values.shard)).map((file) =>
      NodePath.relative(root, file),
    )
  : NodeChildProcess.execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    ).split("\0");
const filters = positionals.map((path) => NodePath.relative(root, NodePath.resolve(path)));
const isSelectable = (file: string) =>
  /\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file) &&
  !file.startsWith(".repos/") &&
  matchesTestPath(file, filters) &&
  NodeFS.existsSync(NodePath.join(root, file));
if (values.shard) {
  const rejected = candidates.filter((file) => !isSelectable(file));
  if (rejected.length)
    throw new Error(`Discovered tests cannot be selected: ${rejected.join(", ")}`);
}
const files = [...new Set(candidates)].filter(isSelectable);
if (files.length === 0) {
  console.error("No test files matched");
  process.exit(values.shard ? 0 : 1);
}
console.log(
  `Cached tests: ${files.length} files, ${groupSize} per task, concurrency ${concurrency}`,
);
const run = NodeCrypto.randomBytes(16).toString("hex");
const request = JSON.stringify({
  run,
  files,
  groupSize,
  // The server sequencer returns each shard heaviest first. Start one wave
  // before task keys and alphabetical grouping lose that information.
  startFirst: values.shard ? files.slice(0, concurrency) : [],
  uncached: values.uncached.map((file) => NodePath.relative(root, NodePath.resolve(file))),
});
function runCachedTests(requestFile: string) {
  const env = { ...process.env, T3_CACHED_TESTS_FILE: requestFile };
  const started = performance.now();
  const result = NodeChildProcess.spawnSync(
    NodePath.join(root, "node_modules/.bin/vp"),
    ["run", "--concurrency-limit", String(concurrency), "test-cache"],
    {
      cwd: root,
      env,
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  const cacheRunMs = performance.now() - started;
  process.exitCode = result.status ?? 1;
  if (verifyHits > 0) {
    const cacheRoot =
      process.env.VITE_CACHE_PATH || NodePath.join(root, "node_modules/.vite/task-cache");
    const summary = readRunSummary(cacheRoot, run);
    if (!summary) {
      console.error(`No task summary from this run in ${cacheRoot}`);
      process.exitCode ||= 1;
    }
    const rank = (task: string) =>
      NodeCrypto.createHash("sha256")
        .update(
          `${process.env.GITHUB_RUN_ID || "local"}:${process.env.GITHUB_RUN_ATTEMPT || "1"}:${task}`,
        )
        .digest("hex");
    const hits = (summary?.tasks ?? []).filter((task) => task.result.CacheHit);
    const verify = hits
      .map((task) => ({ task, rank: rank(task.task_name) }))
      .sort((a, b) => a.rank.localeCompare(b.rank))
      .slice(0, verifyHits)
      .map((entry) => entry.task);
    const verification: Array<{ task: string; exitCode: number; durationMs: number }> = [];
    if (result.status === 0) {
      for (const task of verify) {
        console.log(`Verifying cached result without cache: ${task.task_name}`);
        const start = performance.now();
        const audit = NodeChildProcess.spawnSync(
          NodePath.join(root, "node_modules/.bin/vp"),
          ["run", "--no-cache", "--remote-cache", "off", task.task_name],
          { cwd: root, env, stdio: "inherit" },
        );
        if (audit.error) throw audit.error;
        verification.push({
          task: task.task_name,
          exitCode: audit.status ?? 1,
          durationMs: performance.now() - start,
        });
        if (audit.status !== 0) process.exitCode = audit.status ?? 1;
      }
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const remote = hits.filter((task) => task.result.CacheHit?.source === "Remote").length;
      const savedMs = hits.reduce(
        (total, task) => total + (task.result.CacheHit?.saved_duration_ms ?? 0),
        0,
      );
      NodeFS.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### Server test cache (${values.shard || "unsharded"})\n\n` +
          `${files.length} files selected; ${hits.length} hits (${remote} remote); ${(savedMs / 1000).toFixed(1)}s task runtime avoided; ${(cacheRunMs / 1000).toFixed(1)}s elapsed.\n\n` +
          `${verification.length} cached results re-executed without cache; ${verification.filter((audit) => audit.exitCode !== 0).length} verification failures.\n`,
      );
    }
  }
}

// Hit verification re-reads the request through vite.config.ts, so the directory outlives the first run.
await Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const requestFile = path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-cached-tests-" }),
    "request.json",
  );
  yield* fs.writeFileString(requestFile, request);
  runCachedTests(requestFile);
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);
