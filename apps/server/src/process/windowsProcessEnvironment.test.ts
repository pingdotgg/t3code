// oxlint-disable effecttsgo/node-builtin-import -- spawns a real child process on Windows to verify native PEB reads.
import * as NodeChildProcess from "node:child_process";

import { assert, it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as ProcessRunner from "../processRunner.ts";
import * as WindowsProcessEnvironment from "./windowsProcessEnvironment.ts";

const makeRunner = (
  onRun: (input: ProcessRunner.ProcessRunInput) => ProcessRunner.ProcessRunOutput,
): ProcessRunner.ProcessRunner["Service"] => ({
  run: (input) => Effect.sync(() => onRun(input)),
});

effectIt.effect("returns an empty map for an empty PID list without spawning", () =>
  Effect.gen(function* () {
    let calls = 0;
    const runner = makeRunner(() => {
      calls += 1;
      throw new Error("should not spawn");
    });
    const result = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      {},
      [],
      "T3CODE_AGENT_THREAD_ID",
    );
    assert.deepEqual(result, new Map());
    assert.strictEqual(calls, 0);
  }),
);

effectIt.effect("uses the Query context override when provided", () =>
  Effect.gen(function* () {
    let calls = 0;
    const runner = makeRunner(() => {
      calls += 1;
      throw new Error("should not spawn");
    });
    const expected = new Map<number, WindowsProcessEnvironment.WindowsProcessEnvironment>([
      [42, { parentPid: 1, value: "thread-override", commandLine: "node app.js" }],
    ]);
    const result = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      {},
      [42],
      "T3CODE_AGENT_THREAD_ID",
    ).pipe(Effect.provideService(WindowsProcessEnvironment.Query, () => Effect.succeed(expected)));
    assert.deepEqual(result, expected);
    assert.strictEqual(calls, 0);
  }),
);

effectIt.effect("falls back to PowerShell output parsing when native FFI is skipped", () =>
  Effect.gen(function* () {
    const okRunner = makeRunner(() => ({
      stdout: "101\t10\t1\tthread-1\tnode server.js\r\n102\t10\t0\t\tnginx\r\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }));
    const ok = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      okRunner,
      {},
      [101, 102],
      "T3CODE_AGENT_THREAD_ID",
    ).pipe(Effect.provideService(HostProcess.Architecture, "ia32"));
    assert.deepEqual(
      ok,
      new Map([
        [101, { parentPid: 10, value: "thread-1", commandLine: "node server.js" }],
        [102, { parentPid: 10, value: null, commandLine: "nginx" }],
      ]),
    );

    const failRunner = makeRunner(() => ({
      stdout: "",
      stderr: "failed",
      code: ChildProcessSpawner.ExitCode(1),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }));
    const failed = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      failRunner,
      {},
      [101],
      "T3CODE_AGENT_THREAD_ID",
    ).pipe(Effect.provideService(HostProcess.Architecture, "ia32"));
    assert.isNull(failed);
  }),
);

effectIt.effect(
  "reads Windows process environments natively via FFI without spawning PowerShell",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      if (platform !== "win32" || (arch !== "x64" && arch !== "arm64")) return;

      const marker = "t3-peb-native-test-marker";
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], {
            stdio: "ignore",
            env: {
              ...process.env,
              T3CODE_AGENT_THREAD_ID: "thread-native-ffi-1",
              T3CODE_EMPTY_TEST_VAR: "",
            },
          }),
        ),
        (proc) =>
          Effect.sync(() => {
            proc.kill();
          }),
      );
      assert.isDefined(child.pid);
      let spawnCalls = 0;
      const runner = makeRunner(() => {
        spawnCalls += 1;
        throw new Error("should not spawn PowerShell when native FFI is available");
      });

      const found = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
        runner,
        process.env,
        [child.pid!, process.pid, 999_999_999],
        "t3code_agent_thread_id",
      );
      assert.strictEqual(spawnCalls, 0);
      assert.isNotNull(found);

      const childRow = found!.get(child.pid!);
      assert.isDefined(childRow);
      assert.strictEqual(childRow!.parentPid, process.pid);
      assert.strictEqual(childRow!.value, "thread-native-ffi-1");
      assert.include(childRow!.commandLine, marker);

      const selfRow = found!.get(process.pid);
      assert.isDefined(selfRow);
      assert.isNull(selfRow!.value);
      assert.isAtLeast(selfRow!.parentPid, 0);

      assert.isUndefined(found!.get(999_999_999));

      const emptyFound = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
        runner,
        process.env,
        [child.pid!],
        "T3CODE_EMPTY_TEST_VAR",
      );
      assert.strictEqual(emptyFound?.get(child.pid!)?.value, "");
      assert.strictEqual(spawnCalls, 0);
    }).pipe(Effect.scoped),
);
