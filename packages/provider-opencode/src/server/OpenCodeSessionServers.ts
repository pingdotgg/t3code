import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";

interface PooledServer {
  readonly environmentKey: string;
  readonly owner: OpenCodeServerOwner.OpenCodeServerOwner["Service"];
  /** Directories a session holds, or whose cleanup failed and so must not be handed out again. */
  readonly directories: Set<string>;
}

/**
 * OpenCode 1.x servers T3 starts for sessions. OpenCode 1.x keeps MCP servers and its event
 * stream per directory, so a server hosts at most one session per directory. Workspace
 * variables reach the whole process, so servers are not shared across different ones.
 */
export class OpenCodeSessionServers extends Context.Service<
  OpenCodeSessionServers,
  {
    /** Lends a server for `directory` until the caller's scope closes, then clears the directory. */
    readonly borrow: (input: {
      readonly directory: string;
      readonly environmentKey: string;
      readonly environment: NodeJS.ProcessEnv;
    }) => Effect.Effect<
      OpenCodeRuntime.OpenCodeServerProcess,
      OpenCodeRuntime.OpenCodeRuntimeError,
      Scope.Scope
    >;
    /** Stops idle servers and keeps every current one from new sessions, e.g. before an update. */
    readonly retire: Effect.Effect<void>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeSessionServers") {}

export const make = Effect.fn("OpenCodeSessionServers.make")(function* (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const poolScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const lock = yield* Semaphore.make(1);
  let pool: Array<PooledServer> = [];

  const reserve = (directory: string, environmentKey: string, environment: NodeJS.ProcessEnv) =>
    lock.withPermit(
      Effect.gen(function* () {
        const found = pool.find(
          (candidate) =>
            candidate.environmentKey === environmentKey && !candidate.directories.has(directory),
        );
        if (found !== undefined) {
          found.directories.add(directory);
          return found;
        }
        const created: PooledServer = {
          environmentKey,
          directories: new Set([directory]),
          owner: yield* OpenCodeServerOwner.make({
            binaryPath: input.binaryPath,
            directory: input.directory,
            ...(input.serverPassword ? { serverPassword: input.serverPassword } : {}),
            environment,
          }).pipe(
            Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
            Effect.provideService(Scope.Scope, poolScope),
          ),
        };
        pool.push(created);
        return created;
      }),
    );

  return OpenCodeSessionServers.of({
    borrow: Effect.fn("OpenCodeSessionServers.borrow")(function* ({
      directory,
      environmentKey,
      environment,
    }) {
      // Until a borrowed server's directory is disposed, it may hold this session's MCP servers.
      let clean = true;
      const entry = yield* Effect.acquireRelease(
        reserve(directory, environmentKey, environment),
        (entry) =>
          Effect.sync(() => {
            if (clean) entry.directories.delete(directory);
          }),
      );
      const server = yield* entry.owner.borrow;
      const client = yield* runtime.createOpenCodeSdkClient({
        baseUrl: server.url,
        directory,
        ...(server.serverPassword !== undefined ? { serverPassword: server.serverPassword } : {}),
      });
      clean = false;
      yield* Effect.addFinalizer(() =>
        OpenCodeRuntime.runOpenCodeSdk("instance.dispose", (signal) =>
          client.instance.dispose({}, { signal }),
        ).pipe(
          Effect.timeout("2 seconds"),
          Effect.andThen(
            Effect.sync(() => {
              clean = true;
            }),
          ),
          Effect.ignore({ log: true }),
        ),
      );
      return server;
    }),
    retire: lock.withPermit(
      Effect.gen(function* () {
        const retired = pool;
        pool = [];
        yield* Effect.forEach(retired, (entry) => entry.owner.closeIdle, { discard: true });
      }),
    ),
  });
});
