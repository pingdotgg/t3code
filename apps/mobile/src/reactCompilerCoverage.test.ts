import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  compileLikeMetro,
  compilerBailouts,
  type CompilerWorkerData,
  type CompilerWorkerMessage,
  mobileRoot,
  requireFromMobile,
} from "./reactCompilerCoverage.worker.mts";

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

const MAX_WORKERS = 8;
// Each worker loads its own copy of Babel. Amortize that cost across a batch.
const FILES_PER_WORKER = 8;

function startCompilerPool(files: readonly string[]) {
  if (files.length < FILES_PER_WORKER) return;
  let running = Math.min(
    MAX_WORKERS,
    NodeOS.availableParallelism(),
    Math.max(2, Math.ceil(files.length / FILES_PER_WORKER)),
  );
  if (running < 2) return;

  const results = new Map(
    files.map((file) => [file, Promise.withResolvers<readonly string[]>()] as const),
  );
  // Each test awaits its own file later; until then a rejection is not unhandled.
  for (const { promise } of results.values()) promise.catch(() => {});
  const rejectPending = (error: unknown) => {
    for (const { reject } of results.values()) reject(error);
  };

  const workerData: CompilerWorkerData = {
    kind: "react-compiler-coverage",
    files,
    nextIndex: new Int32Array(new SharedArrayBuffer(4)),
  };
  const workers = Array.from({ length: running }, () => {
    const worker = new NodeWorkerThreads.Worker(
      NodePath.join(import.meta.dirname, "reactCompilerCoverage.worker.mts"),
      { workerData },
    );
    worker.on("message", (message: CompilerWorkerMessage) => {
      const result = results.get(message.file);
      if ("error" in message) result?.reject(message.error);
      else result?.resolve(message.bailouts);
    });
    worker.once("error", rejectPending);
    worker.once("exit", (code) => {
      running -= 1;
      if (code !== 0 || running === 0) {
        rejectPending(new Error(`React Compiler worker exited with code ${code}`));
      }
    });
    return worker;
  });

  return {
    bailouts: (file: string) => results.get(file)?.promise,
    terminate: () => Promise.all(workers.map((worker) => worker.terminate())),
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
  const result = compileLikeMetro(file, { ast: true });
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
  it("Metro's transformer applies the compiler", () => {
    const { transformer }: { transformer: { babelTransformerPath: string } } =
      requireFromMobile("./metro.base.js");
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
    let pool: ReturnType<typeof startCompilerPool>;

    // `vp run check:changed` filters to the changed files, so pool only the selected ones.
    // oxlint-disable-next-line no-empty-pattern -- Vitest requires destructuring the first argument.
    beforeAll(({}, suite) => {
      const files = suite.tasks
        .filter((task) => task.mode === "run")
        .map((task) => task.name.slice("compiles ".length));
      pool = startCompilerPool(files);
    });

    afterAll(async () => {
      await pool?.terminate();
    });

    it.each(sourceFiles)("compiles %s", async (file) => {
      const bailouts = await (pool ? pool.bailouts(file) : compilerBailouts(file));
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

  // Home's rows render again when renderItem changes. One uncached input once made it new on every
  // render, so each update of a launch went through every visible row.
  it("caches Home's row renderer", () => {
    expect(
      compilerCachedCalls("src/features/home/HomeScreen.tsx", "renderThreadListProjectFolderRow"),
    ).toEqual([true]);
  });

  // Uncached, every keystroke in the issue search rebuilt the rows and rendered each visible one.
  it("caches the issue rows", () => {
    const file = "src/features/issues/IssuesScreen.tsx";
    expect(compilerCachedCalls(file, "holdIssuePages")).toEqual([true]);
    expect(compilerCachedCalls(file, "groupIssues")).toEqual([true]);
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
