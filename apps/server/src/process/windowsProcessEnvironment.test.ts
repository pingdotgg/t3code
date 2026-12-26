// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spawns a native child process with an explicit marker env for Windows FFI PEB inspection.
import * as NodeChildProcess from "node:child_process";

import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as WindowsProcessEnvironment from "./windowsProcessEnvironment.ts";

const nativeHost =
  HostProcess.Platform.defaultValue() === "win32" &&
  ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

it.live.skipIf(!nativeHost)("reads process environments through FFI without PowerShell", () =>
  Effect.gen(function* () {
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
      "t3code_agent_thread_id",
    );
    const childRow = found?.get(pid);
    assert.strictEqual(childRow?.parentPid, process.pid);
    assert.strictEqual(childRow?.value, "thread-native-ffi-1");
    assert.include(childRow?.commandLine, marker);
    assert.isFalse(found?.has(999_999_999));

    const empty = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      process.env,
      [pid],
      "T3CODE_EMPTY_TEST_VAR",
    );
    assert.strictEqual(empty?.get(pid)?.value, "");
  }).pipe(Effect.scoped),
);
