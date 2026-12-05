import {
  isCommandMissingCause,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { ChildProcess } from "effect/process";

import {
  definition,
  secretIdOf,
  type BitwardenAccessToken,
  type BitwardenSecretsManagerConfig,
} from "../shared/definition.ts";

const BWS_BINARY = "bws";
// As long as 1Password's: one deadline for every read a rebuild asks for.
const READ_TIMEOUT = Duration.seconds(45);
// The one profile in the config file each read writes for `bws`.
const BWS_PROFILE = "secret-provider";
// Where `bws` reaches Bitwarden's US cloud when no server is set (the SDK's `ClientSettings` default).
const US_CLOUD = {
  server_api: "https://api.bitwarden.com",
  server_identity: "https://identity.bitwarden.com",
};

/** Why a read failed, as the server log says it. Never anything `bws` printed. */
type BitwardenReadFailure =
  | "cli-missing"
  | "no-config"
  | "token-invalid"
  | "token-rejected"
  | "not-found"
  | "no-access"
  | "rate-limited"
  | "unexpected-output"
  | "failed";

const FAILURE_MESSAGES: Readonly<Record<BitwardenReadFailure, string>> = {
  "cli-missing":
    "bws, the Bitwarden Secrets Manager CLI, is not installed or not on this server's PATH.",
  "no-config": "Could not write the private configuration file bws reads.",
  "token-invalid": "The access token is not a valid machine account access token.",
  "token-rejected":
    "Bitwarden rejected the machine account access token: it may be revoked or expired, or meant for another server.",
  "not-found": "Bitwarden has no secret with this ID that the machine account can read.",
  "no-access": "The machine account has no access to this secret.",
  "rate-limited":
    "Bitwarden refused too many requests from this server; the next read tries again.",
  "unexpected-output": "bws printed unexpected output instead of a secret.",
  failed: "bws failed to read the secret.",
};

// Read for its kind only: stderr can carry the token or a value, so none of it is ever logged.
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
function classifyStderr(stderr: string): BitwardenReadFailure {
  const text = stderr.replace(ANSI, "");
  if (/\[404\b|not found/i.test(text)) return "not-found";
  if (/\[403\b|forbidden/i.test(text)) return "no-access";
  if (/\[429\b|too many requests/i.test(text)) return "rate-limited";
  if (/access token is not in a valid format|invalid access token/i.test(text)) {
    return "token-invalid";
  }
  if (/invalid_client|invalid_grant|\[401\b|unauthori[sz]ed/i.test(text)) return "token-rejected";
  return "failed";
}

// `bws secret get` prints one secret as JSON; other fields are ignored.
const decodeSecret = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ value: Schema.String })),
);

// What `bws` needs from the server's environment to start and reach Bitwarden: PATH, a temp folder,
// the locale, CA certificates, proxies, and what Windows needs to start a process. Nothing else
// does (another provider's key, or BWS_* settings that would choose where the token goes).
const INHERITED = new Set([
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SYSTEMROOT",
  "WINDIR",
  "PATHEXT",
  "COMSPEC",
]);
const isInherited = (name: string) =>
  INHERITED.has(name.toUpperCase()) || name.toUpperCase().startsWith("LC_");

const bwsEnvironment = Effect.fn("BitwardenDriver.environment")(function* (
  accessToken: BitwardenAccessToken,
) {
  const inherited = yield* HostProcess.Environment;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && isInherited(name)) env[name] = value;
  }
  return {
    inherited: { ...env } as NodeJS.ProcessEnv,
    env: { ...env, BWS_ACCESS_TOKEN: Redacted.make(accessToken) },
  };
});

/** A TOML basic string: printable ASCII as it is, the rest escaped; undefined for a lone surrogate. */
function tomlString(value: string): string | undefined {
  let text = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return undefined;
    text +=
      char === '"' || char === "\\"
        ? `\\${char}`
        : code >= 0x20 && code < 0x7f
          ? char
          : code <= 0xffff
            ? `\\u${code.toString(16).padStart(4, "0")}`
            : `\\U${code.toString(16).padStart(8, "0")}`;
  }
  return `"${text}"`;
}

// Left to itself, `bws` reads ~/.config/bws/config, whose profiles can name another server, and keeps
// its session there. Each read gets its own config in a fresh private folder instead, the server set
// in a profile (not `--server-url`, which takes no state folder from a config), its state beside it.
const privateConfig = Effect.fn("BitwardenDriver.privateConfig")(function* (
  config: BitwardenSecretsManagerConfig,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "bws-" }),
    (path) => fileSystem.remove(path, { recursive: true, force: true }).pipe(Effect.ignore),
  );
  const path = `${folder}/config`;
  const profile = {
    ...(config.serverUrl === undefined ? US_CLOUD : { server_base: config.serverUrl }),
    state_dir: `${folder}/state`,
  };
  const lines = [`[profiles.${BWS_PROFILE}]`];
  for (const [key, value] of Object.entries(profile)) {
    const text = tomlString(value);
    if (text === undefined) return undefined;
    lines.push(`${key} = ${text}`);
  }
  yield* fileSystem.writeFileString(path, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
  return path;
});

type ReadOutcome =
  | { readonly _tag: "Read"; readonly value: string | undefined }
  | { readonly _tag: "Failed"; readonly reason: BitwardenReadFailure; readonly exitCode?: number };

const readOne = Effect.fn("BitwardenDriver.readOne")(function* (
  binary: string,
  config: BitwardenSecretsManagerConfig,
  configFile: string,
  secretId: string,
) {
  const args = [
    "secret",
    "get",
    secretId,
    "--output",
    "json",
    "--config-file",
    configFile,
    "--profile",
    BWS_PROFILE,
  ];
  const { inherited, env } = yield* bwsEnvironment(config.accessToken);
  const spawnCommand = yield* resolveSpawnCommand(binary, args, {
    env: inherited,
    extendEnv: false,
  });
  const result = yield* spawnAndCollect(
    binary,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      shell: spawnCommand.shell,
      env,
      extendEnv: false,
    }),
  );
  if (result.code !== 0) {
    return {
      _tag: "Failed",
      reason: classifyStderr(result.stderr),
      exitCode: result.code,
    } satisfies ReadOutcome;
  }
  const secret = decodeSecret(result.stdout);
  if (Option.isNone(secret)) {
    return { _tag: "Failed", reason: "unexpected-output", exitCode: 0 } satisfies ReadOutcome;
  }
  // A secret is passed on verbatim; surrounding whitespace can be part of it.
  const value = secret.value.value;
  return { _tag: "Read", value: value.trim().length > 0 ? value : undefined } satisfies ReadOutcome;
});

const logFailure = (reason: BitwardenReadFailure, exitCode?: number) =>
  Effect.logWarning("Could not read a secret from Bitwarden Secrets Manager", {
    reason,
    detail: FAILURE_MESSAGES[reason],
    ...(exitCode === undefined ? {} : { exitCode }),
  });

const readLogged = Effect.fn("BitwardenDriver.readLogged")(function* (
  binary: string,
  config: BitwardenSecretsManagerConfig,
  configFile: string,
  reference: string,
) {
  const secretId = secretIdOf(reference);
  if (secretId === undefined) return undefined;
  const outcome: ReadOutcome = yield* readOne(binary, config, configFile, secretId).pipe(
    Effect.catch((error) =>
      Effect.succeed<ReadOutcome>({
        _tag: "Failed",
        reason: isCommandMissingCause(error) ? "cli-missing" : "failed",
      }),
    ),
  );
  if (outcome._tag === "Read") return outcome.value;
  yield* logFailure(outcome.reason, outcome.exitCode);
  return undefined;
});

/** The driver, running `binary` for `bws`; the server's runs `bws` from its PATH. */
export const makeDriver = (options: { readonly binary: string }) =>
  defineSecretProviderDriver({
    kind: definition.kind,
    definition,
    read: Effect.fn("BitwardenDriver.read")(function* (config, references) {
      // `bws secret get` takes one id, so one call per secret, one at a time: Bitwarden limits the
      // rate of sign-ins from one address. One deadline covers them all.
      const values: Array<string | undefined> = references.map(() => undefined);
      const outcome = yield* Effect.gen(function* () {
        const configFile = yield* privateConfig(config).pipe(Effect.orElseSucceed(() => undefined));
        if (configFile === undefined) return yield* logFailure("no-config");
        yield* Effect.forEach(
          references,
          (reference, index) =>
            readLogged(options.binary, config, configFile, reference).pipe(
              Effect.map((value) => {
                values[index] = value;
              }),
            ),
          { discard: true },
        );
      }).pipe(Effect.scoped, Effect.timeoutOption(READ_TIMEOUT));
      if (Option.isNone(outcome)) {
        yield* Effect.logWarning("Bitwarden Secrets Manager did not answer in time", {
          references: references.length,
        });
      }
      return values;
    }),
  });

export const driver = makeDriver({ binary: BWS_BINARY });
