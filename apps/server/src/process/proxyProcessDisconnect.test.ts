// oxlint-disable effecttsgo/node-builtin-import -- real processes stand in for the server and its commands.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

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

// The command reports on a FIFO it holds open: a line once it is ready, and end of file once every
// process holding the write end has exited.
const reportChannel = Effect.fn("reportChannel")(function* () {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-proxy-disconnect-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );
  const path = NodePath.join(directory, "report");
  NodeChildProcess.execFileSync("mkfifo", [path]);
  const firstLine = yield* Deferred.make<string>();
  const ended = yield* Deferred.make<string>();
  const stream = NodeFS.createReadStream(path, { encoding: "utf8" });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      // With no writer the read's open never returns, so give it one before letting go.
      try {
        NodeFS.closeSync(
          NodeFS.openSync(path, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
        );
      } catch {}
      stream.destroy();
    }),
  );
  let text = "";
  stream.on("data", (chunk) => {
    text += chunk;
    const newline = text.indexOf("\n");
    if (newline !== -1) Deferred.doneUnsafe(firstLine, Exit.succeed(text.slice(0, newline)));
  });
  stream.on("end", () => Deferred.doneUnsafe(ended, Exit.succeed(text)));
  return { path, firstLine: Deferred.await(firstLine), ended: Deferred.await(ended) };
});

// Starts the stand-in server; it and everything it started are killed when the test ends.
// The launcher inherits the server's stdin and its commands do not, so with a FIFO there,
// `launcherExited` completes once both the server and the launcher are gone.
const launch = Effect.fn("launch")(function* (command: ReadonlyArray<string>) {
  const lifeline = yield* reportChannel();
  const started = yield* Deferred.make<{ proxy: number; command: number }>();
  // Owned before it reports its pids, so a test that stops early still kills it. The launcher then
  // stops the command, as it does whenever the server dies.
  const server = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const stdin = await NodeFS.promises.open(lifeline.path, "w");
      try {
        const child = NodeChildProcess.spawn(
          process.execPath,
          ["--input-type=module", "-e", serverScript],
          {
            // The script's imports resolve from here, wherever the test runner was started.
            cwd: import.meta.dirname,
            env: { ...process.env, COMMAND: JSON.stringify(command) },
            stdio: [stdin.fd, "pipe", "inherit"],
          },
        );
        let output = "";
        child.once("error", (error) => Deferred.doneUnsafe(started, Exit.die(error)));
        child.stdout!.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const newline = output.indexOf("\n");
          if (newline !== -1) {
            Deferred.doneUnsafe(started, Exit.succeed(JSON.parse(output.slice(0, newline))));
          }
        });
        child.once("exit", () =>
          Deferred.doneUnsafe(started, Exit.die(new Error(`the server exited early: ${output}`))),
        );
        return child;
      } finally {
        await stdin.close();
      }
    }),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );
  const pids = yield* Deferred.await(started);
  yield* killOnExit(pids.proxy, pids.command);
  return { server, launcherExited: lifeline.ended };
});

const killOnExit = (...pids: ReadonlyArray<number>) =>
  Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }),
  );

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "process launcher when the server dies",
  () => {
    // Agents stop their own shell commands on SIGTERM; a SIGKILL would orphan them.
    it.live("asks commands to stop before killing them", () =>
      Effect.gen(function* () {
        const report = yield* reportChannel();
        const { server, launcherExited } = yield* launch([
          process.execPath,
          "-e",
          `const fs = require("node:fs"); const fd = fs.openSync(${JSON.stringify(report.path)}, "w"); process.on("SIGTERM", () => { fs.writeSync(fd, "termed\\n"); process.exit(0); }); fs.writeSync(fd, "ready\\n"); setInterval(() => {}, 1000);`,
        ]);
        assert.strictEqual(yield* report.firstLine, "ready");

        server.kill("SIGKILL");

        assert.strictEqual(
          yield* report.ended,
          "ready\ntermed\n",
          "the command was not asked to stop",
        );
        yield* launcherExited;
      }).pipe(Effect.scoped),
    );

    // A process group outlives its leader, so the group is killed even after the command exits.
    it.live("kills a group member that ignores SIGTERM once the grace period is over", () =>
      Effect.gen(function* () {
        const report = yield* reportChannel();
        // Only the member keeps the FIFO open, and reports its pid once it ignores SIGTERM.
        const { server, launcherExited } = yield* launch([
          "sh",
          "-c",
          `exec 3>"$1"; (trap "" TERM; sh -c 'echo $PPID' >&3; exec sleep 1000) & exec 3>&-; wait`,
          "sh",
          report.path,
        ]);
        yield* killOnExit(Number(yield* report.firstLine));

        server.kill("SIGKILL");

        yield* report.ended;
        yield* launcherExited;
      }).pipe(Effect.scoped),
    );
  },
);
