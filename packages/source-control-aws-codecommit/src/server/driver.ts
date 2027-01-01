import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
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

export const makeInstance = Effect.all({
  sourceControl: Provider.make,
  agentEnvironment: Effect.gen(function* () {
    const cli = yield* CodeCommitCli.CodeCommitCli;
    const { git, process } = yield* SourceControlHost;
    return Effect.fn("CodeCommit.agentEnvironment")(
      function* (cwd: string) {
        const { profile, region } = yield* cli.configuration;
        const remote = yield* git.resolvePrimaryRemoteName(cwd);
        const url = yield* git.readConfigValue(cwd, "remote." + remote + ".url");
        const target = url && remoteTarget(url);
        if (!target) return {};
        const inherited = yield* HostProcess.Environment;
        const usesEnvironmentCredentials = profile
          ? yield* process
              .run({
                operation: "CodeCommit.profileCredentialSource",
                command: "aws",
                cwd,
                args: [
                  "--no-cli-pager",
                  "--no-cli-auto-prompt",
                  "--profile",
                  profile,
                  "configure",
                  "get",
                  "credential_source",
                ],
                timeoutMs: 10000,
                maxOutputBytes: 4096,
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.map(
                  (result) =>
                    result.exitCode === 0 && result.stdout.trim().toLowerCase() === "environment",
                ),
                Effect.orElseSucceed(() => false),
              )
          : false;
        const credential = (name: string) =>
          usesEnvironmentCredentials ? (inherited[name] ?? "") : "";
        return {
          ...(profile
            ? {
                AWS_PROFILE: Redacted.make(profile),
                AWS_DEFAULT_PROFILE: Redacted.make(profile),
                AWS_ACCESS_KEY_ID: Redacted.make(credential("AWS_ACCESS_KEY_ID")),
                AWS_SECRET_ACCESS_KEY: Redacted.make(credential("AWS_SECRET_ACCESS_KEY")),
                AWS_SESSION_TOKEN: Redacted.make(credential("AWS_SESSION_TOKEN")),
                AWS_SECURITY_TOKEN: Redacted.make(credential("AWS_SECURITY_TOKEN")),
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
