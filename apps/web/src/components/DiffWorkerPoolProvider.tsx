import { WorkerPoolContext, useWorkerPool } from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import DiffsWorker from "@pierre/diffs/worker/worker.js?worker";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { getRenderedAppearance, subscribeRenderedAppearance } from "../hooks/useTheme";
import { resolveDiffThemeName } from "../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";
import { subscribeToThemeSyntax } from "../themePalette";

export class DiffWorkerError extends Schema.TaggedError<DiffWorkerError>()("DiffWorkerError", {
  operation: Schema.Literals(["create-worker", "get-render-options", "set-render-options"]),
  themeName: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Diff worker operation ${this.operation} failed for theme ${this.themeName}.`;
  }
}

const DIFF_WORKER_IDLE_TTL_MS = 30_000;
function resolveDiffWorkerPoolSize() {
  const cores =
    typeof navigator === "undefined" ? 4 : Math.max(1, navigator.hardwareConcurrency || 4);
  return Math.max(2, Math.min(6, Math.floor(cores / 2)));
}
type DiffPoolMode = "appearance" | "dark";
type SharedPoolEntry = {
  readonly pool: WorkerPoolManager;
  readonly unsubscribeTheme?: () => void;
  consumers: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
};
const sharedWorkerPools = new Map<DiffPoolMode, SharedPoolEntry>();

function applyDiffWorkerTheme(pool: WorkerPoolManager, mode: DiffPoolMode) {
  const themeName = resolveDiffThemeName(mode === "dark" ? "dark" : getRenderedAppearance());
  let operation: DiffWorkerError["operation"] = "get-render-options";
  void (async () => {
    try {
      const current = pool.getDiffRenderOptions();
      if (current.theme === themeName) return;
      operation = "set-render-options";
      await pool.setRenderOptions({ ...current, theme: themeName });
    } catch (cause) {
      console.error(new DiffWorkerError({ operation, themeName, cause }));
    }
  })();
}

// The pool follows the rendered appearance for as long as it lives, so it never depends on a
// mounted provider to carry a theme change across.
function createDiffWorkerPool(poolSize: number, mode: DiffPoolMode): SharedPoolEntry {
  const themeName = resolveDiffThemeName(mode === "dark" ? "dark" : getRenderedAppearance());
  const pool = new WorkerPoolManager(
    {
      workerFactory: () => {
        try {
          return new DiffsWorker();
        } catch (cause) {
          throw new DiffWorkerError({ operation: "create-worker", themeName, cause });
        }
      },
      poolSize,
      totalASTLRUCacheSize: 240,
    },
    {
      theme: themeName,
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
      tokenizeMaxLineLength: 1_000,
      useTokenTransformer: true,
    },
  );
  // A dark pool keeps its appearance but still follows syntax theme changes.
  const unsubscribeAppearance =
    mode === "appearance"
      ? subscribeRenderedAppearance(() => applyDiffWorkerTheme(pool, mode))
      : () => {};
  const unsubscribeSyntax = subscribeToThemeSyntax(() => applyDiffWorkerTheme(pool, mode));
  return {
    pool,
    unsubscribeTheme: () => {
      unsubscribeAppearance();
      unsubscribeSyntax();
    },
    consumers: 0,
    idleTimer: undefined,
  };
}

// Plain-text views do not queue a highlight task that could retry a blank first render.
function DiffWorkerReady({ children }: { children?: ReactNode }) {
  const ready = useDiffWorkerPoolReady(useWorkerPool());
  return ready ? (
    children
  ) : (
    <div
      role="status"
      className="flex min-h-0 flex-1 items-center justify-center p-4 text-xs text-muted-foreground"
    >
      <T>Loading code...</T>
    </div>
  );
}

export function useDiffWorkerPoolReady(workerPool: WorkerPoolManager | undefined) {
  const [readyPool, setReadyPool] = useState<WorkerPoolManager>();
  const ready = workerPool
    ? readyPool === workerPool || workerPool.isInitialized() || !workerPool.isWorkingPool()
    : typeof window === "undefined";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- initializes the diff worker pool and marks it ready when its async startup settles
  useEffect(() => {
    if (ready || !workerPool) return;

    let mounted = true;
    const finish = () => {
      if (mounted) setReadyPool(workerPool);
    };
    void workerPool.initialize().then(finish, finish);
    return () => {
      mounted = false;
    };
  }, [ready, workerPool]);

  return ready;
}

// Module-level so the subscribe identity is stable: a new one would release and reacquire
// the shared pool on every render.
function createPoolSubscription(mode: DiffPoolMode) {
  return (onStoreChange: () => void) => {
    const entry =
      sharedWorkerPools.get(mode) ??
      createDiffWorkerPool(mode === "dark" ? 2 : resolveDiffWorkerPoolSize(), mode);
    sharedWorkerPools.set(mode, entry);
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    entry.consumers += 1;
    onStoreChange();
    return () => {
      entry.consumers -= 1;
      if (entry.consumers !== 0) return;
      entry.idleTimer = setTimeout(() => {
        entry.idleTimer = undefined;
        entry.unsubscribeTheme?.();
        entry.pool.terminate();
        sharedWorkerPools.delete(mode);
      }, DIFF_WORKER_IDLE_TTL_MS);
    };
  };
}

const diffPoolSubscriptions = {
  appearance: createPoolSubscription("appearance"),
  dark: createPoolSubscription("dark"),
};

export function useDiffWorkerPool(mode: DiffPoolMode = "appearance") {
  return useSyncExternalStore(
    diffPoolSubscriptions[mode],
    () => sharedWorkerPools.get(mode)?.pool,
    () => undefined,
  );
}

export function DiffWorkerPoolProvider({
  children,
  fixedDark,
}: {
  children?: ReactNode;
  fixedDark?: boolean;
}) {
  const workerPool = useDiffWorkerPool(fixedDark ? "dark" : "appearance");

  return (
    <WorkerPoolContext value={workerPool}>
      <DiffWorkerReady>{children}</DiffWorkerReady>
    </WorkerPoolContext>
  );
}
