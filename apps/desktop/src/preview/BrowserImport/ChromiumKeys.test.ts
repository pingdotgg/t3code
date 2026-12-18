import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import { beforeEach, vi } from "vite-plus/test";

import {
  makeWindowsDpapiUnwrapper,
  resolveChromiumKeys,
  unwrapWindowsDpapiKey,
  WindowsDpapiUnwrapper,
} from "./ChromiumKeys.ts";
import { LinuxBrowserSecretPath } from "./LinuxBrowserSecret.ts";
import { BROWSER_IMPORT_SOURCES } from "./Sources.ts";

const { getPassword } = vi.hoisted(() => ({
  getPassword: vi.fn<() => Promise<string | undefined>>(),
}));

vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    getPassword() {
      throw new Error("synchronous keychain read");
    }
  },
  AsyncEntry: class {
    getPassword = getPassword;
  },
}));

beforeEach(() => {
  getPassword.mockReset();
});

type CapturedCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  };
};

const layerHelper = (input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly stdoutStream?: Stream.Stream<Uint8Array>;
  readonly stderrStream?: Stream.Stream<Uint8Array>;
  readonly exitCode?: number;
  readonly spawnError?: PlatformError.PlatformError;
  readonly capture?: (command: CapturedCommand) => void;
}) =>
  Layer.merge(
    Layer.succeed(LinuxBrowserSecretPath, "/bundled/browser-secret/t3-browser-secret"),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        input.spawnError
          ? Effect.fail(input.spawnError)
          : Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: input.stdoutStream ?? Stream.encodeText(Stream.make(input.stdout ?? "")),
                stderr: input.stderrStream ?? Stream.encodeText(Stream.make(input.stderr ?? "")),
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ).pipe(
              Effect.tap(() => Effect.sync(() => input.capture?.(command as CapturedCommand))),
            ),
      ),
    ),
  );

describe("Linux Chromium secrets", () => {
  it.effect("derives Vivaldi's Linux key while preserving whitespace in the stored secret", () => {
    let captured: CapturedCommand | undefined;
    return Effect.gen(function* () {
      const source = BROWSER_IMPORT_SOURCES.find((source) => source.id === "vivaldi")!;
      const keys = yield* resolveChromiumKeys({
        platform: "linux",
        keychainService: source.keychainService,
        keychainAccount: source.keychainAccount,
        linuxSecretApplication: source.linuxSecretApplication,
      });
      expect(captured?.args).toEqual(["chrome"]);
      expect(keys.cbcV11?.toString("hex")).toBe("95aa769d6a5beca14d5d90ae655db112");
    }).pipe(
      Effect.provide(
        layerHelper({ stdout: "linux-secret \t\n", capture: (value) => (captured = value) }),
      ),
    );
  });
});

const WINDOWS_KEY = Buffer.from("0123456789abcdef0123456789abcdef");

const fakeKoffi = (input: { readonly ok: number; readonly freed: Array<unknown> }) =>
  ({
    struct: () => ({}),
    pointer: () => ({}),
    out: () => ({}),
    decode: (_pointer: unknown, _type: string, length: number) => WINDOWS_KEY.subarray(0, length),
    load: (library: string) => ({
      func: () =>
        library === "kernel32.dll"
          ? (pointer: unknown) => input.freed.push(pointer)
          : {
              async: (...args: Array<unknown>) => {
                const output = args[6] as { cbData: number; pbData: unknown };
                const callback = args[7] as (error: Error | null, ok: number) => void;
                if (input.ok) {
                  output.cbData = WINDOWS_KEY.length;
                  output.pbData = "native-buffer";
                }
                callback(null, input.ok);
              },
            },
    }),
  }) as unknown as typeof import("koffi");

const noSpawn = ChildProcessSpawner.make(() => Effect.die("PowerShell should not be spawned"));

describe("Windows Chromium secrets", () => {
  it.effect("unwraps the binary key through PowerShell without placing it in argv", () => {
    let captured: CapturedCommand | undefined;
    const wrapped = Buffer.from("wrapped-key");
    return Effect.gen(function* () {
      expect(yield* unwrapWindowsDpapiKey(wrapped)).toEqual(WINDOWS_KEY);
      expect(captured?.command).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
      expect(captured?.args).toContain("-NonInteractive");
      expect(captured?.args.join(" ")).not.toContain(wrapped.toString("base64"));
    }).pipe(
      Effect.provide(
        layerHelper({
          stdout: WINDOWS_KEY.toString("base64"),
          capture: (value) => (captured = value),
        }),
      ),
      Effect.provideService(WindowsDpapiUnwrapper, null),
      Effect.provideService(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
    );
  });

  it.effect("unwraps through crypt32 without PowerShell and frees the native buffer", () => {
    const freed: Array<unknown> = [];
    const unwrapper = makeWindowsDpapiUnwrapper(async () => fakeKoffi({ ok: 1, freed }));
    return Effect.gen(function* () {
      expect(yield* unwrapWindowsDpapiKey(Buffer.from("wrapped-key"))).toEqual(WINDOWS_KEY);
      expect(freed).toEqual(["native-buffer"]);
    }).pipe(
      Effect.provideService(WindowsDpapiUnwrapper, unwrapper),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
    );
  });

  it.effect("fails without PowerShell when crypt32 rejects the key", () => {
    const unwrapper = makeWindowsDpapiUnwrapper(async () => fakeKoffi({ ok: 0, freed: [] }));
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(unwrapWindowsDpapiKey(Buffer.from("wrapped-key")));
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(
      Effect.provideService(WindowsDpapiUnwrapper, unwrapper),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
    );
  });

  it.effect("falls back to PowerShell when crypt32 cannot be bound", () => {
    const unwrapper = makeWindowsDpapiUnwrapper(() => Promise.reject(new Error("no koffi")));
    return Effect.gen(function* () {
      expect(yield* unwrapWindowsDpapiKey(Buffer.from("wrapped-key"))).toEqual(WINDOWS_KEY);
    }).pipe(
      Effect.provide(layerHelper({ stdout: WINDOWS_KEY.toString("base64") })),
      Effect.provideService(WindowsDpapiUnwrapper, unwrapper),
      Effect.provideService(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
    );
  });
});
