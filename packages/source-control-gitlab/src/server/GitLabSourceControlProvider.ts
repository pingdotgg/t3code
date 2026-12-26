import {
  SourceControlProviderKind,
  SourceControlProviderError,
  type ChangeRequest,
} from "@t3tools/contracts/sourceControl";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  parseGitRemoteHost,
  projectChangeRequestHost,
  unknownRemoteProvider as unknownHostProvider,
} from "@t3tools/source-control-core/shared/definition";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabChangeRequestTemplate from "./gitLabChangeRequestTemplate.ts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  combinedAuthOutput,
  firstSafeAuthLine,
  matchFirst,
  parseCliHost,
  providerAuth,
  type SourceControlAuthProbeInput,
  type SourceControlCliDiscoverySpec,
  type SourceControlUnknownRemoteRefinementInput,
} from "@t3tools/source-control-core/server/discovery";
import {
  HOST_LINE_PATTERN,
  findAuthenticatedGitLabHost,
  parseGitLabAuthStatusHosts,
} from "./gitLabAuthStatus.ts";

const decodeLinkSubject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ title: Schema.String, description: Schema.NullOr(Schema.String) }),
  ),
);

const decodeProject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, path_with_namespace: Schema.String })),
);

function toChangeRequest(summary: GitLabCli.GitLabMergeRequestSummary): ChangeRequest {
  return {
    provider: SourceControlProviderKind.make("gitlab"),
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    ...(summary.headSha !== undefined ? { headSha: summary.headSha } : {}),
    state: summary.state ?? "open",
    ...(summary.isDraft === true ? { isDraft: true } : {}),
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    updatedAt: summary.updatedAt ?? Option.none(),
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}

function parseGitLabAuth(input: SourceControlAuthProbeInput) {
  const output = combinedAuthOutput(input);
  const authenticatedHost = findAuthenticatedGitLabHost(parseGitLabAuthStatusHosts(output));
  const account =
    authenticatedHost?.account ??
    matchFirst(output, [
      /Logged in to .* as\s+([^\s(]+)/iu,
      /Logged in to .* account\s+([^\s(]+)/iu,
      /account:\s*([^\s(]+)/iu,
    ]);
  const host = authenticatedHost?.host ?? parseCliHost(output);

  if (account) {
    return providerAuth({ status: "authenticated", account, host });
  }

  if (input.exitCode !== 0) {
    const detail = firstSafeAuthLine(output);
    return providerAuth({
      status: "unauthenticated",
      host,
      detail:
        detail && !HOST_LINE_PATTERN.test(detail)
          ? detail
          : "Run `glab auth login` to authenticate GitLab CLI.",
    });
  }

  return providerAuth({
    status: "unknown",
    host,
    detail: firstSafeAuthLine(output) ?? "GitLab CLI auth status could not be parsed.",
  });
}

const GITLAB_HOST_NOT_LOGGED_IN_PATTERN =
  /\bnot (?:been )?authenticated with glab\b|\bno gitlab instances? ha(?:s|ve) been authenticated\b/iu;

function refineUnknownGitLabRemote(input: SourceControlUnknownRemoteRefinementInput) {
  const host = input.context.provider.name.toLowerCase();
  const output = combinedAuthOutput(input.auth);
  const authenticated = parseGitLabAuthStatusHosts(output).some(
    (entry) => entry.account !== null && entry.host === host,
  );

  if (!authenticated) {
    return GITLAB_HOST_NOT_LOGGED_IN_PATTERN.test(output) ? null : undefined;
  }

  return {
    kind: SourceControlProviderKind.make("gitlab"),
    name: "GitLab Self-Hosted",
    baseUrl: input.context.provider.baseUrl,
  } as const;
}

/** The caller refines only an identity no host recognised, so its remote is on an unknown host. */
function unknownRemoteProvider(remoteUrl: string) {
  const remote = parseGitRemoteHost(remoteUrl);
  return remote === null ? null : unknownHostProvider(remote);
}

// A glab login confirms a self-hosted GitLab whose hostname does not identify its provider.
const confirmGitLabIdentity: NonNullable<
  SourceControlProvider.SourceControlProvider["Service"]["refineRepositoryIdentity"]
> = Effect.fn("GitLabSourceControlProvider.confirmGitLabIdentity")(function* ({
  identity,
  resolveContext,
}) {
  if (!identity.rootPath || (identity.provider !== undefined && identity.provider !== "unknown"))
    return identity;
  const provider = unknownRemoteProvider(identity.locator.remoteUrl);
  if (!provider) return identity;
  const context = yield* resolveContext({
    cwd: identity.rootPath,
    context: {
      provider,
      remoteName: identity.locator.remoteName,
      remoteUrl: identity.locator.remoteUrl,
    },
  });
  return context?.provider.kind === "gitlab"
    ? { ...identity, provider: SourceControlProviderKind.make("gitlab") }
    : identity;
});

export const discovery = {
  type: "cli",
  kind: SourceControlProviderKind.make("gitlab"),
  label: "GitLab",
  executable: "glab",
  versionArgs: ["--version"],
  // Without --all, glab 1.79+ checks only the current host unless that is gitlab.com; older
  // glab lists every host and rejects --all. --all waits on every host, so ask it only after
  // the current host reports signed out.
  authArgs: ["auth", "status"],
  // A probe that names no host covers every host glab has a login for, so it runs without the
  // environment token; the default host is asked with it last, by name.
  authRetryArgs: (environment) => [
    ["auth", "status", "--all"],
    ...(GitLabCli.hasEnvironmentToken(environment)
      ? [["auth", "status", "--hostname", GitLabCli.defaultHost(environment)]]
      : []),
  ],
  probeEnv: (args, environment) => {
    const named = args.indexOf("--hostname");
    return named !== -1 &&
      GitLabCli.hostOf(args[named + 1] ?? "") === GitLabCli.defaultHost(environment)
      ? {}
      : GitLabCli.WITHOUT_ENVIRONMENT_TOKEN;
  },
  // glab host matching requires the remote's exact spelling.
  remoteRefinementArgs: ({ provider, remoteUrl }) => {
    const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/]+)/iu.exec(remoteUrl.trim())?.[1];
    const remoteHost = authority
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : remoteUrl.trim().replace(/^[^@:/]+@/u, "");
    const host = remoteHost.toLowerCase().startsWith(provider.name.toLowerCase())
      ? remoteHost.slice(0, provider.name.length)
      : provider.name;
    return ["auth", "status", "--hostname", host];
  },
  parseAuth: parseGitLabAuth,
  refineUnknownRemote: refineUnknownGitLabRemote,
  installHint:
    "Install the GitLab command-line tool (`glab`) from https://gitlab.com/gitlab-org/cli or your package manager (for example `brew install glab`).",
} satisfies SourceControlCliDiscoverySpec;

export const make = Effect.gen(function* () {
  const gitlab = yield* GitLabCli.GitLabCli;
  const { git, process } = yield* SourceControlHost.SourceControlHost;

  const publishHost = Effect.fn("GitLabSourceControlProvider.publishHost")(
    function* ({ cwd }: { readonly cwd: string }) {
      const remotes = yield* process.run({
        operation: "GitLabSourceControlProvider.publishHost.remotes",
        command: "git",
        args: ["remote", "-v"],
        cwd,
      });
      if (remotes.stdout.trim()) {
        // glab can list every login for gitlab.com, even a single unrelated one. Only
        // trust a scoped result when the checkout points to that host alone.
        const hosts = new Set(
          remotes.stdout
            .trim()
            .split("\n")
            .map((line) => parseGitRemoteHost(line.split(/\s+/)[1] ?? "")?.host),
        );
        if (hosts.size !== 1 || hosts.has(undefined)) return null;
        const status = yield* process.run({
          operation: "GitLabSourceControlProvider.publishHost.status",
          command: "glab",
          args: discovery.authArgs,
          env: GitLabCli.WITHOUT_ENVIRONMENT_TOKEN,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 8_000,
          cwd,
        });
        const context = parseGitLabAuthStatusHosts(combinedAuthOutput(status));
        const host = context[0]?.host;
        if (context.length !== 1 || !host || status.stdoutTruncated || status.stderrTruncated) {
          return null;
        }
        return hosts.has(host) ? host : null;
      }
      const config = yield* gitlab.execute({ cwd, args: ["config", "get", "host"] });
      const host = config.stdout.trim() || "gitlab.com";
      return HOST_LINE_PATTERN.test(host) ? host : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const readLinkSubject = Effect.fn("GitLabSourceControlProvider.readLinkSubject")(function* (
    input: { readonly cwd: string; readonly url: URL },
    endpoint: string,
  ) {
    const result = yield* gitlab
      .execute({
        cwd: input.cwd,
        callerNamedHost: input.url.host,
        args: ["api", "--hostname", input.url.host, endpoint],
        timeoutMs: 3_000,
        maxOutputBytes: 32_000,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("gitlab"),
              operation: "resolveLink",
              cwd: input.cwd,
              detail: "The linked subject could not be read.",
              cause,
            }),
        ),
      );
    const subject = yield* decodeLinkSubject(result.stdout).pipe(
      Effect.mapError(
        (cause) =>
          new SourceControlProviderError({
            provider: SourceControlProviderKind.make("gitlab"),
            operation: "resolveLink.decode",
            cwd: input.cwd,
            detail: "The linked subject could not be read.",
            cause,
          }),
      ),
    );
    return { title: subject.title, body: subject.description };
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind: SourceControlProviderKind.make("gitlab"),
    // GitLab lists fork merge requests by source branch with no owner filter, so read a full page
    // once per branch. The first selector wins: GitManager puts `owner:branch` first for a fork
    // head, which tells the list to name fork source projects.
    headBranchProbe: ({ headSelectors }) => {
      const byBranch = new Map<string, string>();
      for (const selector of headSelectors) {
        const branch = SourceControlProvider.sourceBranch({ headSelector: selector });
        if (!byBranch.has(branch)) byBranch.set(branch, selector);
      }
      return { headSelectors: [...byBranch.values()], limit: 100 };
    },
    readChangeRequestTemplate: Effect.fn("GitLabSourceControlProvider.readChangeRequestTemplate")(
      function ({ cwd, treeish }) {
        return GitLabChangeRequestTemplate.detect(cwd, treeish, git.execute);
      },
    ),
    // Links name the project by its web address, which an SSH remote does not contain. Which part of
    // that address is the server's path is known only to the server, for an HTTPS remote too.
    refineRepositoryIdentity: Effect.fn("GitLabSourceControlProvider.refineRepositoryIdentity")(
      function* (input) {
        const identity = yield* confirmGitLabIdentity(input);
        const { displayName: path, locator, origin, provider } = identity;
        const host = projectChangeRequestHost(identity, "gitlab.com");
        if (provider !== "gitlab" || host === "gitlab.com" || !path) return identity;
        const isWebPath = !isSshRemoteUrl(locator.remoteUrl);
        // A web address below a path has at least three parts.
        if (isWebPath && path.split("/").length < 3) return identity;
        const project = yield* gitlab.projectOfRemote({ host, path, isWebPath });
        // Links find their project by host, so a server with another web host keeps its own.
        if (project?.webUrl.hostname !== host) {
          // Without the server's path, a fork's SSH `origin` keeps its name too.
          if (
            origin?.displayName &&
            isSshRemoteUrl(origin.remoteUrl ?? "") &&
            projectChangeRequestHost(origin, undefined) === host
          ) {
            yield* gitlab.keepRemoteName({ host, path: origin.displayName });
          }
          return identity;
        }
        const displayName = project.webUrl.pathname.slice(1);
        const refined = displayName.endsWith(`/${project.path}`)
          ? { ...identity, serverPath: displayName.slice(0, -project.path.length - 1) }
          : identity;
        // GitLab still answers to a moved project's old name, which its issues here are filed under.
        if (isWebPath || !GitLabCli.isNamedByRemote(project, { host, path })) return refined;
        return { ...refined, displayName, webUrl: project.webUrl.href };
      },
    ),
    resolveLink: (input) => {
      // Automatic enrichment must not send ambient CLI credentials to a host from message text.
      if (input.url.host !== "gitlab.com") return undefined;
      const match = /^\/(.+)\/-\/(merge_requests|issues)\/([1-9]\d*)(?:\/.*)?$/.exec(
        input.url.pathname,
      );
      if (!match) return undefined;
      return readLinkSubject(
        input,
        `projects/${encodeURIComponent(match[1]!)}/${match[2]}/${match[3]}`,
      );
    },
    listChangeRequests: Effect.fn("GitLabSourceControlProvider.listChangeRequests")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        return gitlab
          .listMergeRequests({
            cwd: input.cwd,
            headSelector: input.headSelector,
            ...(source ? { source } : {}),
            state: input.state,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.repository !== undefined ? { repository: input.repository } : {}),
          })
          .pipe(
            Effect.map((items) => items.map(toChangeRequest)),
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("gitlab"),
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
    getChangeRequest: Effect.fn("GitLabSourceControlProvider.getChangeRequest")(function (input) {
      return gitlab.getMergeRequest(input).pipe(
        Effect.map(toChangeRequest),
        Effect.mapError(
          (error) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("gitlab"),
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
    }),
    // `createChangeRequest` posts to the project glab resolves `:fullpath` to: GITLAB_REPO, else
    // glab's pick among the checkout's remotes, which prefers upstream over origin.
    createsChangeRequestsIn: Effect.fn("GitLabSourceControlProvider.createsChangeRequestsIn")(
      function* ({ cwd, repository }) {
        if (repository === null) return true;
        const readProject = (project: string) =>
          gitlab.execute({ cwd, args: ["api", `projects/${project}`] }).pipe(
            Effect.flatMap((result) => decodeProject(result.stdout.trim())),
            Effect.option,
          );
        const target = yield* readProject(":fullpath");
        if (Option.isNone(target)) return true;
        if (target.value.path_with_namespace.toLowerCase() === repository.toLowerCase()) {
          return true;
        }
        // A remote that still names a renamed project reaches it through GitLab's redirect.
        const remote = yield* readProject(encodeURIComponent(repository));
        return Option.isSome(remote) && remote.value.id === target.value.id;
      },
    ),
    createsDraftChangeRequests: true,
    createChangeRequest: Effect.fn("GitLabSourceControlProvider.createChangeRequest")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        return gitlab
          .createMergeRequest({
            cwd: input.cwd,
            baseBranch: input.baseRefName,
            headSelector: input.headSelector,
            ...(source ? { source } : {}),
            ...(input.target ? { target: input.target } : {}),
            title: input.title,
            bodyFile: input.bodyFile,
            ...(input.draft === true ? { draft: true } : {}),
          })
          .pipe(
            Effect.map((created) => (created === undefined ? undefined : toChangeRequest(created))),
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("gitlab"),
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
    getRepositoryCloneUrls: Effect.fn("GitLabSourceControlProvider.getRepositoryCloneUrls")(
      function (input) {
        return gitlab.getRepositoryCloneUrls(input).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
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
    createRepository: Effect.fn("GitLabSourceControlProvider.createRepository")(function* (input) {
      if (input.expectedHost && (yield* publishHost(input)) !== input.expectedHost) {
        const detail =
          "The GitLab destination could not be confirmed. Reopen the publish dialog and try again.";
        return yield* new SourceControlProviderError({
          provider: discovery.kind,
          operation: "createRepository",
          cwd: input.cwd,
          detail,
          cause: { userFacingDetail: detail },
        });
      }
      return yield* gitlab.createRepository(input).pipe(
        Effect.mapError(
          (error) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("gitlab"),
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
    }),
    publishHost,
    getDefaultBranch: Effect.fn("GitLabSourceControlProvider.getDefaultBranch")(function (input) {
      return gitlab.getDefaultBranch(input).pipe(
        Effect.mapError(
          (error) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("gitlab"),
              operation: "getDefaultBranch",
              command: error.command,
              cwd: input.cwd,
              detail: error.detail,
              cause: error,
            }),
        ),
      );
    }),
    checkoutChangeRequest: Effect.fn("GitLabSourceControlProvider.checkoutChangeRequest")(
      function (input) {
        return gitlab.checkoutMergeRequest(input).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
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
        );
      },
    ),
  });
});
