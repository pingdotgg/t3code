// oxlint-disable effecttsgo/node-builtin-import -- the skip probe checks the sidecar path before an Effect runtime exists.
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as SidecarPtyAdapter from "./SidecarPtyAdapter.ts";

// Integration test against a real ptylib sidecar binary; skipped unless
// T3_PTY_SIDECAR points at one.
const sidecarPath = process.env["T3_PTY_SIDECAR"];
const hasSidecar = sidecarPath !== undefined && NodeFS.existsSync(sidecarPath);

const spawnInput = (args: Array<string>): PtyAdapter.PtySpawnInput => ({
  shell: "/bin/bash",
  args,
  cwd: "/tmp",
  cols: 80,
  rows: 24,
  env: { PATH: "/usr/bin:/bin", TERM: "xterm", HOME: "/tmp" } as NodeJS.ProcessEnv,
});

if (hasSidecar) {
  it.effect("round-trips terminal IO through the sidecar", () =>
    Effect.gen(function* () {
      const process = yield* Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        return yield* adapter.spawn(spawnInput([]));
      }).pipe(Effect.provide(SidecarPtyAdapter.layer));
      assert.isTrue(process.pid > 0);

      let output = "";
      let resolveOutput!: () => void;
      const outputSeen = new Promise<void>((resolve) => {
        resolveOutput = resolve;
      });
      process.onData((data) => {
        output += data;
        if (output.includes("sidecar-42")) resolveOutput();
      });
      process.write("echo sidecar-$((20+22))\n");
      yield* Effect.promise(() => outputSeen);
      assert.include(output, "sidecar-42");
      process.kill();
    }),
  );

  it.effect("reports the exit code of a finished shell", () =>
    Effect.gen(function* () {
      const process = yield* Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        return yield* adapter.spawn(spawnInput(["-c", "exit 42"]));
      }).pipe(Effect.provide(SidecarPtyAdapter.layer));
      const event = yield* Effect.promise(
        () => new Promise<PtyAdapter.PtyExitEvent>((resolve) => process.onExit(resolve)),
      );
      assert.strictEqual(event.exitCode, 42);
    }),
  );
} else {
  it("skips without a sidecar binary", () => {
    assert.isTrue(true);
  });
}
