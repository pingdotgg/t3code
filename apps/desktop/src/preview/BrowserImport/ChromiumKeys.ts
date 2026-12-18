// oxlint-disable effecttsgo/node-builtin-import -- `node:crypto` implements the
// OSCrypt key derivation Chromium uses; Effect has no equivalent.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { LinuxBrowserSecretPath } from "./LinuxBrowserSecret.ts";

const KEY_SALT = "saltysalt";
const KEY_LENGTH = 16;
const MAC_KEY_ITERATIONS = 1003;
const LINUX_KEY_ITERATIONS = 1;
/** Chromium's documented fallback passphrase when no Linux keyring is present. */
const LINUX_FALLBACK_PASSPHRASE = "peanuts";

export const ChromiumKeyFailure = Schema.Literals([
  "needsKeychainApproval",
  "keychainItemMissing",
  "keychainUnavailable",
  "unsupportedPlatform",
  "readFailed",
]);
export type ChromiumKeyFailure = typeof ChromiumKeyFailure.Type;

export class ChromiumKeyError extends Schema.TaggedError<ChromiumKeyError>()("ChromiumKeyError", {
  reason: ChromiumKeyFailure,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not obtain the Chromium cookie key: ${this.reason}.`;
  }
}

export interface ChromiumKeyMaterial {
  readonly cbcV10?: Buffer;
  readonly cbcV11?: Buffer;
  readonly cbcV11Error?: ChromiumKeyError;
  /** Linux clients can encrypt with an empty passphrase; retry it on failure (crbug.com/1195256). */
  readonly cbcEmpty?: Buffer;
  readonly gcmV10?: Buffer;
}

const derive = (passphrase: string, iterations: number) =>
  NodeCrypto.pbkdf2Sync(passphrase, KEY_SALT, iterations, KEY_LENGTH, "sha1");

// In-process Keychain access attributes grants to this app. Keep modal prompts untimed to preserve their listener.
const readKeychainSecret = Effect.fn("ChromiumKeys.readKeychainSecret")(function* (
  service: string,
  account: string,
) {
  // Loading the macOS binding at startup can prevent other platforms from opening.
  const Keyring = yield* Effect.tryPromise({
    try: () => import("@napi-rs/keyring"),
    catch: (cause) => new ChromiumKeyError({ reason: "keychainUnavailable", cause }),
  });
  const secret = yield* Effect.tryPromise({
    try: () => new Keyring.AsyncEntry(service, account).getPassword(),
    catch: (cause) => {
      const message = String((cause as { message?: unknown } | undefined)?.message ?? "");
      const missing = /no (matching )?entry|not found/i.test(message);
      return new ChromiumKeyError({
        reason: missing ? "keychainItemMissing" : "needsKeychainApproval",
        cause,
      });
    },
  });
  if (!secret) {
    return yield* new ChromiumKeyError({ reason: "keychainItemMissing" });
  }
  return secret;
});

/** Exit codes distinguish missing keys, denied access, and unavailable keyrings without localized message parsing. */
const readLinuxSecret = Effect.fn("ChromiumKeys.readLinuxSecret")(function* (application: string) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const environment = yield* HostProcess.Environment;
      const helper = yield* LinuxBrowserSecretPath;
      if (helper === undefined) {
        return yield* new ChromiumKeyError({ reason: "keychainUnavailable" });
      }
      const handle = yield* spawner
        .spawn(ChildProcess.make(helper, [application], { stdin: "ignore", env: environment }))
        .pipe(
          Effect.mapError(
            (cause) => new ChromiumKeyError({ reason: "keychainUnavailable", cause }),
          ),
        );
      const [secret, , exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.runDrain),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.mapError((cause) => new ChromiumKeyError({ reason: "keychainUnavailable", cause })),
      );
      if (Number(exitCode) !== 0) {
        return yield* new ChromiumKeyError({
          reason:
            Number(exitCode) === 2
              ? "keychainItemMissing"
              : Number(exitCode) === 3
                ? "needsKeychainApproval"
                : "keychainUnavailable",
        });
      }
      if (secret === "") {
        return yield* new ChromiumKeyError({ reason: "keychainItemMissing" });
      }
      return secret;
    }),
  );
});

const WindowsLocalState = Schema.Struct({
  os_crypt: Schema.Struct({
    encrypted_key: Schema.String,
    app_bound_encrypted_key: Schema.optional(Schema.String),
  }),
});
const decodeWindowsLocalState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WindowsLocalState),
);
const DPAPI_PREFIX = Buffer.from("DPAPI");
const WINDOWS_KEY_LENGTH = 32;
const CRYPTPROTECT_UI_FORBIDDEN = 0x1;
const WINDOWS_DPAPI_SCRIPT =
  "Add-Type -AssemblyName System.Security;" +
  "$value=[Console]::In.ReadToEnd();" +
  "$encrypted=[Convert]::FromBase64String($value);" +
  "$plain=[Security.Cryptography.ProtectedData]::Unprotect($encrypted,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);" +
  "[Console]::Out.Write([Convert]::ToBase64String($plain))";

interface DpapiDataBlob {
  cbData: number;
  pbData: unknown;
}

type KoffiDpapiModule = Pick<
  typeof import("koffi"),
  "decode" | "load" | "out" | "pointer" | "struct"
>;

interface DpapiBindings {
  readonly unprotect: (input: DpapiDataBlob, output: DpapiDataBlob) => Promise<number>;
  readonly decodeBytes: (pointer: unknown, length: number) => ArrayLike<number>;
  readonly localFree: (pointer: unknown) => unknown;
}

export type WindowsDpapiUnwrapperFn = (wrapped: Buffer) => Promise<Buffer | null>;

export function makeWindowsDpapiUnwrapper(
  loadKoffi: () => Promise<KoffiDpapiModule>,
): WindowsDpapiUnwrapperFn {
  let bindingsPromise: Promise<DpapiBindings> | undefined;

  const getBindings = () =>
    (bindingsPromise ??= loadKoffi()
      .then((koffi) => {
        const dataBlob = koffi.struct({ cbData: "uint32", pbData: "void *" });
        const crypt32 = koffi.load("crypt32.dll");
        const kernel32 = koffi.load("kernel32.dll");
        const cryptUnprotectData = crypt32.func("__stdcall", "CryptUnprotectData", "int", [
          koffi.pointer(dataBlob),
          "void *",
          "void *",
          "void *",
          "void *",
          "uint32",
          koffi.out(koffi.pointer(dataBlob)),
        ]);
        const localFree = kernel32.func("__stdcall", "LocalFree", "void *", ["void *"]);
        const unprotect: DpapiBindings["unprotect"] = (input, output) =>
          new Promise<number>((resolve, reject) => {
            cryptUnprotectData.async(
              input,
              null,
              null,
              null,
              null,
              CRYPTPROTECT_UI_FORBIDDEN,
              output,
              (error: Error | null, ok: number) => (error ? reject(error) : resolve(ok)),
            );
          });
        return {
          unprotect,
          decodeBytes: (pointer: unknown, length: number) =>
            koffi.decode(pointer, "uint8", length) as ArrayLike<number>,
          localFree: (pointer: unknown) => localFree(pointer),
        };
      })
      .catch((error) => {
        bindingsPromise = undefined;
        throw error;
      }));

  return async (wrapped: Buffer) => {
    const bindings = await getBindings();
    if (wrapped.length === 0) return null;
    const outBlob: DpapiDataBlob = { cbData: 0, pbData: null };
    try {
      const ok = await bindings.unprotect({ cbData: wrapped.length, pbData: wrapped }, outBlob);
      if (!ok || outBlob.pbData === null || outBlob.pbData === undefined) {
        return null;
      }
      if (outBlob.cbData === 0) {
        return Buffer.alloc(0);
      }
      return Buffer.from(bindings.decodeBytes(outBlob.pbData, outBlob.cbData));
    } finally {
      if (outBlob.pbData !== null && outBlob.pbData !== undefined) {
        bindings.localFree(outBlob.pbData);
      }
    }
  };
}

const defaultWindowsDpapiUnwrapper = makeWindowsDpapiUnwrapper(() => import("koffi"));

/** Unwraps DPAPI blobs via `crypt32.dll` (`koffi`); `null` forces the PowerShell fallback. */
export const WindowsDpapiUnwrapper = Context.Reference<WindowsDpapiUnwrapperFn | null>(
  "@t3tools/desktop/preview/BrowserImport/ChromiumKeys/WindowsDpapiUnwrapper",
  {
    defaultValue: () => defaultWindowsDpapiUnwrapper,
  },
);

const resolveWindowsRoot = (env: NodeJS.ProcessEnv): string | undefined => {
  let windir: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    const upper = key.toUpperCase();
    if (upper === "SYSTEMROOT") return value;
    if (upper === "WINDIR") windir ??= value;
  }
  return windir;
};

const decodeWindowsWrappedKey = Effect.fn("ChromiumKeys.decodeWindowsWrappedKey")(function* (
  contents: string,
) {
  const state = yield* decodeWindowsLocalState(contents).pipe(
    Effect.mapError((cause) => new ChromiumKeyError({ reason: "readFailed", cause })),
  );
  if (state.os_crypt.app_bound_encrypted_key !== undefined) {
    return yield* new ChromiumKeyError({ reason: "unsupportedPlatform" });
  }
  const wrapped = yield* Effect.fromResult(Base64.decode(state.os_crypt.encrypted_key)).pipe(
    Effect.mapError((cause) => new ChromiumKeyError({ reason: "readFailed", cause })),
  );
  const wrappedBuffer = Buffer.from(wrapped);
  if (!wrappedBuffer.subarray(0, DPAPI_PREFIX.length).equals(DPAPI_PREFIX)) {
    return yield* new ChromiumKeyError({ reason: "readFailed" });
  }
  return wrappedBuffer.subarray(DPAPI_PREFIX.length);
});

const unwrapWindowsDpapiKeyWithPowerShell = Effect.fn(
  "ChromiumKeys.unwrapWindowsDpapiKeyWithPowerShell",
)(function* (wrapped: Buffer) {
  const environment = yield* HostProcess.Environment;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const windowsRoot = resolveWindowsRoot(environment);
      const powershell = windowsRoot
        ? `${windowsRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
        : "powershell.exe";
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(
            powershell,
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-WindowStyle",
              "Hidden",
              "-Command",
              WINDOWS_DPAPI_SCRIPT,
            ],
            {
              env: environment,
              stdin: Stream.encodeText(Stream.make(wrapped.toString("base64"))),
            },
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) => new ChromiumKeyError({ reason: "keychainUnavailable", cause }),
          ),
        );
      const [plainEncoded, , exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.runDrain),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError((cause) => new ChromiumKeyError({ reason: "readFailed", cause })));
      if (Number(exitCode) !== 0) {
        return yield* new ChromiumKeyError({ reason: "readFailed" });
      }
      const plain = yield* Effect.fromResult(Base64.decode(plainEncoded)).pipe(
        Effect.mapError((cause) => new ChromiumKeyError({ reason: "readFailed", cause })),
      );
      if (plain.length !== WINDOWS_KEY_LENGTH) {
        return yield* new ChromiumKeyError({ reason: "readFailed" });
      }
      return Buffer.from(plain);
    }),
  );
});

export const unwrapWindowsDpapiKey = Effect.fn("ChromiumKeys.unwrapWindowsDpapiKey")(function* (
  wrapped: Buffer,
) {
  const unwrapper = yield* WindowsDpapiUnwrapper;
  if (unwrapper !== null) {
    const nativeResult = yield* Effect.tryPromise({
      try: () => unwrapper(wrapped),
      catch: () => "DpapiFfiUnavailable" as const,
    }).pipe(Effect.option);
    if (Option.isSome(nativeResult)) {
      const plain = nativeResult.value;
      if (plain === null || plain.length !== WINDOWS_KEY_LENGTH) {
        return yield* new ChromiumKeyError({ reason: "readFailed" });
      }
      return plain;
    }
  }
  return yield* unwrapWindowsDpapiKeyWithPowerShell(wrapped);
});

export const readWindowsKey = Effect.fn("ChromiumKeys.readWindowsKey")(function* (
  localStatePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(localStatePath)
    .pipe(Effect.mapError((cause) => new ChromiumKeyError({ reason: "readFailed", cause })));
  return yield* unwrapWindowsDpapiKey(yield* decodeWindowsWrappedKey(contents));
});

export interface ChromiumKeyRequest {
  readonly platform: NodeJS.Platform;
  readonly keychainService: string | undefined;
  readonly keychainAccount: string | undefined;
  readonly linuxSecretApplication: string | undefined;
}

export const resolveChromiumKeys = Effect.fn("ChromiumKeys.resolveChromiumKeys")(function* (
  request: ChromiumKeyRequest,
): Effect.fn.Return<
  ChromiumKeyMaterial,
  ChromiumKeyError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  if (request.platform === "darwin") {
    if (!request.keychainService || !request.keychainAccount) {
      return yield* new ChromiumKeyError({ reason: "unsupportedPlatform" });
    }
    const secret = yield* readKeychainSecret(request.keychainService, request.keychainAccount);
    return { cbcV10: derive(secret, MAC_KEY_ITERATIONS) };
  }

  if (request.platform === "linux") {
    // v10 always uses the fallback passphrase; a keyring secret additionally unlocks v11.
    const keyringSecret = request.linuxSecretApplication
      ? yield* readLinuxSecret(request.linuxSecretApplication).pipe(
          // Missing Secret Service or keys must not block v10; explicit denial, lock, or cancellation remains a consent failure.
          Effect.catchIf(
            (error) => error.reason !== "needsKeychainApproval",
            (error) => Effect.succeed(error),
          ),
        )
      : undefined;
    return {
      cbcV10: derive(LINUX_FALLBACK_PASSPHRASE, LINUX_KEY_ITERATIONS),
      ...(typeof keyringSecret === "string"
        ? { cbcV11: derive(keyringSecret, LINUX_KEY_ITERATIONS) }
        : keyringSecret
          ? { cbcV11Error: keyringSecret }
          : {}),
      cbcEmpty: derive("", LINUX_KEY_ITERATIONS),
    };
  }

  return yield* new ChromiumKeyError({ reason: "unsupportedPlatform" });
});
