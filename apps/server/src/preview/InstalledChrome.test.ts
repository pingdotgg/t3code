import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as PlatformError from "effect/PlatformError";

import * as InstalledChrome from "./InstalledChrome.ts";

const PINNED = "158.0.8127.88";

/**
 * A host whose Chrome prints `stdout` for `--version`, or has no Chrome when it is null. A list
 * answers one `--version` call per item, repeating its last.
 */
const hostWithChrome = (
  answers: string | null | ReadonlyArray<string | null> | Readonly<Record<string, string | null>>,
) => {
  const commands: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const { command: name, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    commands.push([name, ...args].join(" "));
    const stdout =
      typeof answers === "string" || answers === null
        ? answers
        : Array.isArray(answers)
          ? (answers[Math.min(commands.length - 1, answers.length - 1)] ?? null)
          : ((answers as Readonly<Record<string, string | null>>)[name] ?? null);
    if (stdout === null)
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: name,
        }),
      );
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.make(new TextEncoder().encode(stdout)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { spawner, commands };
};

const HOME = "/Users/operator";
const SYSTEM_APP = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const USER_APP = `${HOME}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`;

const find = (platform: NodeJS.Platform, stdout: Parameters<typeof hostWithChrome>[0]) => {
  const { spawner, commands } = hostWithChrome(stdout);
  return InstalledChrome.find(platform, PINNED, HOME).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.map((found) => ({ found, commands })),
  );
};

describe("InstalledChrome.find", () => {
  it.effect("uses Google Chrome on Linux at the version it reports", () =>
    Effect.gen(function* () {
      const { found, commands } = yield* find("linux", "Google Chrome 159.0.8200.12 \n");
      expect(found).toEqual(
        Option.some({ path: InstalledChrome.LINUX_GOOGLE_CHROME, version: "159.0.8200.12" }),
      );
      expect(commands).toEqual([`${InstalledChrome.LINUX_GOOGLE_CHROME} --version`]);
    }),
  );

  it.effect("takes Chrome at exactly the pinned shell's version", () =>
    Effect.gen(function* () {
      const { found } = yield* find("linux", `Google Chrome ${PINNED} \n`);
      expect(Option.map(found, (chrome) => chrome.version)).toEqual(Option.some(PINNED));
    }),
  );

  it.effect("keeps the shell when Chrome is older than the pinned shell", () =>
    Effect.gen(function* () {
      const { found } = yield* find("linux", "Google Chrome 158.0.8127.36 \n");
      expect(found).toEqual(Option.none());
    }),
  );

  it.effect("keeps the shell when Chrome is not installed", () =>
    Effect.gen(function* () {
      const { found } = yield* find("linux", null);
      expect(found).toEqual(Option.none());
    }),
  );

  it.effect("retries a failed version probe once before choosing", () =>
    Effect.gen(function* () {
      const { found, commands } = yield* find("linux", [null, "Google Chrome 159.0.8200.12 \n"]);
      expect(Option.map(found, (chrome) => chrome.version)).toEqual(Option.some("159.0.8200.12"));
      expect(commands).toHaveLength(2);
    }),
  );

  it.effect("retries an unreadable version once, then falls back", () =>
    Effect.gen(function* () {
      const { found, commands } = yield* find("linux", "segfault\n");

      expect(found).toEqual(Option.none());
      expect(commands).toHaveLength(2);
    }),
  );

  it.effect("logs each failed probe and the fallback", () =>
    Effect.gen(function* () {
      const messages: Array<string> = [];
      const logger = Logger.make(({ message }) => {
        messages.push(Array.isArray(message) ? String(message[0]) : String(message));
      });
      yield* find("linux", null).pipe(Effect.provide(Logger.layer([logger])));
      expect(messages).toEqual([
        "installed Chrome version probe failed",
        "installed Chrome version probe failed",
        "falling back to chrome-headless-shell: installed Chrome unusable",
      ]);
    }),
  );

  it.effect("logs a fallback because Chrome is older than the pin", () =>
    Effect.gen(function* () {
      const messages: Array<string> = [];
      const logger = Logger.make(({ message }) => {
        messages.push(Array.isArray(message) ? String(message[0]) : String(message));
      });
      yield* find("linux", "Google Chrome 158.0.8127.36 \n").pipe(
        Effect.provide(Logger.layer([logger])),
      );
      expect(messages).toEqual(["falling back to chrome-headless-shell: installed Chrome too old"]);
    }),
  );

  it.effect(
    "keeps the shell on platforms with no known Chrome location without starting a process",
    () =>
      Effect.gen(function* () {
        const { found, commands } = yield* find("win32", "Google Chrome 159.0.8200.12 \n");
        expect(found).toEqual(Option.none());
        expect(commands).toEqual([]);
      }),
  );
});

describe("InstalledChrome.find on macOS", () => {
  const logged = (run: Effect.Effect<unknown, never, never>) => {
    const messages: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      messages.push(Array.isArray(message) ? String(message[0]) : String(message));
    });
    return run.pipe(Effect.provide(Logger.layer([logger])), Effect.as(messages));
  };

  it.effect("uses Chrome in /Applications at the version it reports", () =>
    Effect.gen(function* () {
      const { found, commands } = yield* find("darwin", {
        [SYSTEM_APP]: "Google Chrome 159.0.8200.12 \n",
      });
      expect(found).toEqual(Option.some({ path: SYSTEM_APP, version: "159.0.8200.12" }));
      expect(commands).toEqual([`${SYSTEM_APP} --version`]);
    }),
  );

  it.effect("finds Chrome in the user's own Applications folder", () =>
    Effect.gen(function* () {
      const { found, commands } = yield* find("darwin", {
        [USER_APP]: "Google Chrome 159.0.8200.12 \n",
      });
      expect(found).toEqual(Option.some({ path: USER_APP, version: "159.0.8200.12" }));
      // The absent system copy is skipped at once, not retried.
      expect(commands).toEqual([`${SYSTEM_APP} --version`, `${USER_APP} --version`]);
    }),
  );

  it.effect("prefers /Applications when both folders hold Chrome", () =>
    Effect.gen(function* () {
      const { found } = yield* find("darwin", {
        [SYSTEM_APP]: "Google Chrome 159.0.8200.12 \n",
        [USER_APP]: "Google Chrome 160.0.8300.5 \n",
      });
      expect(Option.map(found, (chrome) => chrome.path)).toEqual(Option.some(SYSTEM_APP));
    }),
  );

  it.effect("takes Chrome at exactly the pinned shell's version", () =>
    Effect.gen(function* () {
      const { found } = yield* find("darwin", { [SYSTEM_APP]: `Google Chrome ${PINNED} \n` });
      expect(Option.map(found, (chrome) => chrome.version)).toEqual(Option.some(PINNED));
    }),
  );

  it.effect("keeps the shell when Chrome is older than the pinned shell", () =>
    Effect.gen(function* () {
      const { found } = yield* find("darwin", { [SYSTEM_APP]: "Google Chrome 158.0.8127.37 \n" });
      expect(found).toEqual(Option.none());
    }),
  );

  it.effect("uses a current copy in the user's folder when the system copy is too old", () =>
    Effect.gen(function* () {
      const { found } = yield* find("darwin", {
        [SYSTEM_APP]: "Google Chrome 158.0.8127.37 \n",
        [USER_APP]: "Google Chrome 159.0.8200.12 \n",
      });
      expect(Option.map(found, (chrome) => chrome.path)).toEqual(Option.some(USER_APP));
    }),
  );

  it.effect("keeps the shell, quietly, when Chrome is not installed", () =>
    Effect.gen(function* () {
      const messages = yield* logged(
        find("darwin", {}).pipe(
          Effect.tap(({ found, commands }) =>
            Effect.sync(() => {
              expect(found).toEqual(Option.none());
              // One probe per folder: an absent app is not retried.
              expect(commands).toEqual([`${SYSTEM_APP} --version`, `${USER_APP} --version`]);
            }),
          ),
        ),
      );
      expect(messages).toEqual([]);
    }),
  );

  it.effect("retries an unreadable version once, logs it, and falls back", () =>
    Effect.gen(function* () {
      const messages = yield* logged(
        find("darwin", { [SYSTEM_APP]: "segfault\n" }).pipe(
          Effect.tap(({ found, commands }) =>
            Effect.sync(() => {
              expect(found).toEqual(Option.none());
              expect(commands.filter((command) => command.startsWith(SYSTEM_APP))).toHaveLength(2);
            }),
          ),
        ),
      );
      expect(messages).toEqual([
        "installed Chrome version probe failed",
        "installed Chrome version probe failed",
        "falling back to chrome-headless-shell: installed Chrome unusable",
      ]);
    }),
  );

  it.effect("logs a fallback because Chrome is older than the pin", () =>
    Effect.gen(function* () {
      const messages = yield* logged(
        find("darwin", { [SYSTEM_APP]: "Google Chrome 158.0.8127.37 \n" }),
      );
      expect(messages).toEqual(["falling back to chrome-headless-shell: installed Chrome too old"]);
    }),
  );
});
