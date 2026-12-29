import * as NodeWorkerThreads from "node:worker_threads";
import * as Api from "@t3tools/contracts/pipelineReadingPath";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ReadingPathSourceError } from "./gitSource.ts";

export type NavigationInput = typeof Api.InspectRequest.Type | typeof Api.SearchRequest.Type;
export interface NavigationMessage {
  id: number;
  input: NavigationInput;
  workspace?: { cwd: string; files: readonly string[]; changed: readonly string[] };
}
const decodeInspection = Schema.decodeUnknownEffect(Api.Inspection);
const decodeResults = Schema.decodeUnknownEffect(Api.SearchResults);

export const makeNavigation = Effect.gen(function* () {
  let worker: NodeWorkerThreads.Worker | undefined;
  let sequence = 0;
  const known = new Set<string>();
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();
  function stop() {
    const running = worker;
    worker = undefined;
    known.clear();
    for (const request of pending.values()) request.reject(new Error("Navigation stopped"));
    pending.clear();
    return running?.terminate();
  }
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await stop();
    }),
  );
  function start() {
    const url = new URL(
      import.meta.url.endsWith(".ts")
        ? "../../diff-navigation-worker.ts"
        : "./diff-navigation-worker.mjs",
      import.meta.url,
    );
    const running = new NodeWorkerThreads.Worker(url, {
      resourceLimits: { maxOldGenerationSizeMb: 768 },
    });
    running.on(
      "message",
      ({ id, value, missing }: { id: number; value: unknown; missing?: boolean }) => {
        if (missing) known.clear();
        const request = pending.get(id);
        pending.delete(id);
        request?.resolve(value);
      },
    );
    running.on("error", () => {
      if (worker === running) void stop();
    });
    running.on("exit", () => {
      if (worker === running) void stop();
    });
    running.unref();
    return running;
  }
  const run = Effect.fn("DiffWorkbench.navigation")(function* (
    cwd: string,
    data: Api.WorkspaceSnapshot,
    input: NavigationInput,
  ) {
    return yield* Effect.tryPromise({
      try: (signal) =>
        new Promise<unknown>((resolve, reject) => {
          worker ??= start();
          const id = ++sequence;
          pending.set(id, { resolve, reject });
          signal.addEventListener("abort", () => pending.delete(id), { once: true });
          worker.postMessage(
            {
              id,
              input,
              ...(known.has(input.snapshot)
                ? {}
                : {
                    workspace: {
                      cwd,
                      files: data.files,
                      changed: data.changes.map((change) => change.path),
                    },
                  }),
            } satisfies NavigationMessage,
            [],
          );
          known.add(input.snapshot);
          if (known.size > 12) known.delete(known.values().next().value!);
        }),
      catch: (cause) => new ReadingPathSourceError({ code: "workspace", cause }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: "25 seconds",
        orElse: () =>
          Effect.fail(new ReadingPathSourceError({ code: "limit", cause: "Navigation deadline" })),
      }),
    );
  });
  return {
    inspect: (cwd: string, data: Api.WorkspaceSnapshot, input: typeof Api.InspectRequest.Type) =>
      run(cwd, data, input).pipe(Effect.flatMap(decodeInspection)),
    search: (cwd: string, data: Api.WorkspaceSnapshot, input: typeof Api.SearchRequest.Type) =>
      run(cwd, data, input).pipe(Effect.flatMap(decodeResults)),
  };
});
