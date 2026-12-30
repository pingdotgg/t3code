// oxlint-disable effecttsgo/node-builtin-import -- spawns a real child process on Windows to verify native PEB reads.
import * as NodeChildProcess from "node:child_process";

import { assert, it } from "@effect/vitest";
import * as HostProcess from "@dume/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as WindowsProcessEnvironment from "./windowsProcessEnvironment.ts";

const nativeHost =
  HostProcess.Platform.defaultValue() === "win32" &&
  ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

it.live.skipIf(!nativeHost)("reads process environments through FFI without PowerShell", () =>
  Effect.gen(function* () {
    const marker = "dume-peb-native-test-marker";
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], {
          stdio: "ignore",
          env: {
            ...process.env,
            DUME_AGENT_THREAD_ID: "thread-native-ffi-1",
            DUME_EMPTY_TEST_VAR: "",
            DUME_SECOND_TEST_VAR: "second",
          },
        }),
      ),
      (proc) => Effect.sync(() => proc.kill()),
    );
    const pid = child.pid!;
    const runner = {
      run: () => Effect.die(new Error("native FFI is available; PowerShell must not run")),
    };

    const found = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      process.env,
      [pid, process.pid, 999_999_999],
      "dume_agent_thread_id",
      "DUME_SECOND_TEST_VAR",
    );
    const childRow = found?.get(pid);
    assert.strictEqual(childRow?.parentPid, process.pid);
    assert.strictEqual(childRow?.value, "thread-native-ffi-1");
    assert.strictEqual(childRow?.secondValue, "second");
    assert.include(childRow?.commandLine, marker);
    assert.isFalse(found?.has(999_999_999));

    const empty = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      process.env,
      [pid],
      "DUME_EMPTY_TEST_VAR",
    );
    assert.strictEqual(empty?.get(pid)?.value, "");
  }).pipe(Effect.scoped),
);
