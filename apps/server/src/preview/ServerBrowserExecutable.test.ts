import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import { TestClock } from "effect/testing";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as ServerBrowserExecutable from "./ServerBrowserExecutable.ts";

const HOME = "/Users/operator";
const SHELL = "/t3/tools/chrome-headless-shell/158/chrome-headless-shell";
const FOR_TESTING = "/t3/tools/chrome-for-testing/158/Google Chrome for Testing";

/** A host whose installed Chrome answers `--version` with `stdout`, or has none when it is null. */
const installedChrome = (stdout: string | null) =>
  ChildProcessSpawner.make((command) => {
    const { command: name } = command as unknown as { readonly command: string };
    if (stdout === null) {
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: name,
        }),
      );
    }
    const bytes = new TextEncoder().encode(stdout);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(bytes),
        stderr: Stream.empty,
        all: Stream.make(bytes),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });

const select = (
  platform: NodeJS.Platform,
  chrome: string | null,
  chromeForTesting: PreviewBrowser.PreviewBrowser["Service"]["chromeForTesting"],
  { persistent = false }: { readonly persistent?: boolean } = {},
) => {
  const asked: Array<string> = [];
  const shellWaits: Array<number> = [];
  const track =
    (name: string) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        asked.push(name);
        return effect;
      });
  return ServerBrowserExecutable.select(platform, { persistent }, HOME).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, installedChrome(chrome)),
    Effect.provideService(
      PreviewBrowser.PreviewBrowser,
      PreviewBrowser.PreviewBrowser.of({
        executable: track("shell")(Effect.succeed(SHELL)),
        executableWithin: (wait) =>
          track("shell")(
            Effect.sync(() => {
              shellWaits.push(Duration.toMillis(Duration.fromInputUnsafe(wait)));
              return SHELL;
            }),
          ),
        installed: Effect.succeedSome(SHELL),
        chromeForTesting: track("chrome-for-testing")(chromeForTesting),
      }),
    ),
    Effect.result,
    Effect.map((result) => ({ result, asked, shellWaits })),
  );
};

const STALE_CHROME = "Google Chrome 158.0.8127.37 \n";

describe("ServerBrowserExecutable.select", () => {
  it.effect("prefers installed Chrome at the pinned version and installs nothing", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* select(
        "darwin",
        `Google Chrome ${PreviewBrowser.VERSION} \n`,
        Effect.succeed(FOR_TESTING),
      );
      expect(result).toMatchObject({
        _tag: "Success",
        success: { engine: "installed-chrome", version: PreviewBrowser.VERSION },
      });
      expect(asked).toEqual([]);
    }),
  );

  it.effect("uses T3's Chrome for Testing on a Mac whose Chrome is older than the pin", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* select("darwin", STALE_CHROME, Effect.succeed(FOR_TESTING));
      expect(result).toMatchObject({
        _tag: "Success",
        success: {
          path: FOR_TESTING,
          version: PreviewBrowser.VERSION,
          engine: "chrome-for-testing",
        },
      });
      expect(asked).toEqual(["chrome-for-testing"]);
    }),
  );

  it.effect("reports an install in progress instead of opening the shell", () =>
    Effect.gen(function* () {
      const installing = new PreviewBrowser.PreviewBrowserInstallingError({
        downloadedBytes: 1,
        totalBytes: 2,
        unpacking: false,
      });
      const { result, asked } = yield* select("darwin", null, Effect.fail(installing));
      expect(result).toMatchObject({ _tag: "Failure", failure: installing });
      expect(asked).toEqual(["chrome-for-testing"]);
    }),
  );

  it.effect(
    "falls back to the shell for a shared context when Chrome for Testing failed to install",
    () =>
      Effect.gen(function* () {
        const { result, asked } = yield* select(
          "darwin",
          null,
          Effect.fail(new PreviewBrowser.PreviewBrowserInstallError({ detail: "offline" })),
        );
        expect(result).toMatchObject({
          _tag: "Success",
          success: { path: SHELL, engine: "shell" },
        });
        expect(asked).toEqual(["chrome-for-testing", "shell"]);
      }),
  );

  it.effect(
    "surfaces a failed Chrome for Testing install to a persistent profile instead of opening the shell",
    () =>
      Effect.gen(function* () {
        const failed = new PreviewBrowser.PreviewBrowserInstallError({ detail: "offline" });
        const { result, asked } = yield* select("darwin", null, Effect.fail(failed), {
          persistent: true,
        });
        expect(result).toMatchObject({ _tag: "Failure", failure: failed });
        expect(asked).toEqual(["chrome-for-testing"]);
      }),
  );

  it.effect(
    "gives the shell only what is left of one wait after Chrome for Testing failed late",
    () =>
      Effect.gen(function* () {
        const failedLate = Effect.sleep("40 seconds").pipe(
          Effect.andThen(
            Effect.fail(new PreviewBrowser.PreviewBrowserInstallError({ detail: "offline" })),
          ),
        );
        const fiber = yield* select("darwin", null, failedLate).pipe(Effect.forkChild);
        yield* TestClock.adjust("40 seconds");
        const { result, shellWaits } = yield* Fiber.join(fiber);
        expect(result).toMatchObject({ _tag: "Success", success: { engine: "shell" } });
        expect(shellWaits).toEqual([5_000]);
      }),
  );

  it.effect("keeps Linux without Google Chrome on the shell", () =>
    Effect.gen(function* () {
      const { result } = yield* select(
        "linux",
        null,
        Effect.fail(
          new PreviewBrowser.PreviewBrowserUnsupportedError({ platform: "linux", arch: "x64" }),
        ),
      );
      expect(result).toMatchObject({ _tag: "Success", success: { path: SHELL, engine: "shell" } });
    }),
  );
});
