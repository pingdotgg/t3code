import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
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
import * as RoleCredentials from "./roleCredentials.ts";
import * as PullRequests from "./PullRequestProvider.ts";

export const makeInstance = Effect.all({
  sourceControl: Provider.make,
  agentEnvironment: Effect.gen(function* () {
    const cli = yield* CodeCommitCli.CodeCommitCli;
    const { git } = yield* SourceControlHost;
    const roleEnvironment = yield* RoleCredentials.make;
    const clearedKeys = {
      AWS_ACCESS_KEY_ID: Redacted.make(""),
      AWS_SECRET_ACCESS_KEY: Redacted.make(""),
      AWS_SESSION_TOKEN: Redacted.make(""),
      AWS_SECURITY_TOKEN: Redacted.make(""),
      AWS_WEB_IDENTITY_TOKEN_FILE: Redacted.make(""),
      AWS_ROLE_ARN: Redacted.make(""),
      AWS_ROLE_SESSION_NAME: Redacted.make(""),
    };
    return Effect.fn("CodeCommit.agentEnvironment")(function* (
      cwd: string,
    ): Effect.fn.Return<Readonly<Record<string, Redacted.Redacted<string>>>> {
      const config = yield* cli.configuration.pipe(Effect.option);
      if (Option.isNone(config)) {
        return {
          ...clearedKeys,
          ...RoleCredentials.unavailableProfileEnvironment("t3-codecommit-invalid-settings"),
        };
      }
      const { profile, region } = config.value;
      const remoteUrl = yield* git.resolvePrimaryRemoteName(cwd).pipe(
        Effect.flatMap((remote) => git.readConfigValue(cwd, "remote." + remote + ".url")),
        Effect.option,
      );
      if (Option.isNone(remoteUrl) || !remoteUrl.value) {
        return profile
          ? {
              ...clearedKeys,
              ...RoleCredentials.unavailableProfileEnvironment(
                "t3-codecommit-remote-lookup-failed",
              ),
            }
          : {};
      }
      const target = remoteTarget(remoteUrl.value);
      if (!target) return profile ? clearedKeys : {};
      return {
        ...(profile
          ? {
              AWS_PROFILE: Redacted.make(profile),
              AWS_DEFAULT_PROFILE: Redacted.make(profile),
              ...clearedKeys,
              ...(yield* roleEnvironment(profile)),
            }
          : {}),
        AWS_REGION: Redacted.make(target.region || region),
      };
    });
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
