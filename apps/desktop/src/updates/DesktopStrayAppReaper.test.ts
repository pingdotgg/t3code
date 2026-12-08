import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopStrayAppReaper from "./DesktopStrayAppReaper.ts";

const encoder = new TextEncoder();

type Round =
  | { readonly report: unknown; readonly exitCode?: number }
  | { readonly stdout: string; readonly exitCode?: number }
  | "hang";

const report = (matched: number, survivors: ReadonlyArray<string> = []) => ({
  report: { found: true, matched, survivors },
});

const makeReaper = (
  rounds: ReadonlyArray<Round>,
  environment: { readonly platform: NodeJS.Platform; readonly isPackaged: boolean } = {
    platform: "darwin",
    isPackaged: true,
  },
) => {
  let spawns = 0;
  const spawner = ChildProcessSpawner.make(() =>
    Effect.sync(() => {
      const round = rounds[spawns] ?? "hang";
      spawns += 1;
      const stdout =
        round === "hang"
          ? Stream.never
          : Stream.make(
              encoder.encode("stdout" in round ? round.stdout : JSON.stringify(round.report)),
            );
      const exitCode = ChildProcessSpawner.ExitCode(round === "hang" ? 0 : (round.exitCode ?? 0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(spawns),
        exitCode: round === "hang" ? Effect.never : Effect.succeed(exitCode),
        exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: `/tmp/t3-desktop-reaper-home-${process.pid}`,
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
    ...environment,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: `/tmp/t3-desktop-reaper-${process.pid}` }),
      ),
    ),
  );
  const layer = DesktopStrayAppReaper.layer.pipe(
    Layer.provide(layerEnvironment),
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  );
  return { layer, spawns: () => spawns };
};

const reap = DesktopStrayAppReaper.DesktopStrayAppReaper.use((reaper) => reaper.reap);

describe("DesktopStrayAppReaper", () => {
  it.effect.each<{
    readonly name: string;
    readonly rounds: ReadonlyArray<Round>;
    readonly outcome: DesktopStrayAppReaper.StrayAppReapOutcome;
    readonly survivors?: ReadonlyArray<string>;
  }>([
    { name: "nothing is registered", rounds: [report(0)], outcome: "clean" },
    { name: "every stray quits", rounds: [report(2)], outcome: "reaped" },
    {
      name: "a lagging stray clears on the second pass",
      rounds: [report(1, ["swift-frontend"]), report(1)],
      outcome: "reaped",
    },
    {
      name: "a stray outlives both passes",
      rounds: [report(1, ["swift-frontend"]), report(1, ["swift-frontend"])],
      outcome: "survivors",
      survivors: ["swift-frontend"],
    },
    {
      // Once a blocker was seen, a broken re-check must not let the installer hang on it.
      name: "the re-check fails after a stray was seen",
      rounds: [report(1, ["swift-frontend"]), { stdout: "" }],
      outcome: "survivors",
      survivors: ["swift-frontend"],
    },
    {
      name: "the app cannot find its own registration",
      rounds: [{ report: { found: false } }],
      outcome: "failed",
    },
    { name: "osascript exits nonzero", rounds: [{ ...report(0), exitCode: 1 }], outcome: "failed" },
    {
      name: "osascript prints garbage",
      rounds: [{ stdout: "execution error" }],
      outcome: "failed",
    },
  ])("reports $outcome when $name", ({ rounds, outcome, survivors = [] }) => {
    const reaper = makeReaper(rounds);
    return Effect.gen(function* () {
      const result = yield* reap;
      assert.equal(result.outcome, outcome);
      assert.deepEqual(result.survivors, survivors);
      assert.equal(reaper.spawns(), rounds.length);
    }).pipe(Effect.provide(reaper.layer));
  });

  it.effect("gives up on a hung osascript instead of holding the install", () => {
    const reaper = makeReaper(["hang"]);
    return Effect.gen(function* () {
      const fiber = yield* reap.pipe(Effect.forkChild);
      yield* TestClock.adjust("8 seconds");
      const result = yield* Fiber.join(fiber);
      assert.equal(result.outcome, "failed");
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), reaper.layer)));
  });

  it.effect.each([
    { platform: "linux" as const, isPackaged: true },
    { platform: "win32" as const, isPackaged: true },
    { platform: "darwin" as const, isPackaged: false },
  ])("leaves $platform installs alone (packaged: $isPackaged)", (environment) => {
    const reaper = makeReaper([report(1, ["swift-frontend"])], environment);
    return Effect.gen(function* () {
      assert.equal((yield* reap).outcome, "skipped");
      assert.equal(reaper.spawns(), 0);
    }).pipe(Effect.provide(reaper.layer));
  });
});
