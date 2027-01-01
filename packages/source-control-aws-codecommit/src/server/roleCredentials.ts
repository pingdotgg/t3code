// oxlint-disable-next-line effecttsgo/node-builtin-import -- AWS container credentials require a loopback HTTP listener.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ScopedCache from "effect/ScopedCache";
import { CodeCommitCli, CodeCommitCliError } from "./CodeCommitCli.ts";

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
      const session = Effect.gen(function* () {
        if ((yield* cli.configuration).profile !== profile) return null;
        const result = yield* configure(profile, "export-credentials", "--format", "process");
        if (result.exitCode !== 0) return null;
        const parsed = decode(result.stdout);
        if (
          Option.isNone(parsed) ||
          !(Date.parse(parsed.value.Expiration) > (yield* Clock.currentTimeMillis))
        )
          return null;
        const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = parsed.value;
        if (AccessKeyId === (yield* HostProcess.Environment).AWS_ACCESS_KEY_ID) return null;
        return { AccessKeyId, SecretAccessKey, Token: SessionToken, Expiration };
      });
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      const server = NodeHttp.createServer((request, response) => {
        response.setHeader("Cache-Control", "no-store");
        if (
          request.method !== "GET" ||
          request.url !== "/" ||
          request.headers.authorization !== token
        ) {
          response.writeHead(403).end();
          return;
        }
        void run(session).then(
          (value) => {
            if (!value) response.writeHead(503).end();
            else
              response
                .writeHead(200, { "Content-Type": "application/json" })
                .end(JSON.stringify(value));
          },
          () => {
            response.writeHead(503).end();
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
  return Effect.fn("CodeCommit.roleEnvironment")(
    function* (profile: string) {
      const env = yield* HostProcess.Environment;
      if (!env.AWS_ACCESS_KEY_ID) return {};
      const source = yield* configure(profile, "get", "credential_source");
      if (source.exitCode !== 0 || source.stdout.trim().toLowerCase() !== "environment") return {};
      // ECS relative endpoints and token files take precedence over this provider.
      if (
        env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI !== undefined ||
        env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE !== undefined
      )
        return {};
      return yield* ScopedCache.get(providers, profile);
    },
    Effect.orElseSucceed(() => ({})),
  );
});
