// oxlint-disable-next-line effecttsgo/node-builtin-import -- AWS container credentials require a loopback HTTP listener.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ScopedCache from "effect/ScopedCache";
import { CodeCommitCli, CodeCommitCliError } from "./CodeCommitCli.ts";

const SOURCE_CHAIN_CACHE_TTL = Duration.seconds(30);

/** Forces AWS CLI/SDK profile lookup to fail closed without reading ambient config or credentials. */
export function unavailableProfileEnvironment(profileName: string) {
  const unavailable = Redacted.make(profileName);
  return {
    AWS_PROFILE: unavailable,
    AWS_DEFAULT_PROFILE: unavailable,
    AWS_CONFIG_FILE: Redacted.make(NodeOS.devNull),
    AWS_SHARED_CREDENTIALS_FILE: Redacted.make(NodeOS.devNull),
  };
}

const decode = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      AccessKeyId: Schema.NonEmptyString,
      SecretAccessKey: Schema.NonEmptyString,
      SessionToken: Schema.NonEmptyString,
      Expiration: Schema.NonEmptyString,
    }),
  ),
);

export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost;
  const cli = yield* CodeCommitCli;
  const cwd = yield* HostProcess.WorkingDirectory;
  const fs = yield* FileSystem.FileSystem;
  const configure = (profile: string, ...args: string[]) =>
    process.run({
      operation: "CodeCommit.roleCredentials",
      command: "aws",
      cwd,
      args: ["--no-cli-auto-prompt", "--no-cli-pager", "--profile", profile, "configure", ...args],
      timeoutMs: 10000,
      maxOutputBytes: 32768,
      allowNonZeroExit: true,
    });

  // The agent's environment is fixed for the turn. The container provider requests a
  // fresh session on demand, while only the server's explicit --profile sees source keys.
  const providers = yield* ScopedCache.make({
    capacity: 1,
    lookup: Effect.fn("CodeCommit.roleProvider")(function* (profile: string) {
      const config = yield* fs.makeTempFileScoped({ prefix: "t3-codecommit-" });
      // Avoid recursively assuming the role in the agent. No credentials go on disk.
      yield* fs.writeFileString(
        config,
        profile === "default"
          ? "[default]\n"
          : `[profile "${profile.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"]\n`,
        { mode: 0o600 },
      );
      const token = SecureRandom.uuidV4Unsafe();
      const refresh = yield* Effect.gen(function* () {
        const result = yield* configure(profile, "export-credentials", "--format", "process");
        if (result.exitCode !== 0) return null;
        const parsed = decode(result.stdout);
        if (Option.isNone(parsed)) return null;
        const remaining = Date.parse(parsed.value.Expiration) - (yield* Clock.currentTimeMillis);
        if (!(remaining > 0)) return null;
        const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = parsed.value;
        if (AccessKeyId === (yield* HostProcess.Environment).AWS_ACCESS_KEY_ID) return null;
        return {
          remaining,
          credentials: { AccessKeyId, SecretAccessKey, Token: SessionToken, Expiration },
        };
      }).pipe(
        Effect.cachedWithTTL((exit) =>
          Exit.isSuccess(exit) && exit.value ? Math.max(0, exit.value.remaining - 300_000) : 0,
        ),
      );
      const session = Effect.gen(function* () {
        // Recheck the selection even on cache hits. Concurrent requests share a refresh.
        if ((yield* cli.configuration).profile !== profile) return null;
        return (yield* refresh)?.credentials ?? null;
      });
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      const server = NodeHttp.createServer((request, response) => {
        const finish = (status: number, body?: string) => {
          if (response.destroyed || response.writableEnded || response.headersSent) return;
          if (body === undefined) response.writeHead(status).end();
          else response.writeHead(status, { "Content-Type": "application/json" }).end(body);
        };
        response.setHeader("Cache-Control", "no-store");
        if (
          request.method !== "GET" ||
          request.url !== "/" ||
          request.headers.authorization !== token
        ) {
          finish(403);
          return;
        }
        void run(session).then(
          (value) => {
            if (!value) finish(503);
            else finish(200, JSON.stringify(value));
          },
          () => {
            finish(503);
          },
        );
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
      );
      const url = yield* Effect.tryPromise({
        try: () =>
          new Promise<string>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string")
                return reject("Missing credential endpoint");
              resolve(`http://127.0.0.1:${address.port}/`);
            });
          }),
        catch: (cause) =>
          new CodeCommitCliError({
            operation: "roleProvider",
            cwd,
            detail: "Could not start AWS role credential provider.",
            cause,
          }),
      });
      return {
        AWS_CONFIG_FILE: Redacted.make(config),
        AWS_SHARED_CREDENTIALS_FILE: Redacted.make(NodeOS.devNull),
        AWS_CONTAINER_CREDENTIALS_FULL_URI: Redacted.make(url),
        AWS_CONTAINER_AUTHORIZATION_TOKEN: Redacted.make(token),
      };
    }),
  });
  const readConfigureKey = Effect.fnUntraced(function* (profile: string, key: string) {
    const result = yield* configure(profile, "get", key);
    if (result.exitCode === 0) return result.stdout.trim();
    // `aws configure get` exits 1 with no stderr when the setting is simply unset.
    if (result.exitCode === 1 && result.stderr.trim() === "") return null;
    return yield* new CodeCommitCliError({
      operation: "roleCredentials",
      cwd,
      detail: result.stderr.trim() || `aws configure get ${key} exited with ${result.exitCode}.`,
    });
  });

  const usesEnvironmentSource = yield* Cache.makeWith(
    Effect.fn("CodeCommit.roleSourceChain")(function* (cacheKey: string) {
      const separator = cacheKey.indexOf("\0");
      const profile = separator < 0 ? cacheKey : cacheKey.slice(0, separator);
      // Follow source_profile without ever passing the host's keys into the agent.
      const seen = new Set<string>();
      let current = profile;
      while (true) {
        if (seen.has(current) || seen.size >= 10) return false;
        seen.add(current);
        const source = yield* readConfigureKey(current, "credential_source");
        if (source?.toLowerCase() === "environment") return true;
        const parent = yield* readConfigureKey(current, "source_profile");
        if (!parent || /^-|[\x00-\x1f]/u.test(parent)) return false;
        current = parent;
      }
    }),
    {
      capacity: 16,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? SOURCE_CHAIN_CACHE_TTL : Duration.zero),
    },
  );

  return Effect.fn("CodeCommit.roleEnvironment")(
    function* (profile: string) {
      const env = yield* HostProcess.Environment;
      if (!env.AWS_ACCESS_KEY_ID) return {};
      const cacheKey = `${profile}\0${env.AWS_CONFIG_FILE ?? ""}`;
      if (!(yield* Cache.get(usesEnvironmentSource, cacheKey))) return {};
      // ECS relative endpoints and token files take precedence even when set to "".
      // Force an unavailable profile instead of letting the agent use the host role.
      if (
        env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI !== undefined ||
        env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE !== undefined
      ) {
        return unavailableProfileEnvironment("t3-codecommit-conflicting-container-credentials");
      }
      return yield* ScopedCache.get(providers, profile);
    },
    Effect.orElseSucceed(() => ({})),
  );
});
