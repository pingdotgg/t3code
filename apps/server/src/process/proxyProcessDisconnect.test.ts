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

// Stands in for the server: it launches one command through the process launcher, reports the pids,
// and idles until it is killed.
const serverScript = `
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

const [command, ...args] = JSON.parse(process.env.COMMAND);
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const context = yield* Layer.build(
    NodeChildProcessSpawner.layerProxyProcess().pipe(Layer.provide(NodeServices.layer)),
  );
  const spawner = Context.get(context, ChildProcessSpawner);
  const proxy = Context.get(context, NodeChildProcessSpawner.ProxyProcess);
  const handle = yield* spawner.spawn(
    ChildProcess.make(command, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
  );
  console.log(JSON.stringify({ proxy: Option.getOrThrow(yield* proxy.currentPid), command: Number(handle.pid) }));
  yield* Effect.never;
})));
`;

const tempPath = (name: string) =>
  NodePath.join(NodeOS.tmpdir(), `t3-proxy-disconnect-${NodeCrypto.randomUUID()}-${name}`);

// A killed process stays a zombie until reaped, and a PID namespace's init may never reap it.
const isRunning = (pid: number) => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
  } catch {
    return false;
  }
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

// Starts the stand-in server, waits until the command wrote `ready`, and kills everything it
// started by captured pid when the test ends.
const launch = Effect.fn("launch")(function* (command: ReadonlyArray<string>, ready: string) {
  const launched = yield* Effect.promise(
    () =>
      new Promise<{ server: NodeChildProcess.ChildProcess; proxy: number; command: number }>(
        (resolve, reject) => {
          const server = NodeChildProcess.spawn(
            process.execPath,
            ["--input-type=module", "-e", serverScript],
            {
              // The script's imports resolve from here, wherever the test runner was started.
              cwd: import.meta.dirname,
              env: { ...process.env, COMMAND: JSON.stringify(command) },
              stdio: ["ignore", "pipe", "inherit"],
            },
          );
          let output = "";
          server.once("error", reject);
          server.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString();
            const newline = output.indexOf("\n");
            if (newline !== -1) resolve({ server, ...JSON.parse(output.slice(0, newline)) });
          });
          server.once("exit", () => reject(new Error(`the server exited early: ${output}`)));
        },
      ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const pid of [launched.server.pid ?? 0, launched.proxy, launched.command]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }),
  );
  yield* waitUntil(() => NodeFS.existsSync(ready) && NodeFS.statSync(ready).size > 0, 5_000);
  assert.isTrue(NodeFS.existsSync(ready), "the command never started");
  return launched;
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "process launcher when the server dies",
  () => {
    // Agents stop their own shell commands on SIGTERM; a SIGKILL would orphan them.
    it.live("asks commands to stop, and exits with them without waiting out the grace period", () =>
      Effect.gen(function* () {
        const ready = tempPath("ready");
        const termed = tempPath("termed");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            NodeFS.rmSync(ready, { force: true });
            NodeFS.rmSync(termed, { force: true });
          }),
        );
        const fs = `require("node:fs")`;
        const { server, proxy, command } = yield* launch(
          [
            process.execPath,
            "-e",
            `process.on("SIGTERM", () => { ${fs}.writeFileSync(${JSON.stringify(termed)}, ""); process.exit(0); }); ${fs}.writeFileSync(${JSON.stringify(ready)}, "1"); setInterval(() => {}, 1000);`,
          ],
          ready,
        );

        server.kill("SIGKILL");
        const waited = yield* waitUntil(() => !isRunning(proxy) && !isRunning(command), 6_000);

        assert.isTrue(NodeFS.existsSync(termed), "the command was killed, not asked to stop");
        assert.isFalse(isRunning(proxy), "the launcher was left running");
        assert.isBelow(waited, 2_000, "the launcher waited out the grace period");
      }).pipe(Effect.scoped),
    );

    // A process group outlives its leader, so the group is killed even after the command exits.
    it.live("kills a group member that ignores SIGTERM once the grace period is over", () =>
      Effect.gen(function* () {
        const ready = tempPath("ready");
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.rmSync(ready, { force: true })));
        const { server, proxy } = yield* launch(
          // The member reports its pid once it ignores SIGTERM; `exec` keeps that pid.
          ["sh", "-c", `(trap "" TERM; sh -c 'echo $PPID' > ${ready}; exec sleep 1000) & wait`],
          ready,
        );
        const member = Number(NodeFS.readFileSync(ready, "utf8"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(member, "SIGKILL");
            } catch {}
          }),
        );

        server.kill("SIGKILL");
        yield* waitUntil(() => !isRunning(member), 6_000);

        assert.isFalse(isRunning(member), "the group member survived the grace period");
        yield* waitUntil(() => !isRunning(proxy), 2_000);
        assert.isFalse(isRunning(proxy), "the launcher was left running");
      }).pipe(Effect.scoped),
    );
  },
);
