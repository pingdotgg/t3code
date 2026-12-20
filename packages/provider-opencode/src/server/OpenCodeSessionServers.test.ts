import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeSessionServers from "./OpenCodeSessionServers.ts";

const makePool = Effect.fn(function* (failDisposeFor: ReadonlySet<string> = new Set()) {
  const starts: Array<string> = [];
  const stopped: Array<string> = [];
  const disposed: Array<string> = [];
  const runtime = {
    startOpenCodeServerProcess: () =>
      Effect.gen(function* () {
        const url = `http://server-${starts.length}.invalid`;
        starts.push(url);
        yield* Effect.addFinalizer(() => Effect.sync(() => stopped.push(url)));
        return { url, version: "1.14.19", isRunning: Effect.succeed(true), exitCode: Effect.never };
      }),
    createOpenCodeSdkClient: ({ baseUrl, directory }: { baseUrl: string; directory: string }) =>
      Effect.succeed({
        instance: {
          dispose: async () => {
            if (failDisposeFor.has(directory)) throw new Error("dispose failed");
            disposed.push(`${baseUrl} ${directory}`);
            return { data: true };
          },
        },
      }),
  } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];
  const pool = yield* OpenCodeSessionServers.make({
    binaryPath: "opencode",
    directory: "/workspace",
  }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  const borrow = (directory: string, environmentKey = "[]") =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const server = yield* pool
        .borrow({ directory, environmentKey, environment: {} })
        .pipe(Effect.provideService(Scope.Scope, scope));
      return { scope, url: server.url };
    });
  return { pool, borrow, starts, stopped, disposed };
});

it.effect("hosts every directory with the same workspace variables on one server", () =>
  Effect.gen(function* () {
    const { borrow, starts } = yield* makePool();
    for (const directory of ["/work/1", "/work/2", "/work/3", "/work/4", "/work/5", "/work/6"]) {
      yield* borrow(directory);
    }
    assert.equal(starts.length, 1);
    yield* borrow("/work/1");
    yield* borrow("/work/7", "other-variables");
    assert.equal(starts.length, 3);
  }).pipe(Effect.scoped),
);

it.effect("reuses a directory only after its cleanup succeeds, even when the open failed", () =>
  Effect.gen(function* () {
    const { borrow, starts, disposed } = yield* makePool(new Set(["/work/stale"]));
    yield* borrow("/work/b");
    const failed = yield* borrow("/work/a");
    yield* Scope.close(failed.scope, Exit.fail("open failed"));
    assert.deepStrictEqual(disposed, ["http://server-0.invalid /work/a"]);
    assert.equal((yield* borrow("/work/a")).url, "http://server-0.invalid");

    const stale = yield* borrow("/work/stale");
    yield* Scope.close(stale.scope, Exit.fail("open failed"));
    assert.equal((yield* borrow("/work/stale")).url, "http://server-1.invalid");
    assert.equal(starts.length, 2);
  }).pipe(Effect.scoped),
);

it.effect("retire stops idle servers and starts new sessions on a fresh one", () =>
  Effect.gen(function* () {
    const { pool, borrow, starts, stopped } = yield* makePool();
    const idle = yield* borrow("/work/a");
    yield* Scope.close(idle.scope, Exit.void);
    yield* pool.retire;
    assert.deepStrictEqual(stopped, ["http://server-0.invalid"]);
    assert.equal((yield* borrow("/work/a")).url, "http://server-1.invalid");
    assert.equal(starts.length, 2);
  }).pipe(Effect.scoped),
);
