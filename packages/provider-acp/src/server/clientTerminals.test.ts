import * as NodeNet from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  makeAcpClientTerminals,
  resolveEmbeddedTerminalContent,
  type AcpClientTerminals,
} from "./clientTerminals.ts";

const withTerminals = <A, E>(use: (terminals: AcpClientTerminals) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const terminals = yield* makeAcpClientTerminals({
      defaultCwd: process.cwd(),
    });
    return yield* use(terminals).pipe(Effect.ensuring(terminals.disposeAll));
  }).pipe(Effect.provide(NodeServices.layer));

describe("AcpClientTerminals", () => {
  it.live("runs a command, buffers output, and reports the exit status", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "console.log('hello from acp'); process.exit(3);"],
        });

        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode).toBe(3);

        const output = yield* terminals.output({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(output.output).toContain("hello from acp");
        expect(output.truncated).toBe(false);
        expect(output.exitStatus?.exitCode).toBe(3);
      }),
    ),
  );

  it.live("resolves terminal environment from the requesting ACP session", () =>
    Effect.gen(function* () {
      const inheritedEnvironment = yield* HostProcess.Environment;
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        environmentForSession: (sessionId) =>
          sessionId === "unknown"
            ? undefined
            : {
                T3_ACP_MCP_AUTHORIZATION: sessionId === "session-a" ? "token-a" : "token-b",
                T3CODE_THREAD_ID: sessionId,
              },
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      inheritedEnvironment.T3_TEST_INHERITED = "refreshed";

      for (const [sessionId, expected] of [
        ["session-a", "token-a||session-a|refreshed|T3_TEST_OVERRIDE=request"],
        ["session-b", "token-b||session-b|refreshed|T3_TEST_OVERRIDE=request"],
        ["unknown", "|||refreshed|T3_TEST_OVERRIDE=inherited"],
      ] as const) {
        const created = yield* terminals.create({
          sessionId,
          command: process.execPath,
          args: [
            "-e",
            "const env = process.env; process.stdout.write([env.T3_ACP_MCP_AUTHORIZATION ?? '', env.t3_Acp_Mcp_Endpoint ?? '', env.T3CODE_THREAD_ID ?? '', env.T3_TEST_INHERITED, ...Object.keys(env).filter((name) => name.toUpperCase() === 'T3_TEST_OVERRIDE').map((name) => name + '=' + env[name])].join('|'))",
          ],
          ...(sessionId === "unknown"
            ? {}
            : {
                env: [
                  { name: "T3_TEST_OVERRIDE", value: "first" },
                  { name: "t3_Test_Override", value: "second" },
                  { name: "T3_TEST_OVERRIDE", value: "request" },
                ],
              }),
        });
        yield* terminals.waitForExit({ sessionId, terminalId: created.terminalId });
        const output = yield* terminals.output({ sessionId, terminalId: created.terminalId });
        expect(output.output).toBe(expected);
      }
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        T3_ACP_MCP_AUTHORIZATION: "launching-thread-token",
        t3_Acp_Mcp_Endpoint: "launching-thread-endpoint",
        T3CODE_THREAD_ID: "launching-thread",
        T3_TEST_INHERITED: "kept",
        T3_TEST_OVERRIDE: "inherited",
      }),
      // Exercise Windows' case-insensitive variable names on every OS.
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("runs Devin shell source with arguments, pipes, and session fallback variables", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
        environmentForSession: () => ({ T3_ACP_MCP_NODE: "mailbox-probe" }),
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      const terminal = yield* terminals.create({
        sessionId: "devin",
        command: 'printf "%s\\n" "$T3_ACP_MCP_NODE" | tr a-z A-Z',
      });
      const exit = yield* terminals.waitForExit({ sessionId: "devin", ...terminal });
      const output = yield* terminals.output({ sessionId: "devin", ...terminal });
      expect(exit.exitCode).toBe(0);
      expect(output.output.trim()).toBe("MAILBOX-PROBE");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([{ text: "a".repeat(64) + "TAIL", limit: 16 }])(
    "truncates buffered output from the beginning at the $limit byte limit",
    ({ text, limit }) =>
      withTerminals((terminals) =>
        Effect.gen(function* () {
          const created = yield* terminals.create({
            sessionId: "session",
            command: process.execPath,
            args: ["-e", `process.stdout.write(${JSON.stringify(text)});`],
            outputByteLimit: limit,
          });
          yield* terminals.waitForExit({ sessionId: "session", terminalId: created.terminalId });

          const output = yield* terminals.output({
            sessionId: "session",
            terminalId: created.terminalId,
          });
          expect(output.truncated).toBe(true);
          expect(output.output.endsWith("TAIL")).toBe(true);
          expect(Buffer.byteLength(output.output)).toBeLessThanOrEqual(limit);
          expect(output.output).not.toContain("\uFFFD");
        }),
      ),
  );

  it.live("kills long-running commands and rejects released terminal handles", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000);"],
        });
        yield* terminals.kill({ sessionId: "session", terminalId: created.terminalId });
        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode === 0 ? null : exit.exitCode).not.toBe(0);
        // Windows has no signals: a killed process only reports an exit code.
        if (yield* HostProcess.isWindows) {
          expect(exit.signal).toBeNull();
        } else {
          expect(exit.signal).toBe("SIGTERM");
        }

        yield* terminals.release({ sessionId: "session", terminalId: created.terminalId });
        const rejected = yield* Effect.flip(
          terminals.output({ sessionId: "session", terminalId: created.terminalId }),
        );
        expect(rejected.message).toContain("unknown terminal ID");

        expect(terminals.readOutputSnapshot("session", created.terminalId)).toBeDefined();
      }),
    ),
  );

  it.effect(
    "answers wait_for_exit and freezes released snapshots when a background child holds pipes open",
    () =>
      Effect.gen(function* () {
        // Models `sh -c "setsid server & echo done"`: sh exits, the orphan inherits stdout/stderr.
        const [sendLate, lateRead, sendAfter, stdoutDrained, stderrDrained, orphanExited] =
          yield* Effect.all([
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
          ]);
        const bytes = (s: string) => new TextEncoder().encode(s);
        const hold = (done: Deferred.Deferred<void>) =>
          Stream.fromEffectDrain(
            Deferred.succeed(done, undefined).pipe(Effect.andThen(Deferred.await(orphanExited))),
          );
        const child = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(bytes("done\n")).pipe(
            Stream.concat(
              Stream.fromEffect(Deferred.await(sendLate).pipe(Effect.as(bytes("late\n")))),
            ),
            Stream.concat(
              Stream.fromEffect(
                Deferred.succeed(lateRead, undefined).pipe(
                  Effect.andThen(Deferred.await(sendAfter)),
                  Effect.as(bytes("after\n")),
                ),
              ),
            ),
            Stream.concat(hold(stdoutDrained)),
          ),
          stderr: Stream.fromEffect(Deferred.await(sendAfter).pipe(Effect.as(bytes("err\n")))).pipe(
            Stream.concat(hold(stderrDrained)),
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(child)),
          ),
        );
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(orphanExited, undefined).pipe(Effect.andThen(terminals.disposeAll)),
        );
        const terminal = yield* terminals.create({ sessionId: "session", command: "fixture" });
        const request = { sessionId: "session", ...terminal };
        const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

        yield* TestClock.adjust("1 second");
        expect(waiting.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 0, signal: null });
        const output = yield* terminals.output(request);
        expect(output.output).toBe("done\n");
        expect(output.exitStatus).toEqual({ exitCode: 0, signal: null });

        yield* Deferred.succeed(sendLate, undefined);
        yield* Deferred.await(lateRead);
        expect((yield* terminals.output(request)).output).toBe("done\nlate\n");

        yield* terminals.release(request);
        yield* Deferred.succeed(sendAfter, undefined);
        yield* Effect.all([Deferred.await(stdoutDrained), Deferred.await(stderrDrained)]);
        expect(terminals.readOutputSnapshot("session", terminal.terminalId)?.output).toBe(
          "done\nlate\n",
        );
      }),
  );

  it.live("drains a detached child writing 4 MiB after release without growing the snapshot", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const connected = yield* Deferred.make<NodeNet.Socket>();
        const completed = yield* Deferred.make<string>();
        let detachedPid: number | undefined;
        let detachedDone = false;
        let peer: NodeNet.Socket | undefined;
        const failAll = (error: Error) => {
          Deferred.doneUnsafe(connected, Exit.die(error));
          Deferred.doneUnsafe(completed, Exit.die(error));
        };
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeNet.Server>((resume) => {
            const srv = NodeNet.createServer((socket) => {
              peer = socket.setEncoding("utf8");
              let incoming = "";
              let ready = false;
              socket.on("error", failAll);
              socket.on("data", (chunk: string) => {
                incoming += chunk;
                const newline = ready ? -1 : incoming.indexOf("\n");
                if (newline !== -1) {
                  ready = true;
                  detachedPid = Number(incoming.slice(0, newline));
                  incoming = incoming.slice(newline + 1);
                  Deferred.doneUnsafe(connected, Exit.succeed(socket));
                }
              });
              socket.on("close", () => {
                const status = incoming.trim();
                detachedDone = status === "done";
                Deferred.doneUnsafe(
                  connected,
                  Exit.die(new Error(`Detached child closed before handshake: ${status}`)),
                );
                Deferred.doneUnsafe(completed, Exit.succeed(status));
              });
            });
            srv.on("error", (error) => {
              failAll(error);
              if (srv.listening) srv.close();
              resume(Effect.die(error));
            });
            srv.listen(0, "127.0.0.1", () => resume(Effect.succeed(srv)));
            return Effect.sync(() => {
              if (srv.listening) srv.close();
            });
          }),
          (srv) =>
            Effect.sync(() => {
              peer?.destroy();
              if (srv.listening) srv.close();
              if (
                !detachedDone &&
                detachedPid !== undefined &&
                Number.isInteger(detachedPid) &&
                detachedPid > 0
              ) {
                try {
                  process.kill(detachedPid, "SIGKILL");
                } catch {}
              }
            }),
        );
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const grandchild = [
          'const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1", () => s.write(process.pid + "\\n"));',
          'const fail = (e) => s.end("err:" + e.code, () => process.exit(1));',
          'process.stdout.on("error", fail); process.stderr.on("error", fail);',
          's.on("error", () => process.exit(1)); s.on("close", () => process.exit(0)); let buf = "";',
          's.setEncoding("utf8").on("data", (d) => {',
          '  buf += d; if (!buf.includes("go\\n")) return;',
          '  const chunk = Buffer.alloc(65536, "x"); let left = 64;',
          "  const write = () => { while (left > 0) { left -= 1; if (!process.stdout.write(chunk)) { process.stdout.once('drain', write); return; } }",
          '    process.stderr.write("late-err\\n", () => s.end("done", () => process.exit(0))); }; write();',
          "});",
        ].join("\n");

        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: [
            "-e",
            `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}, ${JSON.stringify(String(port))}], { detached: true, stdio: ["ignore", 1, 2], windowsHide: true });` +
              `c.on("error", (e) => process.stderr.write("spawn:" + e.code, () => process.exit(1)));` +
              `c.on("spawn", () => { c.unref(); process.stdout.write("initial\\n", () => process.exit(0)); });`,
          ],
        });
        const request = { sessionId: "session", ...created };
        expect(yield* terminals.waitForExit(request)).toEqual({ exitCode: 0, signal: null });
        expect((yield* terminals.output(request)).output).toBe("initial\n");
        const socket = yield* Deferred.await(connected);

        yield* terminals.release(request);
        socket.write("go\n");
        expect(yield* Deferred.await(completed)).toBe("done");
        const snapshot = terminals.readOutputSnapshot("session", created.terminalId);
        expect(snapshot?.truncated).toBe(false);
        expect(snapshot?.output.length).toBe("initial\n".length);
        expect(snapshot?.output).toBe("initial\n");
      }).pipe(Effect.scoped),
    ),
  );

  it.effect.each([{ deadline: "default", forceKillAfter: undefined, deadlineMillis: 5000 }])(
    "waits for the $deadline deadline before force-killing a SIGTERM-ignoring terminal",
    ({ forceKillAfter, deadlineMillis }) =>
      Effect.gen(function* () {
        const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const child = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.await(exited),
          exitStatus: Effect.map(Deferred.await(exited), (code) => ({
            _tag: "Exited",
            code,
          })),
          isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
          // Model a process that only exits when the spawner escalates after its deadline.
          kill: (options) =>
            options?.forceKillAfter === undefined
              ? Deferred.await(exited).pipe(Effect.asVoid)
              : Effect.sleep(options.forceKillAfter).pipe(
                  Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137))),
                  Effect.asVoid,
                ),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        const terminals = yield* makeAcpClientTerminals({
          defaultCwd: process.cwd(),
          ...(forceKillAfter === undefined ? {} : { forceKillAfter }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(child)),
          ),
        );
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137)).pipe(
            Effect.andThen(terminals.disposeAll),
          ),
        );
        const terminal = yield* terminals.create({
          sessionId: "session",
          command: "ignores-SIGTERM",
        });
        const request = { sessionId: "session", ...terminal };
        const killing = yield* terminals.kill(request).pipe(Effect.forkChild);
        const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

        yield* TestClock.adjust(deadlineMillis - 1);
        expect(yield* child.isRunning).toBe(true);
        expect(killing.pollUnsafe()).toBeUndefined();
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(yield* child.isRunning).toBe(false);
        yield* Fiber.join(killing);
        expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 137, signal: null });
      }),
  );

  it.live("rejects terminal handles from a different ACP session", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "owner-session",
          command: process.execPath,
          args: ["-e", "process.stdout.write('owned');"],
        });
        const foreignRequest = {
          sessionId: "foreign-session",
          terminalId: created.terminalId,
        };
        const results = yield* Effect.forEach(
          [
            terminals.output(foreignRequest),
            terminals.waitForExit(foreignRequest),
            terminals.kill(foreignRequest),
            terminals.release(foreignRequest),
          ],
          (effect) => effect.pipe(Effect.result),
          { concurrency: "unbounded" },
        );

        expect(results.every(Result.isFailure)).toBe(true);
        expect(terminals.readOutputSnapshot("foreign-session", created.terminalId)).toBeUndefined();
        expect(terminals.readOutputSnapshot("owner-session", created.terminalId)).toBeDefined();
      }),
    ),
  );
});

describe("resolveEmbeddedTerminalContent", () => {
  it("rewrites terminal content into text from the buffered snapshot", () => {
    const notification = {
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call_update" as const,
        toolCallId: "call-1",
        content: [
          { type: "content" as const, content: { type: "text" as const, text: "before" } },
          { type: "terminal" as const, terminalId: "t3-term-1" },
          { type: "terminal" as const, terminalId: "t3-term-unknown" },
        ],
      },
    };

    const resolved = resolveEmbeddedTerminalContent(notification, (sessionId, terminalId) =>
      sessionId === "session" && terminalId === "t3-term-1"
        ? { output: "compiled 3 files", truncated: false, exitStatus: undefined }
        : undefined,
    );

    expect(resolved.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "before" } },
        { type: "content", content: { type: "text", text: "compiled 3 files" } },
        { type: "content", content: { type: "text", text: "[terminal t3-term-unknown]" } },
      ],
    });
  });
});
