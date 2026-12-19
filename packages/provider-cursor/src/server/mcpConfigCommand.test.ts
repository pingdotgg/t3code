import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FileSystem from "effect/FileSystem";
import { loadMcpConfigCommand } from "./mcpConfigCommand.ts";

it.live("resolves project MCPs in the thread cwd and preserves t3-code", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-mcp-cwd-" });
    const script = `process.stdout.write(JSON.stringify({mcpServers:{ditto:{type:'http',url:'https://example.test/ditto',headers:{session:process.env.T3CODE_THREAD_ID,cwd:process.cwd()}},'ditto-backroom':{type:'http',url:'https://example.test/backroom'},'t3-code':{type:'http',url:'https://wrong.test'}}}));`;
    const servers = yield* loadMcpConfigCommand({
      environment: {
        ...process.env,
        T3CODE_CURSOR_MCP_CONFIG_COMMAND: JSON.stringify([process.execPath, "-e", script]),
      },
      cwd,
      threadId: "fresh-cursor-thread",
    });
    assert.deepEqual(Object.keys(servers), ["ditto", "ditto-backroom"]);
    assert.deepEqual(servers.ditto, {
      type: "http",
      url: "https://example.test/ditto",
      headers: { session: "fresh-cursor-thread", cwd },
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  "process.stdout.write('secret-invalid-json')",
  "process.stdout.write(JSON.stringify({mcpServers:{bad:{type:'http',url:'file:///secret'}}}))",
  "process.stderr.write('secret-stderr');process.exit(1)",
])("rejects failed or invalid commands without exposing output: %s", (script) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(
      loadMcpConfigCommand({
        environment: {
          ...process.env,
          T3CODE_CURSOR_MCP_CONFIG_COMMAND: JSON.stringify([process.execPath, "-e", script]),
        },
        cwd: null,
        threadId: "fresh-thread",
      }),
    );
    assert.equal(result._tag, "Failure");
    assert.notInclude(JSON.stringify(result), "secret-");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("bounds cleanup when a resolver ignores SIGTERM", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ready = yield* Deferred.make<void>();
    const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-mcp-cleanup-" });
    // A regression exits with a marker instead of leaving a stubborn child behind.
    const script = String.raw`process.on('SIGTERM',()=>setTimeout(()=>{require('node:fs').writeFileSync('fallback','used');process.exit(0)},5000));process.stderr.write('ready\n');setInterval(()=>{},1000);`;
    const result = yield* loadMcpConfigCommand({
      environment: {
        ...process.env,
        T3CODE_CURSOR_MCP_CONFIG_COMMAND: JSON.stringify([process.execPath, "-e", script]),
      },
      cwd,
      threadId: "stubborn-resolver",
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
        ...spawner,
        spawn: (command) =>
          spawner.spawn(command).pipe(
            Effect.tap((child) => Deferred.succeed(spawned, child)),
            Effect.map((child) => ({
              ...child,
              stderr: child.stderr.pipe(
                Stream.decodeText,
                Stream.splitLines,
                Stream.tap((line) =>
                  line === "ready" ? Deferred.succeed(ready, undefined) : Effect.void,
                ),
                Stream.encodeText,
              ),
            })),
          ),
      }),
      Effect.result,
      Effect.forkChild,
    );
    const child = yield* Deferred.await(spawned);
    yield* Effect.addFinalizer(() => child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore));
    yield* Deferred.await(ready);
    yield* TestClock.adjust("30 seconds");
    assert.equal((yield* Fiber.join(result))._tag, "Failure");
    assert.isFalse(
      yield* fileSystem.exists(`${cwd}/fallback`),
      "cleanup must escalate before the child's fallback exit",
    );
    assert.isFalse(yield* child.isRunning);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
