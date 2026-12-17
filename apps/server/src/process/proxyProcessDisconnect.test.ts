// oxlint-disable effecttsgo/node-builtin-import -- real processes stand in for the server and its commands.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

// Stands in for the server: it launches one command through the same proxy process the server uses,
// reports the pids, and then either idles (to be killed) or closes its layer scope on purpose.
const serverScript = `
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Context from "effect/Context";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

const [command, ...args] = JSON.parse(process.env.COMMAND);
await Effect.runPromise(Effect.gen(function* () {
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(
    NodeChildProcessSpawner.layerProxyProcess().pipe(Layer.provide(NodeServices.layer)),
    scope,
  );
  const spawner = Context.get(context, ChildProcessSpawner);
  const proxy = Context.get(context, NodeChildProcessSpawner.ProxyProcess);
  const handle = yield* spawner
    .spawn(ChildProcess.make(command, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }))
    .pipe(Scope.provide(scope));
  console.log(JSON.stringify({ proxy: Option.getOrThrow(yield* proxy.currentPid), command: Number(handle.pid) }));
  if (process.env.CLOSE === "1") {
    yield* handle.unref.pipe(Scope.provide(scope));
    yield* Scope.close(scope, Exit.void);
    console.log("closed");
  } else {
    yield* Effect.never;
  }
}));
`;

// A command that reports once its SIGTERM handler is installed, so the server never dies before it.
const sleeper = (onTerm: string) => {
  const prefix = NodePath.join(NodeOS.tmpdir(), `t3-proxy-disconnect-${NodeCrypto.randomUUID()}`);
  const ready = `${prefix}-ready`;
  // `onTerm` can write this file to show it was asked to stop, not killed.
  const termed = `${prefix}-termed`;
  return {
    ready,
    termed,
    command: JSON.stringify([
      process.execPath,
      "-e",
      `const termed = ${JSON.stringify(termed)}; process.on("SIGTERM", () => { ${onTerm} }); require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1000);`,
    ]),
  };
};

// A killed process stays a zombie until its parent reaps it, so its state is read, not just signalled.
const isRunning = (pid: number) => {
  if (NodeFS.existsSync("/proc/self/stat")) {
    try {
      const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  const state = NodeChildProcess.spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();
  return state !== "" && !state.startsWith("Z");
};

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the grace period under test is real time in another process; no event marks its start or end
const sleep = (millis: number) => Effect.sleep(Duration.millis(millis));

// Polls until `done` holds or the limit passes, and returns how long that took.
const waitUntil = Effect.fn("waitUntil")(function* (done: () => boolean, limitMillis: number) {
  const start = yield* Clock.currentTimeMillis;
  let elapsed = 0;
  while (!done() && elapsed < limitMillis) {
    yield* sleep(10);
    elapsed = (yield* Clock.currentTimeMillis) - start;
  }
  return elapsed;
});

interface Launched {
  readonly server: NodeChildProcess.ChildProcess;
  readonly proxy: number;
  readonly command: number;
  readonly lines: () => string;
}

// The server and the proxy process are signalled by their captured pids only.
const launch = Effect.fn("launch")(function* (spec: ReturnType<typeof sleeper>, close: boolean) {
  const launched = yield* Effect.promise(
    () =>
      new Promise<Launched>((resolve, reject) => {
        const server = NodeChildProcess.spawn(
          process.execPath,
          ["--input-type=module", "-e", serverScript],
          {
            cwd: process.cwd(),
            env: { ...process.env, COMMAND: spec.command, CLOSE: close ? "1" : "0" },
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        let output = "";
        server.once("error", reject);
        server.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const first = output.split("\n")[0];
          if (first !== undefined && output.includes("\n") && first.startsWith("{")) {
            const pids = JSON.parse(first) as { proxy: number; command: number };
            resolve({ server, ...pids, lines: () => output });
          }
        });
        server.once("exit", () => reject(new Error(`the server exited early: ${output}`)));
      }),
  );
  yield* waitUntil(() => NodeFS.existsSync(spec.ready), 5_000);
  assert.isTrue(NodeFS.existsSync(spec.ready), "the command never started");
  NodeFS.rmSync(spec.ready, { force: true });
  return launched;
});

const cleanUp = (...pids: ReadonlyArray<number>) =>
  Effect.sync(() => {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "proxy process when the server disappears",
  () => {
    // A command that answers SIGTERM gets to leave, and the proxy process leaves with it at once.
    it.live("lets a command exit on SIGTERM without waiting out the grace period", () =>
      Effect.gen(function* () {
        const spec = sleeper(`require("node:fs").writeFileSync(termed, ""); process.exit(0);`);
        const { server, proxy, command } = yield* launch(spec, false);
        yield* Effect.addFinalizer(() => cleanUp(server.pid ?? 0, proxy, command));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(spec.termed, { force: true })),
        );
        assert.isTrue(isRunning(command));

        server.kill("SIGKILL");
        const waited = yield* waitUntil(() => !isRunning(proxy) && !isRunning(command), 6_000);

        assert.isTrue(NodeFS.existsSync(spec.termed), "the command was killed, not asked to stop");
        assert.isFalse(isRunning(command), "the command was left running");
        assert.isFalse(isRunning(proxy), "the proxy process was left running");
        assert.isBelow(waited, 2_000, "the proxy process waited out the grace period");
      }).pipe(Effect.scoped),
    );

    // A command that ignores SIGTERM is killed once the grace period is over, not before.
    it.live("kills a command that ignores SIGTERM after the grace period", () =>
      Effect.gen(function* () {
        const { server, proxy, command } = yield* launch(sleeper(""), false);
        yield* Effect.addFinalizer(() => cleanUp(server.pid ?? 0, proxy, command));
        assert.isTrue(isRunning(command), "the command was not running before the server died");

        server.kill("SIGKILL");
        yield* sleep(1_500);
        assert.isTrue(
          isRunning(command),
          "the command was killed before the grace period was over",
        );

        yield* waitUntil(() => !isRunning(command), 6_000);
        assert.isFalse(isRunning(command), "the command survived the grace period");
        yield* waitUntil(() => !isRunning(proxy), 2_000);
        assert.isFalse(isRunning(proxy), "the proxy process was left running");
      }).pipe(Effect.scoped),
    );

    // The application closing its layer on purpose leaves an unreferenced command running.
    it.live("leaves an unreferenced command alone when the server closes on purpose", () =>
      Effect.gen(function* () {
        const { server, proxy, command, lines } = yield* launch(sleeper("process.exit(0);"), true);
        yield* Effect.addFinalizer(() => cleanUp(server.pid ?? 0, proxy, command));

        yield* waitUntil(() => lines().includes("closed"), 6_000);
        yield* waitUntil(() => !isRunning(server.pid ?? 0), 3_000);
        yield* sleep(1_500);

        assert.isTrue(isRunning(command), "the unreferenced command was signalled");
      }).pipe(Effect.scoped),
    );
  },
);
