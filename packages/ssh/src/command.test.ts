import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SshAuthUrlOpener } from "./auth.ts";
import { parseSshResolveOutput, remoteStateKey, runSshCommand } from "./command.ts";
import { SshCommandError } from "./errors.ts";

const encoder = new TextEncoder();

const makeHangingSshProcess = (approvalUrl: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.never,
    stderr: Stream.concat(
      Stream.make(
        encoder.encode("# Tailscale SSH requires an additional check.\n"),
        encoder.encode(`# To authenticate, visit: ${approvalUrl.slice(0, 28)}`),
        encoder.encode(`${approvalUrl.slice(28)}\n`),
      ),
      Stream.never,
    ),
    all: Stream.empty,
    exitCode: Effect.never,
    exitStatus: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

const makeFailedProcess = (input: { readonly stdout: string; readonly stderr?: string }) => {
  const stdoutStream = Stream.make(encoder.encode(input.stdout));
  const stderrStream = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: stderrStream,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

describe("ssh command", () => {
  it.effect("parses resolved ssh config output into a target", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseSshResolveOutput(
          "devbox",
          ["hostname devbox.example.com", "user julius", "port 2222", ""].join("\n"),
        ),
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
      );
    }),
  );

  it.effect("passes an option-shaped alias to ssh as the destination", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) spawned.push(command.args.map(String));
      return Effect.succeed(makeFailedProcess({ stdout: "", stderr: "bad hostname\n" }));
    });
    return runSshCommand(
      { alias: "-oProxyCommand=false", hostname: "devbox", username: null, port: null },
      { remoteCommandArgs: ["sh", "-s"] },
    ).pipe(
      Effect.flip,
      Effect.map(() => {
        assert.deepEqual(spawned[0]?.slice(-4), ["--", "-oProxyCommand=false", "sh", "-s"]);
      }),
      Effect.provide(
        Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  // Remote servers store state under this key, so it must not change across releases.
  it.effect("derives a stable remote state key", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* remoteStateKey({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        }),
        "711bc738002d72fd",
      );
      assert.equal(
        yield* remoteStateKey({
          alias: "fixture",
          hostname: "fixture",
          username: null,
          port: null,
        }),
        "326264c4f08c8a0c",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("redacts credentials from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"credential":"pairing-secret"}\n' })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, '{"credential":"[redacted]"}');
        assert.equal(result.failure.stdout, '{"credential":"[redacted]"}\n');
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("keeps redacted output the command emitted before timing out", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.concat(
            Stream.make(encoder.encode('PROGRESS: extracting\n{"credential":"pairing-secret"}\n')),
            Stream.never,
          ),
          stderr: Stream.concat(
            Stream.make(encoder.encode("REMOTE: waiting for archive extraction\n")),
            Stream.never,
          ),
          all: Stream.empty,
          exitCode: Effect.never,
          exitStatus: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fiber = yield* runSshCommand(
        { alias: "devbox", hostname: "devbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"], timeoutMs: 1_000, keepErrorOutputTail: true },
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);

      assert.instanceOf(failure, SshCommandError);
      assert.equal(failure.exitCode, null);
      assert.equal(failure.stdout, 'PROGRESS: extracting\n{"credential":"[redacted]"}\n');
      assert.equal(failure.stderr, "REMOTE: waiting for archive extraction\n");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner)));
  });

  it.effect("surfaces a Tailscale SSH check-mode approval link while ssh is still waiting", () => {
    const approvalUrl = "https://login.tailscale.com/a/abc123example";
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeHangingSshProcess(approvalUrl)),
    );

    return Effect.gen(function* () {
      const failure = yield* runSshCommand(
        { alias: "tsbox", hostname: "tsbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"], timeoutMs: 1_000 },
      ).pipe(Effect.flip);

      assert.instanceOf(failure, SshCommandError);
      assert.include(failure.message, approvalUrl);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect("opens a trusted Tailscale SSH check-mode link and keeps waiting for approval", () => {
    const approvalUrl = "https://login.tailscale.com/a/abc123example";
    const opened: Array<string> = [];
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeHangingSshProcess(approvalUrl)),
    );

    const openerCalled = Deferred.makeUnsafe<void>();

    return Effect.gen(function* () {
      const fiber = yield* runSshCommand(
        { alias: "tsbox", hostname: "tsbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"], timeoutMs: 1_000 },
      ).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(openerCalled);

      assert.deepEqual(opened, [approvalUrl]);
      assert.isUndefined(fiber.pollUnsafe());

      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);

      assert.instanceOf(failure, SshCommandError);
      assert.include(failure.message, "SSH command timed out after 1000ms.");
      assert.include(failure.message, approvalUrl);
    }).pipe(
      Effect.provideService(SshAuthUrlOpener, {
        open: (url) =>
          Effect.sync(() => {
            opened.push(url);
            return true;
          }).pipe(Effect.tap(() => Deferred.succeed(openerCalled, undefined))),
      }),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect("keeps a later SSH failure after a Tailscale check-mode approval banner", () => {
    const approvalUrl = "https://login.tailscale.com/a/abc123example";
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeFailedProcess({
          stdout: "",
          stderr: `# Tailscale SSH requires an additional check.\n# To authenticate, visit: ${approvalUrl}\nno space left on device\n`,
        }),
      ),
    );

    return Effect.gen(function* () {
      const failure = yield* runSshCommand(
        { alias: "tsbox", hostname: "tsbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"] },
      ).pipe(Effect.flip);

      assert.instanceOf(failure, SshCommandError);
      assert.include(failure.message, "no space left on device");
      assert.include(failure.message, approvalUrl);
    }).pipe(
      Effect.provideService(SshAuthUrlOpener, {
        open: () => Effect.succeed(true),
      }),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect("ignores SSH stderr links that are not Tailscale check-mode approvals", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeHangingSshProcess("https://evil.example/a/abc123example")),
    );

    return Effect.gen(function* () {
      const fiber = yield* runSshCommand(
        { alias: "tsbox", hostname: "tsbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"], timeoutMs: 1_000 },
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);

      assert.instanceOf(failure, SshCommandError);
      assert.equal(failure.message, "SSH command timed out after 1000ms.");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });
});
