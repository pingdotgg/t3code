import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createMetroCompiler } from "./reactCompilerCoverage.worker.cjs";

const mobileRoot = NodePath.resolve(__dirname, "..");
const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));
const metroConfig: Promise<{ transformer: { babelTransformerPath: string } }> =
  requireFromMobile("./metro.config.js");

// Remove bailout entries and manual memoization when compilation starts; this check rejects stale entries.
const KNOWN_BAILOUTS: Record<string, string> = {
  "src/components/ui/Menu.tsx": "ref read during render",
  "src/features/diffs/nativeReviewDiffSurface.ts": "ref read during render",
  "src/features/home/thread-swipe-actions.tsx": "ref read during render",
  "src/features/threads/ThreadArrangementSheet.tsx": "ref read during render",
  "src/features/voice-input/useVoiceInputController.ts": "ref read during render",
  "src/native/T3ComposerEditor.ios.tsx": "ref read during render",
  "src/native/T3ComposerEditor.native.tsx": "ref read during render",
};

const sourceFiles = NodeFS.readdirSync(NodePath.join(mobileRoot, "src"), { recursive: true })
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file))
  .map((file) => `src/${file.split(NodePath.sep).join("/")}`)
  .sort();

const { compileLikeMetro, compilerBailouts } = createMetroCompiler(mobileRoot);

interface WorkerErrorPayload {
  readonly message: string;
  readonly stack?: string;
}

type WorkerMessage =
  | { readonly done: true }
  | {
      readonly done?: false;
      readonly file: string;
      readonly bailouts?: readonly string[];
      readonly error?: WorkerErrorPayload;
    };

interface WorkerFileResult {
  readonly bailouts?: readonly string[];
  readonly error?: WorkerErrorPayload;
}

interface CompilerWorkerPool {
  readonly has: (file: string) => boolean;
  readonly get: (file: string) => Promise<WorkerFileResult>;
  readonly terminate: () => Promise<void>;
}

const workerScriptPath = NodePath.join(__dirname, "reactCompilerCoverage.worker.cjs");
const WORKER_POOL_MIN_FILES = 8;

function selectedCompileFiles(suite: object): readonly string[] {
  if (!("tasks" in suite) || !Array.isArray(suite.tasks)) return sourceFiles;
  const selected: string[] = [];
  for (const task of suite.tasks) {
    if (
      typeof task === "object" &&
      task !== null &&
      "mode" in task &&
      (task.mode === "run" || task.mode === "only") &&
      "name" in task &&
      typeof task.name === "string" &&
      task.name.startsWith("compiles ")
    ) {
      selected.push(task.name.slice("compiles ".length));
    }
  }
  return selected;
}

function createCompilerWorkerPool(files: readonly string[]): CompilerWorkerPool | null {
  if (files.length < WORKER_POOL_MIN_FILES) return null;
  const workerCount = Math.min(
    files.length,
    Math.min(8, Math.max(1, NodeOS.availableParallelism())),
  );
  if (workerCount <= 1) return null;

  const fileSet = new Set(files);
  const nextIndexBuffer = new SharedArrayBuffer(4);
  const results = new Map<string, WorkerFileResult>();
  const waiters = new Map<
    string,
    { resolve: (result: WorkerFileResult) => void; reject: (error: Error) => void }
  >();
  const workers: NodeWorkerThreads.Worker[] = [];
  let fatalError: Error | null = null;
  let finishedWorkers = 0;
  let terminated = false;

  const failAll = (error: Error) => {
    if (fatalError || terminated) return;
    fatalError = error;
    for (const waiter of waiters.values()) waiter.reject(error);
    waiters.clear();
    void Promise.allSettled(workers.map((worker) => worker.terminate()));
  };

  try {
    for (let i = 0; i < workerCount; i += 1) {
      const worker = new NodeWorkerThreads.Worker(workerScriptPath, {
        workerData: {
          kind: "react-compiler-coverage",
          mobileRoot,
          files,
          nextIndexBuffer,
        },
      });
      workers.push(worker);
      let workerDone = false;

      worker.on("message", (message: WorkerMessage) => {
        if (message.done) {
          workerDone = true;
          finishedWorkers += 1;
          if (finishedWorkers === workerCount && waiters.size > 0) {
            failAll(new Error("React Compiler workers finished with missing file results"));
          }
          return;
        }
        const result: WorkerFileResult = message.error
          ? { error: message.error }
          : { bailouts: message.bailouts };
        results.set(message.file, result);
        const waiter = waiters.get(message.file);
        if (waiter) {
          waiters.delete(message.file);
          waiter.resolve(result);
        }
      });

      worker.once("error", (error) => {
        failAll(error instanceof Error ? error : new Error(String(error)));
      });

      worker.once("exit", (code) => {
        if (!workerDone && !fatalError) {
          failAll(new Error(`React Compiler worker exited with code ${code}`));
        }
      });
    }
  } catch (error) {
    terminated = true;
    void Promise.allSettled(workers.map((worker) => worker.terminate()));
    throw error;
  }

  return {
    has: (file) => fileSet.has(file),
    get: (file) => {
      const existing = results.get(file);
      if (existing) return Promise.resolve(existing);
      if (fatalError) return Promise.reject(fatalError);
      if (finishedWorkers === workerCount) {
        return Promise.reject(
          new Error(`React Compiler workers finished without producing a result for ${file}`),
        );
      }
      return new Promise<WorkerFileResult>((resolve, reject) => {
        waiters.set(file, { resolve, reject });
      });
    },
    terminate: async () => {
      terminated = true;
      await Promise.allSettled(workers.map((worker) => worker.terminate()));
    },
  };
}

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

function walkAst(
  value: unknown,
  visit: (node: AstNode, ancestors: readonly AstNode[]) => void,
  ancestors: readonly AstNode[] = [],
) {
  if (typeof value !== "object" || value === null) return;
  const node = isAstNode(value) ? value : null;
  if (node) visit(node, ancestors);
  const childAncestors = node ? [...ancestors, node] : ancestors;
  for (const child of Object.values(value)) walkAst(child, visit, childAncestors);
}

// For each call to `callee`, whether it runs only on the cache-miss branch of
// an `if ($[n] !== dep)` block rather than on every render.
function compilerCachedCalls(file: string, callee: string): boolean[] {
  const result = compileLikeMetro(file, [], { ast: true });
  const cached: boolean[] = [];
  if (typeof result !== "object" || result === null || !("ast" in result)) return cached;
  walkAst(result.ast, (node, ancestors) => {
    if (node.type !== "CallExpression" || !isAstNode(node.callee)) return;
    if (node.callee.type !== "Identifier" || node.callee.name !== callee) return;
    cached.push(
      ancestors.some(
        (ancestor, index) =>
          ancestor.type === "IfStatement" &&
          ancestors[index + 1] === ancestor.consequent &&
          JSON.stringify(ancestor.test).includes('"name":"$"'),
      ),
    );
  });
  return cached;
}

describe("React Compiler coverage", () => {
  it("Metro's transformer applies the compiler", async () => {
    const { transformer } = await metroConfig;
    const metroTransformer = requireFromMobile(transformer.babelTransformerPath);
    const filename = NodePath.join(
      mobileRoot,
      "src/features/archive/ArchivedThreadsRouteScreen.tsx",
    );
    const transformed = (reactCompiler: string) => {
      const { ast } = metroTransformer.transform({
        filename,
        src: NodeFS.readFileSync(filename, "utf8"),
        plugins: [],
        options: {
          dev: false,
          hot: false,
          platform: "ios",
          projectRoot: mobileRoot,
          type: "module",
          enableBabelRCLookup: false,
          experimentalImportSupport: false,
          customTransformOptions: { reactCompiler, routerRoot: "app" },
        },
      });
      return JSON.stringify(ast.program.body);
    };
    expect(transformed("true")).toContain("react/compiler-runtime");
    expect(transformed("false")).not.toContain("react/compiler-runtime");
  });

  describe("source files", () => {
    let pool: CompilerWorkerPool | null = null;

    // Non-blocking: starts workers only for the matched files when enough files are selected,
    // so `vp run check:changed` and small `-t` filters stay on the main thread.
    // oxlint-disable-next-line no-empty-pattern -- Vitest 5 requires destructuring arg 1 to receive suite as arg 2.
    beforeAll(({}, suite) => {
      pool = createCompilerWorkerPool(selectedCompileFiles(suite));
    });

    afterAll(async () => {
      await pool?.terminate();
      pool = null;
    });

    it.each(sourceFiles)("compiles %s", async (file) => {
      let bailouts: readonly string[];
      if (pool?.has(file)) {
        const result = await pool.get(file);
        if (result.error) {
          throw Object.assign(
            new Error(result.error.message),
            result.error.stack ? { stack: result.error.stack } : {},
          );
        }
        bailouts = result.bailouts ?? [];
      } else {
        bailouts = compilerBailouts(file);
      }

      if (file in KNOWN_BAILOUTS) {
        expect(bailouts, `${file} compiles now; remove it from KNOWN_BAILOUTS`).not.toEqual([]);
      } else {
        expect(bailouts).toEqual([]);
      }
    });
  });

  // The compiler once silently dropped this cache, so every
  // ThreadFeed render rebuilt the feed and handed LegendList a new data array.
  it("caches the thread feed derivation", () => {
    expect(
      compilerCachedCalls("src/features/threads/ThreadFeed.tsx", "deriveThreadFeedPresentation"),
    ).toEqual([true]);
  });

  // The compiler once silently dropped these caches, so the new-task context
  // value changed on every provider render and re-rendered every consumer.
  it("caches the new-task model options and host environments", () => {
    const file = "src/features/threads/new-task-flow-provider.tsx";
    expect(compilerCachedCalls(file, "buildModelOptions")).toEqual([true]);
    expect(compilerCachedCalls(file, "repositoryGroupingKeyOf")).toEqual([true, true]);
  });

  // An uncached registration would re-register the workspace inspector on every render.
  it("registers the workspace inspector only when its renderer changes", () => {
    expect(
      compilerCachedCalls(
        "src/features/layout/AdaptiveWorkspaceLayout.tsx",
        "registerWorkspaceInspector",
      ),
    ).toEqual([true]);
  });

  it("lists only files that exist", () => {
    expect(Object.keys(KNOWN_BAILOUTS).filter((file) => !sourceFiles.includes(file))).toEqual([]);
  });
});
