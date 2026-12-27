// @effect-diagnostics nodeBuiltinImport:off - verifies native task caching in isolated subprocesses.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { cachedTestTasks, matchesTestPath, readRunSummary } from "./cached-tests.ts";

function cachedTestTasksFromRequest(request: unknown) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cached-tests-req-"));
  const file = NodePath.join(directory, "request.json");
  try {
    NodeFS.writeFileSync(file, JSON.stringify(request));
    return cachedTestTasks(file);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

describe("cachedTestTasks", () => {
  it("selects every test for a checkout-root path", () => {
    const root = NodePath.resolve(import.meta.dirname, "../..");
    for (const path of [".", root]) {
      expect(
        matchesTestPath("apps/server/src/auth/utils.test.ts", [
          NodePath.relative(root, NodePath.resolve(root, path)),
        ]),
      ).toBe(true);
    }
    expect(matchesTestPath("apps/server/src/auth/utils.test.ts", ["apps/server"])).toBe(true);
    expect(matchesTestPath("apps/server-other/a.test.ts", ["apps/server"])).toBe(false);
  });
  it("keeps a file's cache task stable when unrelated tests are added", () => {
    const first = cachedTestTasksFromRequest({ run: "r", files: ["src/b.test.ts"], groupSize: 1 });
    const second = cachedTestTasksFromRequest({
      run: "r",
      files: ["src/a.test.ts", "src/b.test.ts"],
      groupSize: 1,
    });
    const key = Object.keys(first).find((key) => key !== "test-cache")!;
    expect(second[key]).toEqual(first[key]);
  });

  it("keeps shell metacharacters in filenames out of the command", () => {
    const tasks = cachedTestTasksFromRequest({
      run: "r",
      files: ["src/a'$(touch injected).test.ts"],
      groupSize: 1,
    });
    const task = Object.entries(tasks).find(([key]) => key !== "test-cache")![1];
    expect(task.command).toBe("vp test run 'src/a'\"'\"'$(touch injected).test.ts'");
  });

  it("rejects paths outside the checkout, empty groups, and unsafe run ids", () => {
    for (const request of [
      { run: "r", files: ["../elsewhere.test.ts"], groupSize: 1 },
      { run: "r", files: ["/absolute.test.ts"], groupSize: 1 },
      { run: "r", files: ["src/a.test.ts"], groupSize: 0 },
      { files: ["src/a.test.ts"], groupSize: 1 },
      { run: "r; touch injected", files: ["src/a.test.ts"], groupSize: 1 },
    ]) {
      expect(() => cachedTestTasksFromRequest(request)).toThrow(
        /Invalid cached test request|Cached tests must be test files inside the checkout/,
      );
    }
  });

  it("accepts spec files discovered by Vitest", () => {
    const tasks = cachedTestTasksFromRequest({
      run: "r",
      files: ["src/example.spec.ts"],
      groupSize: 1,
    });
    expect(
      Object.values(tasks).some((task) => task.command === "vp test run 'src/example.spec.ts'"),
    ).toBe(true);
  });

  it("does not add tasks without an explicit request", () => {
    expect(cachedTestTasks(undefined)).toEqual({});
  });

  it("reads only the task summary of the given run", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const write = async (version: string, run: string) => {
      const file = NodePath.join(directory, version, "last-summary.json");
      await NodeFSP.mkdir(NodePath.dirname(file));
      const tasks = cachedTestTasksFromRequest({ run, files: ["a.test.ts"], groupSize: 1 });
      await NodeFSP.writeFile(
        file,
        JSON.stringify({
          tasks: Object.entries(tasks).map(([task_name, task]) => ({
            task_name,
            command: task.command,
            result: {},
          })),
        }),
      );
    };
    try {
      expect(readRunSummary(NodePath.join(directory, "missing"), "own")).toBeUndefined();
      await NodeFSP.writeFile(NodePath.join(directory, "file"), "");
      expect(readRunSummary(NodePath.join(directory, "file"), "own")).toBeUndefined();
      await write("v18", "other");
      expect(readRunSummary(directory, "own")).toBeUndefined();
      await write("v19", "own");
      await NodeFSP.mkdir(NodePath.join(directory, "corrupt"));
      await NodeFSP.writeFile(NodePath.join(directory, "corrupt", "last-summary.json"), "{");
      expect(readRunSummary(directory, "own")?.tasks).toHaveLength(3);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("reuses individual results, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    let runId = 0;
    const run = async (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) => {
      runId += 1;
      const requestFile = NodePath.join(directory, "request.json");
      await NodeFSP.writeFile(
        requestFile,
        JSON.stringify({ run: String(runId), files, groupSize: 1, uncached }),
      );
      return new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              T3_CACHED_TESTS_FILE: requestFile,
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    };
    const summary = async () =>
      readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
        (task) => task.result.CacheHit,
      ).length;
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS_FILE, import.meta.dirname)},test:{include:["*.test.ts"]}};`,
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "a.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test,expect} from "vite-plus/test"; test("independent",()=>expect(1).toBe(1));',
      );
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello");
      expect(await run()).toBe(0);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await run(["b.test.ts"])).toBe(0);
      expect(await summary()).toBe(1);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello changed");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "broken");
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello again");
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
      );
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
      const pastEnvironmentLimit = Array.from(
        { length: 2_000 },
        (_, index) => `${"long/".repeat(16)}${index}.test.ts`,
      );
      expect(await run(undefined, pastEnvironmentLimit)).toBe(0);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
