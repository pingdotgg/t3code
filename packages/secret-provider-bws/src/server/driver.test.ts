import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { driver, listBwsSecretMetadata, verifyBwsSecretKey } from "./driver.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const api = { id: "api-id", key: "API_KEY", note: "Billing integration", projectId };
const other = { id: "other-id", key: "OTHER", note: "", projectId };
const fixture = [
  { ...api, value: "test-api-value", unexpected: "discarded" },
  { ...other, value: " second test value " },
];

function fakeBws({ rows = fixture, code = 0 } = {}) {
  const invocations: Array<readonly [string, ReadonlyArray<string>]> = [];
  const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(code));
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        assert.isTrue(ChildProcess.isStandardCommand(command));
        if (ChildProcess.isStandardCommand(command))
          invocations.push([command.command, command.args.map(String)]);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(JSON.stringify(rows))),
          stderr: Stream.make(new TextEncoder().encode("never expose CLI diagnostics")),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );
  return { layer, invocations };
}

it.effect("lists only metadata, searching names and notes case-insensitively", () => {
  const fake = fakeBws();
  return Effect.gen(function* () {
    const config = { projectId, binaryPath: "/tools/bws" };
    assert.deepStrictEqual(yield* listBwsSecretMetadata(config, "billING"), [api]);
    assert.deepStrictEqual(yield* listBwsSecretMetadata(config, "oTh"), [other]);
    assert.deepStrictEqual(fake.invocations[0], [
      "/tools/bws",
      ["secret", "list", projectId, "--output", "json"],
    ]);
  }).pipe(Effect.provide(fake.layer));
});

it.effect("verifies exact key names and returns metadata only", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* verifyBwsSecretKey("API_KEY"), {
      exists: true,
      key: "API_KEY",
      reference: "bws://API_KEY",
      note: api.note,
    });
    assert.deepStrictEqual(yield* verifyBwsSecretKey("api_key"), {
      exists: false,
      key: "api_key",
      reference: "bws://api_key",
    });
  }).pipe(Effect.provide(fakeBws().layer)),
);

it.effect("resolves a batch in input order and refuses ambiguous names", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      yield* driver.read({}, ["bws://OTHER", "bws://API_KEY", "bws://MISSING", "op://OTHER"]),
      [" second test value ", undefined, undefined, undefined],
    );
  }).pipe(Effect.provide(fakeBws({ rows: [...fixture, { ...fixture[0]!, id: "dup-id" }] }).layer)),
);

it.effect("reports CLI failure without exposing output or treating it as a missing key", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(verifyBwsSecretKey("API_KEY"));
    assert.notInclude(JSON.stringify(error), fixture[0]!.value);
    assert.notInclude(JSON.stringify(error), "never expose CLI diagnostics");
  }).pipe(Effect.provide(fakeBws({ code: 1 }).layer)),
);
