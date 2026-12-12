import { spawnAndCollect, type CommandResult } from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { ChildProcess } from "effect/process";

import {
  definition,
  isOnePasswordLinuxServiceAccountReference,
  type OnePasswordAccount,
} from "../shared/definition.ts";

const ONE_PASSWORD_BINARY = "op";
const SUDO_BINARY = "/usr/bin/sudo";
// Bounds a read long enough to reach for a fingerprint reader, short enough not to wedge a rebuild.
const READ_TIMEOUT = Duration.seconds(45);

type OpAuth =
  | OnePasswordAccount
  | {
      readonly binary: string;
      readonly directory: string;
      readonly token: Redacted.Redacted<string>;
    };

// ConvertFrom-SecureString writes hex-encoded CurrentUser DPAPI bytes on Windows.
// Read them without depending on Microsoft.PowerShell.Security module autoloading.
const WINDOWS_TOKEN_READ = [
  "$ErrorActionPreference = 'Stop'",
  "$PSModuleAutoLoadingPreference = 'None'",
  "[void][System.Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
  "$file = [IO.Path]::Combine($env:LOCALAPPDATA, 'codeship-1password\\service-account.dpapi')",
  "$hex = [IO.File]::ReadAllText($file).Trim()",
  "if ($hex -notmatch '^(?:[0-9a-f]{2})+$') { exit 1 }",
  "$bytes = [byte[]]::new($hex.Length / 2)",
  "for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring(2 * $i, 2), 16) }",
  "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Text.Encoding]::Unicode.GetString($plain))",
].join("; ");

// Keep the host credential out of settings, the server environment and all provider processes.
// Only invoke known executables, never an op wrapper found on the project's PATH.
const localServiceAccount = Effect.fn("OnePasswordDriver.localServiceAccount")(function* (
  platform: "darwin" | "win32",
) {
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.windir || "C:\\Windows";
  const store =
    platform === "darwin"
      ? ChildProcess.make(
          "/usr/bin/security",
          ["find-generic-password", "-s", "codeship-1password", "-a", "service-account", "-w"],
          { cwd: "/", env: {}, extendEnv: false, shell: false },
        )
      : ChildProcess.make(
          windowsPowerShellPath(env),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_TOKEN_READ],
          {
            cwd: systemRoot,
            stdin: "ignore",
            env: {
              SystemRoot: systemRoot,
              LOCALAPPDATA: env.LOCALAPPDATA,
              PSModulePath: windowsSystem32Path(env, String.raw`WindowsPowerShell\v1.0\Modules`),
            },
            extendEnv: false,
            shell: false,
          },
        );
  const result = yield* spawnAndCollect(store.command, store);
  const token = result.stdout.trim();
  if (result.code !== 0 || !/^ops_\S+$/.test(token)) {
    yield* Effect.logWarning("Could not read the 1Password service account token from the host", {
      exitCode: result.code,
    });
    return;
  }
  const binary =
    platform === "darwin"
      ? (yield* fs.exists("/usr/local/bin/op"))
        ? "/usr/local/bin/op"
        : "/opt/homebrew/bin/op"
      : `${env.ProgramFiles ?? "C:\\Program Files"}\\1Password CLI\\op.exe`;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cs-op-" });
  return { binary, directory, token: Redacted.make(token) };
});

// Isolate service reads from desktop sign-in state and the long-lived op cache.
const runOnePassword = Effect.fn("OnePasswordDriver.runOnePassword")(function* (
  auth: OpAuth,
  command: "read" | "inject",
  args: ReadonlyArray<string>,
) {
  if (typeof auth !== "string") {
    return yield* spawnAndCollect(
      auth.binary,
      ChildProcess.make(
        auth.binary,
        ["--cache=false", "--config", auth.directory, command, ...args],
        {
          cwd: auth.directory,
          env: { OP_SERVICE_ACCOUNT_TOKEN: Redacted.value(auth.token) },
          extendEnv: false,
          shell: false,
        },
      ),
    );
  }
  const spawnCommand = yield* resolveSpawnCommand(ONE_PASSWORD_BINARY, [
    "--cache=false",
    command,
    `--account=${auth}`,
    ...args,
  ]);
  return yield* spawnAndCollect(
    ONE_PASSWORD_BINARY,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, { shell: spawnCommand.shell }),
  );
});

// A secret is passed on verbatim; surrounding whitespace can be part of it.
const nonEmpty = (value: string) => (value.trim().length > 0 ? value : undefined);

const readValue = Effect.fn("OnePasswordDriver.readValue")(function* (result: CommandResult) {
  if (result.code !== 0) {
    yield* Effect.logWarning("Could not read secret from 1Password", {
      stage: "read",
      exitCode: result.code,
    });
    return undefined;
  }
  return nonEmpty(result.stdout);
});

const readOne = Effect.fn("OnePasswordDriver.readOne")(function* (auth: OpAuth, reference: string) {
  return yield* readValue(yield* runOnePassword(auth, "read", ["--no-newline", reference]));
});

const readWithLinuxServiceAccount = Effect.fn("OnePasswordDriver.readWithLinuxServiceAccount")(
  function* (reference: string) {
    if (!isOnePasswordLinuxServiceAccountReference(reference)) return;
    // Only the exact per-field command may receive the credential from sudo policy.
    const result = yield* spawnAndCollect(
      SUDO_BINARY,
      ChildProcess.make(
        SUDO_BINARY,
        [
          "-n",
          "-u",
          "codeship-op",
          "--",
          "/usr/bin/op",
          "--cache=false",
          "read",
          "--no-newline",
          reference,
        ],
        { cwd: "/", env: {}, extendEnv: false, shell: false },
      ),
    );
    return yield* readValue(result);
  },
);

// One `op inject` costs one unlock for every reference in the template. `op` ignores piped stdin
// from Node, so the template goes through a temp file. A random separator after every reference
// keeps one secret from shifting the others, and leaves any trailing newline outside the values.
const readTogether = Effect.fn("OnePasswordDriver.readTogether")(function* (
  auth: OpAuth,
  references: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const separator = `__t3-secret-${yield* (yield* SecureRandom.SecureRandom).uuidV4()}__`;
  const templatePath = yield* fileSystem.makeTempFileScoped({ prefix: "t3code-op-inject-" });
  yield* fileSystem.writeFileString(
    templatePath,
    references.map((reference) => `{{ ${reference} }}${separator}`).join(""),
  );
  const result = yield* runOnePassword(auth, "inject", ["-i", templatePath]);
  const values = result.stdout.split(separator);
  const trailing = values.pop();
  if (
    result.code !== 0 ||
    values.length !== references.length ||
    trailing === undefined ||
    trailing.trim().length > 0
  ) {
    yield* Effect.logWarning("Could not batch-read secrets from 1Password", {
      stage: "inject",
      exitCode: result.code,
      references: references.length,
    });
    return undefined;
  }
  return values.map(nonEmpty);
}, Effect.scoped);

const recover = <A, E extends { readonly _tag: string }, R>(
  stage: "read" | "inject" | "host-token",
  effect: Effect.Effect<A | undefined, E, R>,
) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not run 1Password", { stage, error: error._tag }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  unattended: (config) => config.auth !== undefined,
  readFailureHint: (config) => {
    switch (config.auth) {
      case "service-account":
        return "This method requires macOS or Windows. Check the server’s 1Password CLI, service account token and vault reference.";
      case "linux-service-account":
        return "This method requires Linux. Check the server’s 1Password CLI, field grant and vault reference.";
      default:
        return "Check the vault reference and unlock 1Password on the server if needed.";
    }
  },
  read: Effect.fn("OnePasswordDriver.read")(function* (config, references) {
    if (references.length === 0) return [];
    // One deadline covers the batch and the fallback; a reference not read by then is unreadable.
    const values: Array<string | undefined> = references.map(() => undefined);
    const outcome = yield* Effect.gen(function* () {
      let auth: OpAuth | undefined;
      if ("account" in config) {
        auth = config.account;
      } else {
        const platform = yield* HostProcess.Platform;
        if (config.auth === "service-account" && (platform === "darwin" || platform === "win32")) {
          auth = yield* recover("host-token", localServiceAccount(platform));
          if (auth === undefined) return values;
        } else if (config.auth !== "linux-service-account" || platform !== "linux") {
          yield* Effect.logWarning("Unsupported 1Password authentication method on this server", {
            auth: config.auth,
            platform,
          });
          return values;
        }
      }
      if (auth !== undefined && references.length > 1) {
        const together = yield* recover("inject", readTogether(auth, references));
        if (together !== undefined) return together;
      }
      yield* Effect.forEach(
        references,
        (reference, index) =>
          (auth === undefined
            ? recover("read", readWithLinuxServiceAccount(reference))
            : recover("read", readOne(auth, reference))
          ).pipe(
            Effect.map((value) => {
              values[index] = value;
            }),
          ),
        { discard: true },
      );
      return values;
    }).pipe(Effect.scoped, Effect.timeoutOption(READ_TIMEOUT));
    if (Option.isSome(outcome)) return outcome.value;
    yield* Effect.logWarning("1Password did not answer in time", {
      references: references.length,
    });
    return values;
  }),
});
