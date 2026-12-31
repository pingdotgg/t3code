// oxlint-disable effecttsgo/node-builtin-import -- exercise the inherited stdin and file descriptors in a real Node process
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { readBootstrapEnvelope } from "./bootstrap.ts";
import { assertSome } from "@effect/vitest/utils";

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
      assertSome(payload, {
        mode: "desktop",
      });
    }),
  );
});

it("reads the WSL bootstrap from nonblocking stdin while the writer is still open", async () => {
  const script = `
    import { once } from "node:events";
    import { Effect, Option, Schema } from "effect";
    import { readBootstrapEnvelope } from "./bootstrap.ts";

    await once(process.stdin, "readable");
    const envelope = await Effect.runPromise(readBootstrapEnvelope(Schema.Struct({ mode: Schema.String }), 0));
    process.stdout.write(Option.getOrThrow(envelope).mode);
  `;
  const mode = await new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: import.meta.dirname },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.write('{"mode":"desktop"}\n');
  });
  expect(mode).toBe("desktop");
});
