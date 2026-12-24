import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { EmpryoSettings } from "../settings.ts";
import { checkEmpryoProviderStatus } from "./status.ts";

const settings = Schema.decodeSync(EmpryoSettings)({ enabled: true });

const check = (outputs: Record<string, string>) => {
  const invoked: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
    invoked.push(args);
    const exitCode = ChildProcessSpawner.ExitCode(outputs[args] === undefined ? 1 : 0);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_201),
        exitCode: Effect.succeed(exitCode),
        exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.succeed(new TextEncoder().encode(outputs[args] ?? "")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return checkEmpryoProviderStatus(settings, {}).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.map((snapshot) => ({ snapshot, invoked })),
  );
};

const providers = (ready: boolean) =>
  JSON.stringify({
    defaultModel: ready ? "local/large" : null,
    providers: [{ id: "local", name: "Local", ready, custom: true }],
  });

describe("Empryo status", () => {
  it.effect("lists models without opening an ACP session", () =>
    Effect.gen(function* () {
      const { snapshot, invoked } = yield* check({
        "--version": "empryo 4.2.2",
        "--list-providers --json": providers(true),
        "--list-models --json": JSON.stringify({
          providers: [
            { id: "local", name: "Local", models: [{ id: "local/large", name: "Large" }] },
          ],
        }),
      });
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.version, "4.2.2");
      assert.deepEqual(
        snapshot.models.map(({ slug, name }) => [slug, name]),
        [
          ["default", "Default (Large)"],
          ["local/large", "Large"],
        ],
      );
      assert.notInclude(invoked, "acp");
    }),
  );

  it.effect("asks for a sign-in when no provider is ready", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": "empryo 4.2.2",
        "--list-providers --json": providers(false),
      });
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.auth.status, "unauthenticated");
    }),
  );
});
