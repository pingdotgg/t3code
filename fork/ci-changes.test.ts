// Run: node --test fork/ci-changes.test.ts
// Upstream's CI runs only the jobs a change can affect (.github/scripts/ci-changes.cjs). The fork's own files are tested by
// the Fork workflow and formatted by Lint, so they run none of upstream's jobs, but a fork file upstream's code imports runs
// the jobs of the package that imports it.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
const { decide, readWorkspace } = NodeModule.createRequire(import.meta.url)(
  NodePath.join(ROOT, ".github/scripts/ci-changes.cjs"),
) as {
  readonly decide: (
    files: ReadonlyArray<string>,
    packages: ReadonlyArray<{ readonly name: string; readonly dir: string }>,
    full: boolean,
  ) => { readonly affected: ReadonlyArray<string>; readonly outputs: Record<string, unknown> };
  readonly readWorkspace: () => ReadonlyArray<{ readonly name: string; readonly dir: string }>;
};

NodeTest.test("a change to the fork's own files runs none of upstream's jobs", () => {
  const { affected, outputs } = decide(
    ["fork/ultra/build.sh", "fork/ultra/gate.test.ts", "fork/mac/build.sh", "FORK.md"],
    readWorkspace(),
    false,
  );
  NodeAssert.deepEqual(affected, []);
  for (const job of ["typecheck", "build", "test", "test_web", "test_server", "rust"])
    NodeAssert.equal(outputs[job], false, `${job} runs`);
});

/** Upstream's files that can import a fork file: the folder walked, not git's list, as a gate's tree has no .git. */
function upstreamSources(): ReadonlyArray<string> {
  const out: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(NodePath.join(ROOT, dir), { withFileTypes: true })) {
      const at = dir === "." ? entry.name : `${dir}/${entry.name}`;
      if (at === "fork") continue;
      if (
        /^(?:node_modules|dist[\w-]*|\.[\w-]+|ios|android|build|release|target|test-out|gate-out)$/.test(
          entry.name,
        )
      )
        continue;
      if (entry.isDirectory()) walk(at);
      else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|json)$/.test(entry.name)) out.push(at);
    }
  };
  walk(".");
  return out;
}

NodeTest.test(
  "a fork file upstream's code imports runs at least the jobs its importer runs",
  () => {
    const packages = readWorkspace();
    const resolve = (from: string, path: string) => {
      const target = NodePath.posix.normalize(
        NodePath.posix.join(NodePath.posix.dirname(from), path),
      );
      return [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`].find(
        (file) =>
          file.startsWith("fork/") &&
          NodeFS.statSync(NodePath.join(ROOT, file), { throwIfNoEntry: false })?.isFile(),
      );
    };
    // Each fork file with each upstream file that imports it, directly or through other fork files.
    const pairs = new Set<string>();
    const queue: Array<readonly [string, string]> = [];
    const add = (file: string, importer: string) => {
      if (pairs.has(`${file}\t${importer}`)) return;
      pairs.add(`${file}\t${importer}`);
      queue.push([file, importer]);
    };
    for (const file of upstreamSources()) {
      const text = NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
      for (const [, path] of text.matchAll(/["'`]((?:\.\.?\/)+fork\/[\w./-]+)["'`]/g)) {
        const target = resolve(file, path!);
        if (target !== undefined) add(target, file);
      }
    }
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const [file, importer] = next;
      const text = NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
      for (const [, path] of text.matchAll(/from ["'](\.\.?\/[\w./-]+)["']/g)) {
        const target = resolve(file, path!);
        if (target !== undefined) add(target, importer);
      }
    }
    const files = new Set([...pairs].map((pair) => pair.split("\t")[0]));
    NodeAssert.ok(files.size >= 4, `expected the apps' imports, found ${[...files].join(", ")}`);
    for (const [file, importer] of [...pairs].map((pair) => pair.split("\t") as [string, string])) {
      const runs = decide([file], packages, false);
      const needs = decide([importer], packages, false);
      for (const pkg of needs.affected)
        NodeAssert.ok(
          runs.affected.includes(pkg),
          `${importer} imports ${file}, so a change to it runs ${pkg}'s jobs (.github/scripts/ci-changes.cjs INERT)`,
        );
      for (const [job, on] of Object.entries(needs.outputs))
        if (on === true)
          NodeAssert.equal(runs.outputs[job], true, `${file} runs ${job}, as ${importer} does`);
    }
  },
);
