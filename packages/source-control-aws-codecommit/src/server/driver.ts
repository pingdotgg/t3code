import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import {
  providerAuth,
  probeSourceControlProvider,
  type SourceControlManagedCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";

import { definition, gitHost, remoteTarget } from "../shared/definition.ts";
import * as CodeCommitCli from "./CodeCommitCli.ts";
import * as Provider from "./AwsCodeCommitSourceControlProvider.ts";
import * as PullRequests from "./PullRequestProvider.ts";

const decodeSession = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      AccessKeyId: Schema.NonEmptyString,
      SecretAccessKey: Schema.NonEmptyString,
      SessionToken: Schema.NonEmptyString,
      Expiration: Schema.NonEmptyString,
    }),
  ),
);

export const makeInstance = Effect.all({
  sourceControl: Provider.make,
  agentEnvironment: Effect.gen(function* () {
    const cli = yield* CodeCommitCli.CodeCommitCli;
    const { git, process } = yield* SourceControlHost;
    // AWS_PROFILE alone lets inherited keys bypass AssumeRole. Only the explicitly
    // selected CLI profile may use the parent keys to obtain a temporary session.
    const roleSession = Effect.fn("CodeCommit.roleSession")(
      function* (cwd: string, profile: string, region: string) {
        if (!(yield* HostProcess.Environment).AWS_ACCESS_KEY_ID) return null;
        const configure = (...args: string[]) =>
          process.run({
            operation: "CodeCommit.roleSession",
            command: "aws",
            cwd,
            args: [
              "--no-cli-pager",
              "--no-cli-auto-prompt",
              "--profile",
              profile,
              "--region",
              region,
              "configure",
              ...args,
            ],
            timeoutMs: 10000,
            maxOutputBytes: 32768,
            allowNonZeroExit: true,
          });
        const source = yield* configure("get", "credential_source");
        if (source.exitCode !== 0 || source.stdout.trim().toLowerCase() !== "environment")
          return null;
        const result = yield* configure("export-credentials", "--format", "process");
        return result.exitCode === 0 ? Option.getOrNull(decodeSession(result.stdout)) : null;
      },
      Effect.orElseSucceed(() => null),
    );
    return Effect.fn("CodeCommit.agentEnvironment")(
      function* (cwd: string) {
        const { profile, region } = yield* cli.configuration;
        const remote = yield* git.resolvePrimaryRemoteName(cwd);
        const url = yield* git.readConfigValue(cwd, "remote." + remote + ".url");
        const target = url && remoteTarget(url);
        if (!target) return {};
        const session = profile ? yield* roleSession(cwd, profile, target.region) : null;
        return {
          ...(profile
            ? {
                AWS_PROFILE: Redacted.make(profile),
                AWS_DEFAULT_PROFILE: Redacted.make(profile),
                AWS_ACCESS_KEY_ID: Redacted.make(session?.AccessKeyId ?? ""),
                AWS_SECRET_ACCESS_KEY: Redacted.make(session?.SecretAccessKey ?? ""),
                AWS_SESSION_TOKEN: Redacted.make(session?.SessionToken ?? ""),
                AWS_SECURITY_TOKEN: Redacted.make(""),
              }
            : {}),
          AWS_REGION: Redacted.make(target.region || region),
        };
      },
      Effect.orElseSucceed(() => ({})),
    );
  }),
  discovery: Effect.gen(function* () {
    const host = yield* SourceControlHost;
    const cli = yield* CodeCommitCli.CodeCommitCli;
    const base = {
      kind: definition.kind,
      label: definition.label,
      installHint: "Install AWS CLI v2 and configure a profile with CodeCommit access.",
    };
    return {
      ...base,
      type: "managed-cli",
      probe: Effect.fn("CodeCommit.probe")(function* (cwd: string) {
        const config = yield* cli.configuration.pipe(Effect.option);
        if (config._tag === "None")
          return {
            ...base,
            executable: "aws",
            status: "available" as const,
            version: Option.none<string>(),
            detail: Option.none<string>(),
            auth: providerAuth({
              status: "unknown",
              detail: "Check the configured AWS profile and region.",
            }),
          };
        const settings = config.value;
        return yield* probeSourceControlProvider({
          cwd,
          process: host.process,
          spec: {
            ...base,
            type: "cli",
            executable: "aws",
            versionArgs: ["--version"],
            authArgs: [
              ...(settings?.profile ? ["--profile", settings.profile] : []),
              ...(settings.region ? ["--region", settings.region] : []),
              "sts",
              "get-caller-identity",
              "--query",
              "Arn",
              "--output",
              "text",
              "--no-cli-pager",
              "--no-cli-auto-prompt",
            ],
            parseAuth: ({ exitCode, stdout }) =>
              exitCode === 0 && stdout.trim().startsWith("arn:")
                ? providerAuth({
                    status: "authenticated",
                    ...(settings.region ? { host: gitHost(settings.region) } : {}),
                    account: stdout.trim().split("/").at(-1)!,
                  })
                : providerAuth({
                    status: "unauthenticated",
                    detail: "Check your AWS CLI profile and credentials.",
                  }),
          },
        });
      }),
      refineUnknownRemote: () => Effect.succeed(null),
    } satisfies SourceControlManagedCliDiscoverySpec;
  }),
  pullRequests: PullRequests.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, CodeCommitCli.layer),
});
