import {
  SourceControlProviderKind,
  SourceControlProviderError,
  type ChangeRequest,
} from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AzureDevOpsChangeRequestTemplate from "./azureDevOpsChangeRequestTemplate.ts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import { definition } from "../shared/definition.ts";
import type { NormalizedAzureDevOpsPullRequestRecord } from "./azureDevOpsPullRequests.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";
import {
  combinedAuthOutput,
  firstSafeAuthLine,
  providerAuth,
  type SourceControlAuthProbeInput,
  type SourceControlCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";

const decodeExtensionUser = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ providerDisplayName: Schema.String })),
);

function parseAzureAuth(input: SourceControlAuthProbeInput) {
  const account = input.stdout.trim().split(/\r?\n/)[0]?.trim();

  if (input.exitCode !== 0) {
    return providerAuth({
      status: "unauthenticated",
      detail:
        firstSafeAuthLine(combinedAuthOutput(input)) ?? "Run `az login` to authenticate Azure CLI.",
    });
  }

  // `authArgs` prints a bare name; the `az devops` retry prints JSON and may be for any server.
  const extensionUser = decodeExtensionUser(input.stdout);
  if (Option.isSome(extensionUser)) {
    return providerAuth({
      status: "authenticated",
      account: extensionUser.value.providerDisplayName,
    });
  }

  if (account !== undefined && account.length > 0) {
    return providerAuth({
      status: "authenticated",
      account,
      host: "dev.azure.com",
    });
  }

  return providerAuth({
    status: "unknown",
    host: "dev.azure.com",
    detail: "Azure CLI account status could not be parsed.",
  });
}

export const discovery = {
  type: "cli",
  kind: SourceControlProviderKind.make("azure-devops"),
  label: "Azure DevOps",
  executable: "az",
  // `az --version` asks the network whether a newer CLI exists (~2 s); `az version` stays local
  // (~0.25 s), and its YAML starts with the `azure-cli: <version>` line discovery shows.
  versionArgs: ["version", "--output", "yaml"],
  authArgs: ["account", "show", "--query", "user.name", "-o", "tsv"],
  // Azure DevOps Server has no `az login` account, only the token `az devops login` stores. The
  // extension uses it on the default organization; a server older than this version negotiates down.
  // Detection would first send the token to whatever host the server directory's remote names.
  authRetryArgs: () => [
    [
      "devops",
      "invoke",
      "--area",
      "Location",
      "--resource",
      "connectionData",
      "--detect",
      "false",
      "--api-version",
      "6.0-preview",
      "--query",
      "authenticatedUser",
      "--output",
      "json",
    ],
  ],
  authRetryTimeoutMs: 15_000,
  // Without the extension, `az devops` would download and install it.
  probeEnv: () => ({ AZURE_EXTENSION_USE_DYNAMIC_INSTALL: "no" }),
  probeTimeoutMs: AzureDevOpsCli.AZ_TIMEOUT_MS,
  parseAuth: parseAzureAuth,
  installHint:
    "Install the Azure command-line tools (`az`), then enable Azure DevOps support with `az extension add --name azure-devops`.",
} satisfies SourceControlCliDiscoverySpec;

/** The organization `az devops` falls back to, from the variable or file `az` itself reads. */
const readDefaultOrganization = Effect.fn("AzureDevOpsSourceControlProvider.defaultOrganization")(
  function* (fileSystem: FileSystem.FileSystem) {
    const env = yield* HostProcess.Environment;
    if (env.AZURE_DEVOPS_EXT_DEFAULTS_ORGANIZATION !== undefined)
      return env.AZURE_DEVOPS_EXT_DEFAULTS_ORGANIZATION;
    const azureDirectory = env.AZURE_CONFIG_DIR || `${yield* HostProcess.HomeDirectory}/.azure`;
    const directory = env.AZURE_DEVOPS_EXT_CONFIG_DIR || `${azureDirectory}/azuredevops`;
    const config = yield* fileSystem
      .readFileString(`${directory}/config`)
      .pipe(Effect.orElseSucceed(() => ""));
    return /^organization[ \t]*[=:][ \t]*(\S+)/imu.exec(config)?.[1] ?? "";
  },
);

/** `az devops` starts a process and calls a server, so it waits for a self-hosted organization. */
export const makeDiscovery = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return {
    ...discovery,
    authRetryWhen: readDefaultOrganization(fileSystem).pipe(
      Effect.map(
        (organization) =>
          URL.canParse(organization) && recognizeRemoteWith(definition, organization) === null,
      ),
    ),
  } satisfies SourceControlCliDiscoverySpec;
});

/**
 * The repository name a remote ends in; `az` takes it decoded and finds org and project itself.
 * Azure clone URLs carry no `.git` suffix, so a trailing `.git` is part of the name.
 */
function repositoryNameFromRemote(remoteUrl: string): string | null {
  const path = URL.parse(remoteUrl.trim())?.pathname ?? remoteUrl.trim();
  const encoded = path.replace(/\/+$/u, "").split(/[/:]/u).at(-1);
  if (!encoded) return null;
  let name = encoded;
  try {
    name = decodeURIComponent(encoded);
  } catch {}
  // `az` replaces any argument value starting with `@` by the contents of that local file.
  return name.startsWith("@") ? null : name;
}

/** The remote T3 selected, which scopes `az` instead of the checkout's primary remote. */
const remoteOf = (input: { readonly context?: { readonly remoteUrl: string } | undefined }) =>
  input.context === undefined ? {} : { remoteUrl: input.context.remoteUrl };

function toChangeRequest(summary: NormalizedAzureDevOpsPullRequestRecord): ChangeRequest {
  return {
    provider: SourceControlProviderKind.make("azure-devops"),
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    ...(summary.headSha !== undefined ? { headSha: summary.headSha } : {}),
    state: summary.state,
    ...(summary.isDraft === true ? { isDraft: true } : {}),
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    updatedAt: summary.updatedAt,
    isCrossRepository: summary.isCrossRepository,
  };
}

export const make = Effect.gen(function* () {
  const azure = yield* AzureDevOpsCli.AzureDevOpsCli;
  const { git } = yield* SourceControlHost.SourceControlHost;

  return SourceControlProvider.SourceControlProvider.of({
    kind: SourceControlProviderKind.make("azure-devops"),
    // Azure lists fork pull requests by source branch with no owner filter, so read a full page.
    headBranchProbe: ({ headSelectors }) => ({
      headSelectors: headSelectors.filter((selector) => !selector.includes(":")),
      limit: 100,
    }),
    readChangeRequestTemplate: Effect.fn(
      "AzureDevOpsSourceControlProvider.readChangeRequestTemplate",
    )(
      function* ({ cwd }) {
        // Azure uses the repository default branch even when the PR targets another branch.
        const remoteName = yield* git.resolvePrimaryRemoteName(cwd);
        const defaultRef = yield* git.execute({
          operation: "AzureDevOpsSourceControlProvider.resolveDefaultBranch",
          cwd,
          args: ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
        });
        return yield* AzureDevOpsChangeRequestTemplate.detect(
          cwd,
          defaultRef.stdout.replace(/\r?\n$/, ""),
          git.execute,
        );
      },
      Effect.orElseSucceed(() => Option.none()),
    ),
    listChangeRequests: Effect.fn("AzureDevOpsSourceControlProvider.listChangeRequests")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        return azure
          .listPullRequests({
            cwd: input.cwd,
            ...remoteOf(input),
            headSelector: input.headSelector,
            ...(source !== undefined ? { source } : {}),
            state: input.state,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          })
          .pipe(
            Effect.map((items) => items.map(toChangeRequest)),
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("azure-devops"),
                  operation: "listChangeRequests",
                  command: error.command,
                  cwd: input.cwd,
                  reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.headSelector,
                  ),
                  detail: error.detail,
                  cause: error,
                }),
            ),
          );
      },
    ),
    getChangeRequest: Effect.fn("AzureDevOpsSourceControlProvider.getChangeRequest")(
      function (input) {
        return azure
          .getPullRequest({ cwd: input.cwd, reference: input.reference, ...remoteOf(input) })
          .pipe(
            Effect.map(toChangeRequest),
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("azure-devops"),
                  operation: "getChangeRequest",
                  command: error.command,
                  cwd: input.cwd,
                  reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.reference,
                  ),
                  detail: error.detail,
                  cause: error,
                }),
            ),
          );
      },
    ),
    createsDraftChangeRequests: true,
    createChangeRequest: Effect.fn("AzureDevOpsSourceControlProvider.createChangeRequest")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        return azure
          .createPullRequest({
            cwd: input.cwd,
            ...remoteOf(input),
            baseBranch: input.baseRefName,
            headSelector: input.headSelector,
            ...(source !== undefined ? { source } : {}),
            ...(input.target !== undefined ? { target: input.target } : {}),
            title: input.title,
            bodyFile: input.bodyFile,
            ...(input.draft === true ? { draft: true } : {}),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("azure-devops"),
                  operation: "createChangeRequest",
                  command: error.command,
                  cwd: input.cwd,
                  reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.headSelector,
                  ),
                  detail: error.detail,
                  cause: error,
                }),
            ),
          );
      },
    ),
    getRepositoryCloneUrls: Effect.fn("AzureDevOpsSourceControlProvider.getRepositoryCloneUrls")(
      function (input) {
        return azure
          .getRepositoryCloneUrls({
            cwd: input.cwd,
            repository: input.repository,
            ...remoteOf(input),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("azure-devops"),
                  operation: "getRepositoryCloneUrls",
                  command: error.command,
                  cwd: input.cwd,
                  repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.repository,
                  ),
                  detail: error.detail,
                  cause: error,
                }),
            ),
          );
      },
    ),
    createRepository: Effect.fn("AzureDevOpsSourceControlProvider.createRepository")(
      function (input) {
        return azure.createRepository(input).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("azure-devops"),
                operation: "createRepository",
                command: error.command,
                cwd: input.cwd,
                repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.repository,
                ),
                detail: error.detail,
                cause: error,
              }),
          ),
        );
      },
    ),
    getDefaultBranch: Effect.fn("AzureDevOpsSourceControlProvider.getDefaultBranch")(
      function (input) {
        const remoteUrl = input.context?.remoteUrl;
        const repository = remoteUrl === undefined ? null : repositoryNameFromRemote(remoteUrl);
        if (remoteUrl === undefined || repository === null) return Effect.succeed(null);
        return azure.getDefaultBranch({ cwd: input.cwd, repository, remoteUrl }).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("azure-devops"),
                operation: "getDefaultBranch",
                command: error.command,
                cwd: input.cwd,
                detail: error.detail,
                cause: error,
              }),
          ),
        );
      },
    ),
    // `az repos pr checkout` ignores git failures: in a single-branch clone its checkout fails
    // and its pull then merges the pull request into the current branch.
    checkoutChangeRequest: Effect.fn("AzureDevOpsSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const pullRequest = yield* azure.getPullRequest({
          cwd: input.cwd,
          reference: input.reference,
          ...remoteOf(input),
        });
        if (pullRequest.isCrossRepository)
          return yield* new SourceControlProviderError({
            provider: SourceControlProviderKind.make("azure-devops"),
            operation: "checkoutChangeRequest",
            cwd: input.cwd,
            reference: SourceControlProvider.transportSafeSourceControlErrorValue(input.reference),
            detail: "Checking out an Azure DevOps pull request from a fork is not supported.",
          });
        const branch = pullRequest.headRefName;
        const remoteBranch = {
          cwd: input.cwd,
          remoteName: input.context?.remoteName ?? "origin",
          remoteBranch: branch,
        };
        // An existing branch is only switched to; the caller advances it without losing commits.
        if ((yield* git.listLocalBranchNames(input.cwd)).includes(branch))
          yield* git.fetchRemoteTrackingBranch(remoteBranch);
        else yield* git.fetchRemoteBranch({ ...remoteBranch, localBranch: branch });
        yield* git.switchRef({ cwd: input.cwd, refName: branch });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((error) =>
            error._tag === "SourceControlProviderError"
              ? error
              : new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("azure-devops"),
                  operation: "checkoutChangeRequest",
                  command: error.command,
                  cwd: input.cwd,
                  reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.reference,
                  ),
                  detail: error.detail,
                  cause: error,
                }),
          ),
        ),
    ),
  });
});
