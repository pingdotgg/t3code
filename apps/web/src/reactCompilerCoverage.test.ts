// oxlint-disable effecttsgo/node-builtin-import -- compiles real source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { transform } from "oxc-transform-react";
import { describe, it, vi, type TestContext } from "vite-plus/test";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);

const webSourceFiles = NodeFS.readdirSync(NodePath.join(repoRoot, "apps/web/src"), {
  recursive: true,
})
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file))
  .filter((file) => !file.endsWith(".gen.ts"))
  .map((file) => `apps/web/src/${file}`);

// ChatView is ~9k lines. Compiling it takes ~9s on a fast machine and can pass the
// 15s project limit on loaded CI runners, so slow files get a 60s limit below.
const slowFiles = new Set(["apps/web/src/components/ChatView.tsx"]);

const compile = async (file: string, { expect }: TestContext) => {
  const absolute = NodePath.join(repoRoot, file);
  const result = await transform(absolute, NodeFS.readFileSync(absolute, "utf8"), {
    jsx: { runtime: "automatic", development: false, refresh: false },
    reactCompiler: { reportDiagnostics: true },
  });
  const bailouts = result.errors.map((error) => error.codeframe ?? error.message);
  expect(bailouts).toEqual([]);
};

// Lint reports most compiler bailouts, but not every one (try/finally, throw
// inside try). A skipped file still builds, just unmemoized, so check the output.
describe("React Compiler coverage", () => {
  // Native transforms run off the JS thread. Keep large files serial and
  // overlap at most two ordinary files to bound peak memory on shared CI runners.
  vi.setConfig({ maxConcurrency: 2 });
  const parallelByteLimit = 100 * 1024;
  const large: Array<string> = [];
  const parallel: Array<string> = [];
  for (const file of webSourceFiles) {
    if (slowFiles.has(file)) continue;
    if (NodeFS.statSync(NodePath.join(repoRoot, file)).size > parallelByteLimit) {
      large.push(file);
    } else {
      parallel.push(file);
    }
  }
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CPU-bound compile of a huge file, not a hidden wait.
  it.for([...slowFiles])("compiles %s", { timeout: 60_000 }, compile);
  it.for(large)("compiles %s", compile);
  it.concurrent.for(parallel)("compiles %s", compile);
});
