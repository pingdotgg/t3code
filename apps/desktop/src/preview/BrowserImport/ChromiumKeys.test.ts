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

describe("Windows Chromium secrets", () => {
  it.effect(
    "unwraps the binary key through PowerShell without placing it in argv when FFI is unavailable",
    () => {
      let captured: CapturedCommand | undefined;
      const wrapped = Buffer.from("wrapped-key");
      const key = Buffer.from("0123456789abcdef0123456789abcdef");
      return Effect.gen(function* () {
        expect(yield* unwrapWindowsDpapiKey(wrapped)).toEqual(key);
        expect(captured?.command).toBe(
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        );
        expect(captured?.args).toContain("-NonInteractive");
        expect(captured?.args.join(" ")).not.toContain(wrapped.toString("base64"));
      }).pipe(
        Effect.provide(
          layerHelper({ stdout: key.toString("base64"), capture: (value) => (captured = value) }),
        ),
        Effect.provideService(WindowsDpapiUnwrapper, null),
        Effect.provideService(HostProcess.Environment, { systemroot: "C:\\Windows" }),
      );
    },
  );

  it.effect(
    "unwraps DPAPI keys natively via crypt32.dll without spawning PowerShell and frees pbData",
    () => {
      const wrapped = Buffer.from("wrapped-key");
      const key = Buffer.from("0123456789abcdef0123456789abcdef");
      const freed: Array<unknown> = [];
      let nextPtr = 1;
      const makeFakeUnwrapper = (behavior: {
        readonly ok: number;
        readonly payload?: Buffer;
        readonly throwOnDecode?: boolean;
      }) =>
        makeWindowsDpapiUnwrapper(
          async () =>
            ({
              struct: (def: unknown) => def,
              pointer: (type: unknown) => type,
              out: (type: unknown) => type,
              decode: (_ptr: unknown, _type: string, length: number) => {
                if (behavior.throwOnDecode) throw new Error("decode failed");
                return (behavior.payload ?? key).subarray(0, length);
              },
              load: (library: string | null) => {
                if (library === "crypt32.dll") {
                  return {
                    func: (_cc: string, name: string) => {
                      expect(name).toBe("CryptUnprotectData");
                      return Object.assign(() => 0, {
                        async: (
                          input: { cbData: number; pbData: Buffer },
                          _descr: unknown,
                          _entropy: unknown,
                          _reserved: unknown,
                          _prompt: unknown,
                          flags: number,
                          output: { cbData: number; pbData: unknown },
                          callback: (error: Error | null, ok: number) => void,
                        ) => {
                          expect(input.cbData).toBe(wrapped.length);
                          expect(flags).toBe(0x1);
                          if (behavior.ok === 1) {
                            const payload = behavior.payload ?? key;
                            output.cbData = payload.length;
                            output.pbData = `pbData-${nextPtr++}`;
                          }
                          callback(null, behavior.ok);
                        },
                      });
                    },
                  };
                }
                if (library === "kernel32.dll") {
                  return {
                    func: (_cc: string, name: string) => {
                      expect(name).toBe("LocalFree");
                      return (ptr: unknown) => {
                        freed.push(ptr);
                        return null;
                      };
                    },
                  };
                }
                throw new Error(`Unexpected library: ${String(library)}`);
              },
            }) as unknown as typeof import("koffi"),
        );

      const noSpawn = ChildProcessSpawner.make(() =>
        Effect.die("PowerShell should not be spawned when CryptUnprotectData runs natively"),
      );

      return Effect.gen(function* () {
        const plain = yield* unwrapWindowsDpapiKey(wrapped).pipe(
          Effect.provideService(WindowsDpapiUnwrapper, makeFakeUnwrapper({ ok: 1 })),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );
        expect(plain).toEqual(key);
        expect(freed).toEqual(["pbData-1"]);

        // Native DPAPI decryption failure returns readFailed without spawning PowerShell.
        const rejected = yield* Effect.exit(
          unwrapWindowsDpapiKey(wrapped).pipe(
            Effect.provideService(WindowsDpapiUnwrapper, makeFakeUnwrapper({ ok: 0 })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          ),
        );
        expect(Exit.isFailure(rejected)).toBe(true);

        // Wrong plaintext length frees pbData and fails with readFailed.
        const shortKey = yield* Effect.exit(
          unwrapWindowsDpapiKey(wrapped).pipe(
            Effect.provideService(
              WindowsDpapiUnwrapper,
              makeFakeUnwrapper({ ok: 1, payload: Buffer.from("too-short") }),
            ),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          ),
        );
        expect(Exit.isFailure(shortKey)).toBe(true);
        expect(freed).toEqual(["pbData-1", "pbData-2"]);

        // Decode error still frees pbData and falls back to PowerShell.
        let captured: CapturedCommand | undefined;
        const fallbackAfterDecodeError = yield* unwrapWindowsDpapiKey(wrapped).pipe(
          Effect.provide(
            layerHelper({ stdout: key.toString("base64"), capture: (value) => (captured = value) }),
          ),
          Effect.provideService(
            WindowsDpapiUnwrapper,
            makeFakeUnwrapper({ ok: 1, throwOnDecode: true }),
          ),
          Effect.provideService(HostProcess.Environment, { windir: "D:\\Win" }),
        );
        expect(fallbackAfterDecodeError).toEqual(key);
        expect(freed).toEqual(["pbData-1", "pbData-2", "pbData-3"]);
        expect(captured?.command).toBe(
          "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        );

        // On Windows hosts, round-trip a throwaway 32-byte key through real crypt32.dll with zero spawns.
        if ((yield* HostProcess.Platform) === "win32") {
          const koffi = yield* Effect.promise(() => import("koffi"));
          const dataBlob = koffi.struct({ cbData: "uint32", pbData: "void *" });
          const crypt32 = koffi.load("crypt32.dll");
          const kernel32 = koffi.load("kernel32.dll");
          const cryptProtectData = crypt32.func("__stdcall", "CryptProtectData", "int", [
            koffi.pointer(dataBlob),
            "str16",
            "void *",
            "void *",
            "void *",
            "uint32",
            koffi.out(koffi.pointer(dataBlob)),
          ]);
          const localFree = kernel32.func("__stdcall", "LocalFree", "void *", ["void *"]);
          const secret = Buffer.from("fedcba9876543210fedcba9876543210");
          const encBlob = { cbData: 0, pbData: null as unknown };
          let protectedBytes: Buffer;
          try {
            const ok = cryptProtectData(
              { cbData: secret.length, pbData: secret },
              null,
              null,
              null,
              null,
              0x1,
              encBlob,
            ) as number;
            expect(ok).toBe(1);
            protectedBytes = Buffer.from(
              koffi.decode(encBlob.pbData, "uint8", encBlob.cbData) as ArrayLike<number>,
            );
          } finally {
            if (encBlob.pbData !== null && encBlob.pbData !== undefined) {
              localFree(encBlob.pbData);
            }
          }
          const roundTripped = yield* unwrapWindowsDpapiKey(protectedBytes).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          );
          expect(roundTripped).toEqual(secret);
        }
      });
    },
  );
});
