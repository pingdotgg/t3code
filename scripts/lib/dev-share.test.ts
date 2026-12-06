import { assert, describe, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { type DevShareError, DevServePortTakenError, shareDevServer } from "./dev-share.ts";

const TAILNET_STATUS = JSON.stringify({ Self: { DNSName: "host.example.ts.net." } });

interface CallResult {
  readonly exitCode: number;
  readonly stderr?: string;
}

const encode = (value: string) => Stream.make(new TextEncoder().encode(value));

const serveStatusWithRoot = (webPort: number, proxy: string) =>
  JSON.stringify({
    Web: { [`host.example.ts.net:${String(webPort)}`]: { Handlers: { "/": { Proxy: proxy } } } },
  });

const spawnerLayer = (input: {
  readonly off?: CallResult;
  readonly serve?: CallResult;
  readonly serveStatus?: CallResult & { readonly stdout?: string };
  readonly liveLoopbackPorts?: ReadonlyArray<number>;
  readonly calls?: Array<ReadonlyArray<string>>;
}) => {
  const live = new Set(input.liveLoopbackPorts ?? []);
  const unused = Effect.die("unused in dev-share tests");
  const net = Layer.succeed(NetService.NetService, {
    hasListenerOnHost: (port: number) => Effect.succeed(live.has(port)),
    canListenOnHost: () => unused,
    probeListenOnHost: () => unused,
    isPortAvailableOnLoopback: () => unused,
    reserveLoopbackPort: () => unused,
    findAvailablePort: () => unused,
  });
  const spawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const args = "args" in command ? (command.args as ReadonlyArray<string>) : [];
      input.calls?.push(args);
      const isServeStatus = args[0] === "serve" && args.includes("status");
      const result: CallResult & { readonly stdout?: string } = isServeStatus
        ? (input.serveStatus ?? { exitCode: 0, stdout: "{}" })
        : args.includes("status")
          ? { exitCode: 0, stdout: TAILNET_STATUS }
          : args.includes("off")
            ? (input.off ?? { exitCode: 0 })
            : (input.serve ?? { exitCode: 0 });

      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(result.exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: result.stdout !== undefined ? encode(result.stdout) : Stream.empty,
          stderr: result.stderr ? encode(result.stderr) : Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );
  return Layer.merge(spawner, net);
};

describe("shareDevServer", () => {
  // Vite binds 127.0.0.1; a `localhost` target could reach another account's ::1 listener.
  it.effect("proxies to the numeric loopback Vite binds, not the localhost name", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      yield* shareDevServer({ webPort: 5788 }).pipe(
        Effect.provide(spawnerLayer({ off: { exitCode: 0 }, calls })),
      );

      const serveCall = calls.find((args) => args.includes("--bg"));
      assert.deepEqual(serveCall, ["serve", "--bg", "--https=5788", "http://127.0.0.1:5788"]);
    }),
  );

  it.effect("leaves a mapping that another running server holds alone", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const error: DevShareError = yield* shareDevServer({ webPort: 5788 }).pipe(
        Effect.provide(
          spawnerLayer({
            serveStatus: {
              exitCode: 0,
              stdout: serveStatusWithRoot(5788, "http://127.0.0.1:9555"),
            },
            liveLoopbackPorts: [9555],
            calls,
          }),
        ),
        Effect.flip,
      );

      assert.instanceOf(error, DevServePortTakenError);
      assert.isUndefined(calls.find((args) => args.includes("off") || args.includes("--bg")));
    }),
  );
});
