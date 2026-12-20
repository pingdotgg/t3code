// oxlint-disable effecttsgo/node-builtin-import -- opens real file descriptors and spawns a child with an inherited pipe to hand to the bootstrap reader
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { readBootstrapEnvelope } from "./bootstrap.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const closeIfOpen = (fd: number) => {
  try {
    NodeFS.closeSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
  }
};

// Windows auto-closes the inherited fd; POSIX reopens it, leaving the original for the test to close.
const openBootstrapInputFd = (filePath: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.openSync(filePath, "r")),
    (fd) => (windowsHost ? Effect.void : Effect.sync(() => closeIfOpen(fd))),
  );

const TestEnvelopeSchema = Schema.Struct({ mode: Schema.String });
const encodeTestEnvelopeSchema = Schema.encodeEffect(Schema.fromJsonString(TestEnvelopeSchema));

it.layer(NodeServices.layer)("readBootstrapEnvelope", (it) => {
  it.effect("reads a bootstrap envelope from a provided fd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* fs.makeTempFileScoped({ prefix: "t3-bootstrap-", suffix: ".ndjson" });

      yield* fs.writeFileString(
        filePath,
        `${yield* encodeTestEnvelopeSchema({ mode: "desktop" })}\n`,
      );

      const fd = yield* openBootstrapInputFd(filePath);

      const payload = yield* readBootstrapEnvelope(TestEnvelopeSchema, fd, { timeoutMs: 100 });
      assert.deepEqual(payload, {
        mode: "desktop",
      });
    }),
  );
});

// Real inherited pipe: an fs read would hold a threadpool thread and keep the process alive.
it.live("times out and lets the process exit while the bootstrap pipe stays open", () =>
  Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import * as Effect from "effect/Effect";
           import * as Schema from "effect/Schema";
           import { readBootstrapEnvelope } from "./src/bootstrap.ts";
           const exit = await Effect.runPromiseExit(
             readBootstrapEnvelope(Schema.String, 3, { timeoutMs: 50 }).pipe(Effect.flip),
           );
           console.log(exit._tag === "Success" ? exit.value._tag : "unexpected success");`,
          ],
          { cwd: `${import.meta.dirname}/..`, stdio: ["ignore", "pipe", "inherit", "pipe"] },
        ),
      ),
      (proc) =>
        Effect.sync(() => {
          proc.stdio[3]?.destroy();
          proc.kill();
        }),
    );
    let stdout = "";
    child.stdout?.on("data", (chunk) => (stdout += chunk));
    const code = yield* Effect.callback<number | null>((resume) => {
      child.once("exit", (exitCode) => resume(Effect.succeed(exitCode)));
    });

    assert.equal(stdout.trim(), "BootstrapEnvelopeTimeoutError");
    assert.equal(code, 0);
  }),
);
