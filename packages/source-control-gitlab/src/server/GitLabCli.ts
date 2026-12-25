import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";

import {
  VcsProcessExitError,
  type SourceControlRepositoryVisibility,
  type VcsError,
} from "@t3tools/contracts";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as GitLabCredentials from "./GitLabCredentials.ts";
import * as GitLabHttpApi from "./GitLabHttpApi.ts";
import {
  argsNeedFullPath,
  classifyGlabFailure,
  isEndpointLimit,
  decodeGitLabDefaultBranch,
  decodeGitLabMergeRequestProject,
  decodeGitLabNamespace,
  decodeGitLabProjectPath,
  decodeGitLabRepositoryCloneUrls,
  draftTitle,
  hostnameFromArgs,
  normalizeRepositoryCloneUrls,
  parseMrNumber,
  parseRemoteLines,
  parseRepositoryLookup,
  parseRepositoryPath,
  restStateParam,
  sourceRefName,
  stateArgs,
  toSummaryWithOptionalUpdatedAt,
} from "./gitLabCliHelpers.ts";
import {
  GITLAB_RESOURCE_NOT_FOUND,
  GitLabCliAuthenticationError,
  GitLabCliCommandError,
  GitLabCliRateLimitError,
  GitLabMergeRequestDecodeError,
  GitLabMergeRequestListDecodeError,
  GitLabMergeRequestNotFoundError,
  GitLabRepositoryDecodeError,
  GitLabNamespaceDecodeError,
  GitLabMergeRequestBodyReadError,
  type GitLabCliError,
} from "./gitLabCliErrors.ts";
import { definition } from "../shared/definition.ts";
import {
  decodeGitLabMergeRequestJson,
  decodeGitLabMergeRequestListJson,
  type NormalizedGitLabMergeRequestRecord,
  withSourceProjectPath,
} from "./gitLabMergeRequests.ts";

export * from "./gitLabCliErrors.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
// GitLab allows ~1M-character descriptions; glab's JSON escaping (`\u003c`) can grow one sixfold.
const MERGE_REQUEST_LIST_MAX_BYTES = 8_000_000;
const decodeJsonArray = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

export interface GitLabMergeRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headSha?: string;
  readonly state?: "open" | "closed" | "merged";
  readonly isDraft?: boolean;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly updatedAt?: Option.Option<DateTime.Utc>;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

export interface GitLabRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
}

export class GitLabCli extends Context.Service<
  GitLabCli,
  {
    readonly execute: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      /** A host named in the arguments instead of through `host`. See `ENVIRONMENT_TOKEN_VARIABLES`. */
      readonly callerNamedHost?: string | undefined;
      readonly args: ReadonlyArray<string>;
      readonly timeoutMs?: number;
      /** Keeps sensitive payloads out of argv. */
      readonly stdin?: string;
      readonly maxOutputBytes?: number;
    }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, GitLabCliError>;

    readonly listMergeRequests: (input: {
      readonly cwd: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly state: "open" | "closed" | "merged" | "all";
      readonly limit?: number;
      /** `group/project` to list from instead of the project glab resolves for the checkout. */
      readonly repository?: string;
    }) => Effect.Effect<ReadonlyArray<GitLabMergeRequestSummary>, GitLabCliError>;

    readonly getMergeRequest: (input: {
      readonly cwd: string;
      readonly reference: string;
    }) => Effect.Effect<GitLabMergeRequestSummary, GitLabCliError>;

    readonly getRepositoryCloneUrls: (input: {
      readonly cwd: string;
      readonly repository: string;
    }) => Effect.Effect<GitLabRepositoryCloneUrls, GitLabCliError>;

    readonly createRepository: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly visibility: SourceControlRepositoryVisibility;
      readonly expectedHost?: string;
    }) => Effect.Effect<GitLabRepositoryCloneUrls, GitLabCliError>;

    readonly createMergeRequest: (input: {
      readonly cwd: string;
      readonly baseBranch: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly target?: SourceControlProvider.SourceControlRefSelector;
      readonly title: string;
      readonly bodyFile: string;
      readonly draft?: boolean;
    }) => Effect.Effect<GitLabMergeRequestSummary | undefined, GitLabCliError>;

    readonly getDefaultBranch: (input: {
      readonly cwd: string;
    }) => Effect.Effect<string | null, GitLabCliError>;

    readonly checkoutMergeRequest: (input: {
      readonly cwd: string;
      readonly reference: string;
      readonly force?: boolean;
    }) => Effect.Effect<void, GitLabCliError>;
  }
>()("@t3tools/source-control-gitlab/server/GitLabCli") {}

/**
 * These are the login for glab's default host (GITLAB_HOST, else gitlab.com). glab would use
 * them for whichever host a command resolves to, so a command for any other host runs without
 * them and uses that host's own `glab auth login`.
 */
const ENVIRONMENT_TOKEN_VARIABLES = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] as const;
export const WITHOUT_ENVIRONMENT_TOKEN = Object.fromEntries(
  ENVIRONMENT_TOKEN_VARIABLES.map((name) => [name, ""]),
);

export const hasEnvironmentToken = (environment: NodeJS.ProcessEnv) =>
  ENVIRONMENT_TOKEN_VARIABLES.some((name) => environment[name]?.trim());

export const defaultHost = (environment: NodeJS.ProcessEnv) =>
  hostOf(environment.GITLAB_HOST?.trim() || "gitlab.com");

export const hostOf = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/\/.*$/, "");

/** @public */
export const make = Effect.gen(function* () {
  const { process, git } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const credentialsOpt = yield* Effect.serviceOption(GitLabCredentials.GitLabCredentials);
  const httpApiOpt = yield* Effect.serviceOption(GitLabHttpApi.GitLabHttpApi);
  const defaultGitLabHost = defaultHost(environment);
  const defaultHostname = defaultGitLabHost.replace(/:\d+$/, "");

  const checkoutRemoteInfo = (cwd: string) =>
    process
      .run({
        operation: "GitLabCli.remotes",
        command: "git",
        args: ["remote", "-v"],
        cwd,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) => parseRemoteLines(result.stdout)),
        Effect.orElseSucceed(() => null),
      );

  const resolveHttpTarget = Effect.fn("GitLabCli.resolveHttpTarget")(function* (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly callerNamedHost?: string | undefined;
    readonly args: ReadonlyArray<string>;
    readonly requireFullPath?: boolean;
  }): Effect.fn.Return<
    {
      readonly credential: GitLabCredentials.GitLabCredential;
      readonly httpApi: GitLabHttpApi.GitLabHttpApi["Service"];
      readonly fullPath: string | undefined;
    } | null,
    GitLabCliError
  > {
    if (Option.isNone(credentialsOpt) || Option.isNone(httpApiOpt)) return null;
    const credentials = credentialsOpt.value;
    const httpApi = httpApiOpt.value;
    const explicitHost = input.host ?? input.callerNamedHost ?? hostnameFromArgs(input.args);
    const needsRemoteInfo =
      explicitHost === undefined || input.requireFullPath === true || argsNeedFullPath(input.args);
    const configuredHosts =
      explicitHost === undefined ? yield* credentials.listConfiguredHosts : [];
    if (
      explicitHost === undefined &&
      !credentials.hasEnvironmentToken &&
      configuredHosts.length === 0
    ) {
      return null;
    }
    const remoteInfo = needsRemoteInfo ? yield* checkoutRemoteInfo(input.cwd) : null;
    const targetHost = explicitHost ?? remoteInfo?.host ?? credentials.defaultHost;
    const resolved = yield* credentials.resolve(targetHost).pipe(
      Effect.mapError(
        (cause) =>
          new GitLabCliAuthenticationError({
            operation: "execute",
            command: "glab",
            cwd: input.cwd,
            cause,
          }),
      ),
    );
    if (Option.isNone(resolved)) return null;
    return { credential: resolved.value, httpApi, fullPath: remoteInfo?.path };
  });

  // With no host named, glab picks one from the checkout's remotes.
  const checkoutHasOtherHost = (cwd: string) =>
    process
      .run({
        operation: "GitLabCli.remotes",
        command: "git",
        args: ["remote", "-v"],
        cwd,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) =>
          result.stdout.split("\n").some((line) => {
            const remote = parseGitRemoteHost(line.trim().split(/\s+/)[1] ?? "");
            return remote !== null && remote.hostname !== defaultHostname;
          }),
        ),
        Effect.orElseSucceed(() => true),
      );

  // Untraced: every caller is a named `GitLabCli.*` span already.
  const run = Effect.fnUntraced(function* (
    input: Parameters<GitLabCli["Service"]["execute"]>[0],
    mapError: (error: VcsError) => GitLabCliError,
  ) {
    const namedHosts = [input.host, input.callerNamedHost].filter((host) => host !== undefined);
    const withholdToken =
      namedHosts.length > 0
        ? namedHosts.some((host) => hostOf(host) !== defaultGitLabHost)
        : hasEnvironmentToken(environment) && (yield* checkoutHasOtherHost(input.cwd));
    // The process error drops stderr, so note here which limit refused the request.
    let endpointOnly = false;
    return yield* process
      .run({
        operation: "GitLabCli.execute",
        command: "glab",
        args: input.args,
        cwd: input.cwd,
        env: {
          // glab may otherwise prefer a different checkout remote.
          ...(input.host === undefined ? {} : { GITLAB_HOST: input.host }),
          ...(withholdToken ? WITHOUT_ENVIRONMENT_TOKEN : {}),
        },
        classifyFailure: (stderr) => {
          endpointOnly = isEndpointLimit(stderr);
          return classifyGlabFailure(stderr);
        },
        notFoundDetail: GITLAB_RESOURCE_NOT_FOUND,
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      })
      .pipe(
        Effect.mapError((cause) => {
          const error = mapError(cause);
          return endpointOnly && error._tag === "GitLabCliRateLimitError"
            ? new GitLabCliRateLimitError({
                operation: error.operation,
                command: error.command,
                cwd: error.cwd,
                cause,
                endpointOnly,
              })
            : error;
        }),
      );
  });

  const execute: GitLabCli["Service"]["execute"] = (input) =>
    input.args[0] === "api"
      ? resolveHttpTarget(input).pipe(
          Effect.flatMap((target) =>
            target !== null
              ? target.httpApi.executeApi({
                  cwd: input.cwd,
                  credential: target.credential,
                  args: input.args,
                  stdin: input.stdin,
                  timeoutMs: input.timeoutMs,
                  maxOutputBytes: input.maxOutputBytes,
                  fullPath: target.fullPath,
                })
              : run(input, (error) =>
                  GitLabCliCommandError.fromVcsError(
                    { operation: "execute", command: "glab", cwd: input.cwd },
                    error,
                  ),
                ),
          ),
        )
      : run(input, (error) =>
          GitLabCliCommandError.fromVcsError(
            { operation: "execute", command: "glab", cwd: input.cwd },
            error,
          ),
        );

  const executeMergeRequest = (input: {
    readonly cwd: string;
    readonly reference: string;
    readonly args: ReadonlyArray<string>;
  }) => {
    // glab takes the host from a merge request URL, not from the checkout.
    const callerNamedHost = /^https?:\/\//i.test(input.reference)
      ? hostOf(input.reference)
      : undefined;
    return run({ ...input, callerNamedHost }, (error) =>
      GitLabMergeRequestNotFoundError.fromVcsError(
        {
          operation: "execute",
          command: "glab",
          cwd: input.cwd,
          reference: input.reference,
        },
        error,
      ),
    );
  };

  // glab's MR JSON names a fork's source project only by `source_project_id`.
  const resolveSourceProjectPaths = Effect.fn("GitLabCli.resolveSourceProjectPaths")(function* (
    cwd: string,
    records: ReadonlyArray<NormalizedGitLabMergeRequestRecord>,
    paths: Map<number, string | null>,
  ) {
    const ids = new Set<number>();
    for (const record of records) {
      const id = record.unresolvedSourceProjectId;
      if (id !== undefined && !paths.has(id)) ids.add(id);
    }
    yield* Effect.forEach(
      ids,
      (id) =>
        execute({ cwd, args: ["api", `projects/${id}`] }).pipe(
          Effect.flatMap((result) => decodeGitLabProjectPath(result.stdout.trim())),
          Effect.map((project) => project.path_with_namespace),
          Effect.orElseSucceed(() => null),
          Effect.map((path) => void paths.set(id, path)),
        ),
      { concurrency: 8, discard: true },
    );
    return records.map((record) =>
      record.unresolvedSourceProjectId === undefined
        ? record
        : withSourceProjectPath(record, paths.get(record.unresolvedSourceProjectId) ?? null),
    );
  });

  return GitLabCli.of({
    execute,
    listMergeRequests: Effect.fn("GitLabCli.listMergeRequests")(function* (input) {
      const limit = input.limit ?? 20;
      const httpTarget = yield* resolveHttpTarget({
        cwd: input.cwd,
        args: [],
        requireFullPath: true,
      });
      if (httpTarget !== null) {
        const items: GitLabMergeRequestSummary[] = [];
        const sourceProjectPaths = input.source?.owner ? new Map<number, string | null>() : null;
        const pageSize = Math.min(limit, 100);
        let page = 1;
        const stateValue = restStateParam(input.state);
        while (items.length < limit) {
          const params = new URLSearchParams({
            source_branch: sourceRefName(input),
            per_page: String(pageSize),
            page: String(page),
          });
          if (stateValue !== null) params.set("state", stateValue);
          const result = yield* httpTarget.httpApi.executeApi({
            cwd: input.cwd,
            credential: httpTarget.credential,
            args: ["api", `projects/:fullpath/merge_requests?${params.toString()}`],
            fullPath: httpTarget.fullPath,
            maxOutputBytes: MERGE_REQUEST_LIST_MAX_BYTES,
          });
          const raw = result.stdout.trim();
          if (raw.length === 0) break;
          const decoded = decodeGitLabMergeRequestListJson(raw);
          if (result.stdoutTruncated || !Result.isSuccess(decoded)) {
            return yield* new GitLabMergeRequestListDecodeError({
              operation: "listMergeRequests",
              command: "glab",
              cwd: input.cwd,
              cause: Result.isFailure(decoded) ? decoded.failure : "MR list output was truncated",
            });
          }
          const records = sourceProjectPaths
            ? yield* resolveSourceProjectPaths(input.cwd, decoded.success, sourceProjectPaths)
            : decoded.success;
          items.push(...records.map(toSummaryWithOptionalUpdatedAt));
          const entries = decodeJsonArray(raw);
          if (
            page * pageSize >= limit ||
            (Exit.isSuccess(entries) && entries.value.length < pageSize)
          ) {
            break;
          }
          page += 1;
        }
        return items.slice(0, limit);
      }
      let pageSize = limit;
      let page = 1;
      const items: GitLabMergeRequestSummary[] = [];
      const sourceProjectPaths = input.source?.owner ? new Map<number, string | null>() : null;
      while (items.length < limit) {
        // `glab mr list --repo` resolves a bare path on glab's default host; `glab api` keeps
        // the checkout's host, and lists the same JSON.
        const args =
          input.repository === undefined
            ? [
                "mr",
                "list",
                "--source-branch",
                sourceRefName(input),
                ...stateArgs(input.state),
                "--per-page",
                String(pageSize),
                ...(page > 1 ? ["--page", String(page)] : []),
                "--output",
                "json",
              ]
            : [
                "api",
                `projects/${encodeURIComponent(input.repository)}/merge_requests?${new URLSearchParams(
                  {
                    source_branch: sourceRefName(input),
                    state: input.state === "open" ? "opened" : input.state,
                    per_page: String(pageSize),
                    page: String(page),
                  },
                )}`,
              ];
        const result = yield* execute({
          cwd: input.cwd,
          args,
          maxOutputBytes: MERGE_REQUEST_LIST_MAX_BYTES,
        });
        if (result.stdoutTruncated && pageSize > 1) {
          pageSize = Math.max(1, Math.floor(pageSize / 2));
          page = 1;
          items.length = 0;
          continue;
        }
        const raw = result.stdout.trim();
        if (raw.length === 0) break;
        const decoded = decodeGitLabMergeRequestListJson(raw);
        if (result.stdoutTruncated || !Result.isSuccess(decoded)) {
          return yield* new GitLabMergeRequestListDecodeError({
            operation: "listMergeRequests",
            command: "glab",
            cwd: input.cwd,
            cause: Result.isFailure(decoded) ? decoded.failure : "MR list output was truncated",
          });
        }
        // Only a fork head can match a fork's merge request, so other lookups skip the API calls.
        const records = sourceProjectPaths
          ? yield* resolveSourceProjectPaths(input.cwd, decoded.success, sourceProjectPaths)
          : decoded.success;
        items.push(...records.map(toSummaryWithOptionalUpdatedAt));
        // Count raw entries: the decoder drops invalid ones, which would end paging early.
        const entries = decodeJsonArray(raw);
        if (
          page * pageSize >= limit ||
          (Exit.isSuccess(entries) && entries.value.length < pageSize)
        ) {
          break;
        }
        page += 1;
      }
      return items.slice(0, limit);
    }),
    getMergeRequest: Effect.fn("GitLabCli.getMergeRequest")(function* (input) {
      const callerNamedHost = /^https?:\/\//i.test(input.reference)
        ? hostOf(input.reference)
        : undefined;
      const httpTarget = yield* resolveHttpTarget({
        cwd: input.cwd,
        callerNamedHost,
        args: [],
        requireFullPath: callerNamedHost === undefined,
      });
      const raw = yield* httpTarget !== null
        ? Effect.gen(function* () {
            let project = ":fullpath";
            let iid = parseMrNumber(input.reference);
            if (/^https?:\/\//i.test(input.reference)) {
              const parsed = (() => {
                try {
                  return definition.parseChangeRequestUrl(new URL(input.reference));
                } catch {
                  return null;
                }
              })();
              if (parsed !== null) {
                project = encodeURIComponent(parsed.repository);
                iid = parsed.number;
              }
            }
            if (iid === null) {
              return yield* new GitLabMergeRequestNotFoundError({
                operation: "execute",
                command: "glab",
                cwd: input.cwd,
                reference: input.reference,
                cause: new Error(`Invalid merge request reference ${input.reference}`),
              });
            }
            const res = yield* httpTarget.httpApi
              .executeApi({
                cwd: input.cwd,
                credential: httpTarget.credential,
                args: ["api", `projects/${project}/merge_requests/${iid}`],
                fullPath: httpTarget.fullPath,
              })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "GitLabCliCommandError" &&
                  isVcsProcessExitError(error.cause) &&
                  error.cause.failureKind === "not-found"
                    ? new GitLabMergeRequestNotFoundError({
                        operation: "execute",
                        command: "glab",
                        cwd: input.cwd,
                        reference: input.reference,
                        cause: error.cause,
                      })
                    : error,
                ),
              );
            return res.stdout.trim();
          })
        : executeMergeRequest({
            cwd: input.cwd,
            reference: input.reference,
            args: ["mr", "view", "--output", "json", "--", input.reference],
          }).pipe(Effect.map((result) => result.stdout.trim()));
      const decoded = decodeGitLabMergeRequestJson(raw);
      if (!Result.isSuccess(decoded)) {
        return yield* new GitLabMergeRequestDecodeError({
          operation: "getMergeRequest",
          command: "glab",
          cwd: input.cwd,
          reference: input.reference,
          cause: decoded.failure,
        });
      }
      const [record] = yield* resolveSourceProjectPaths(input.cwd, [decoded.success], new Map());
      return toSummaryWithOptionalUpdatedAt(record!);
    }),
    getRepositoryCloneUrls: Effect.fn("GitLabCli.getRepositoryCloneUrls")(function (input) {
      const { host, projectPath } = parseRepositoryLookup(input.repository);
      return execute({
        cwd: input.cwd,
        ...(host === null ? {} : { callerNamedHost: host }),
        args: [
          "api",
          ...(host === null ? [] : ["--hostname", host]),
          `projects/${encodeURIComponent(projectPath)}`,
        ],
      }).pipe(
        Effect.mapError((error) => {
          if (
            error._tag !== "GitLabCliCommandError" ||
            !isVcsProcessExitError(error.cause) ||
            error.cause.failureKind !== "not-found"
          )
            return error;
          return new GitLabCliCommandError({
            ...error,
            cause: error.cause,
            userFacingDetail: SourceControlProvider.repositoryNotFoundDetail(input.repository),
          });
        }),
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabRepositoryCloneUrls(raw).pipe(
            Effect.mapError(
              (cause) =>
                new GitLabRepositoryDecodeError({
                  operation: "getRepositoryCloneUrls",
                  command: "glab",
                  cwd: input.cwd,
                  repository: input.repository,
                  cause,
                }),
            ),
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createRepository: Effect.fn("GitLabCli.createRepository")(function (input) {
      const { namespacePath, projectPath } = parseRepositoryPath(input.repository);
      // glab rejects ports and IPv6 in --hostname but accepts them in GITLAB_HOST.
      const useEnvironment = input.expectedHost?.includes(":");
      const api =
        input.expectedHost && !useEnvironment ? ["api", "--hostname", input.expectedHost] : ["api"];
      // Pinning the default must not relax the checkout's environment-token precautions.
      const target = {
        cwd: input.cwd,
        host: useEnvironment ? input.expectedHost : undefined,
        callerNamedHost: input.expectedHost === defaultGitLabHost ? undefined : input.expectedHost,
      };
      const namespaceId: Effect.Effect<number | null, GitLabCliError> = namespacePath
        ? execute({
            ...target,
            args: [...api, `namespaces/${encodeURIComponent(namespacePath)}`],
          }).pipe(
            Effect.map((result) => result.stdout.trim()),
            Effect.flatMap((raw) =>
              decodeGitLabNamespace(raw).pipe(
                Effect.mapError(
                  (cause) =>
                    new GitLabNamespaceDecodeError({
                      operation: "createRepository",
                      command: "glab",
                      cwd: input.cwd,
                      namespacePath,
                      cause,
                    }),
                ),
              ),
            ),
            Effect.map((namespace) => namespace.id),
          )
        : Effect.succeed(null);

      return namespaceId.pipe(
        Effect.flatMap((resolvedNamespaceId) =>
          execute({
            ...target,
            args: [
              ...api,
              "--method",
              "POST",
              "projects",
              "--raw-field",
              `path=${projectPath}`,
              "--raw-field",
              `name=${projectPath}`,
              "--raw-field",
              `visibility=${input.visibility}`,
              ...(resolvedNamespaceId === null
                ? []
                : ["--raw-field", `namespace_id=${resolvedNamespaceId}`]),
            ],
          }),
        ),
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabRepositoryCloneUrls(raw).pipe(
            Effect.mapError(
              (cause) =>
                new GitLabRepositoryDecodeError({
                  operation: "createRepository",
                  command: "glab",
                  cwd: input.cwd,
                  repository: input.repository,
                  cause,
                }),
            ),
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createMergeRequest: Effect.fn("GitLabCli.createMergeRequest")(function* (input) {
      // A confined glab (Snap) has a private /tmp, so it cannot open the server's body file.
      const description = yield* fileSystem.readFileString(input.bodyFile).pipe(
        Effect.mapError(
          (cause) =>
            new GitLabMergeRequestBodyReadError({
              operation: "createMergeRequest",
              command: "glab",
              cwd: input.cwd,
              cause,
            }),
        ),
      );
      let project = ":fullpath";
      let targetProjectId: number | undefined;
      if (input.source?.repository || input.source?.owner) {
        const result = yield* execute({ cwd: input.cwd, args: ["api", "projects/:fullpath"] });
        const targetProject = yield* decodeGitLabMergeRequestProject(result.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitLabRepositoryDecodeError({
                operation: "createMergeRequest",
                command: "glab",
                cwd: input.cwd,
                cause,
              }),
          ),
        );
        project = encodeURIComponent(
          input.source.repository ?? `${input.source.owner}/${targetProject.path}`,
        );
        targetProjectId = targetProject.id;
      }
      const { stdout } = yield* execute({
        cwd: input.cwd,
        args: [
          "api",
          "--method",
          "POST",
          `projects/${project}/merge_requests`,
          "--raw-field",
          `source_branch=${sourceRefName(input)}`,
          "--raw-field",
          `target_branch=${input.target?.refName ?? input.baseBranch}`,
          ...(targetProjectId === undefined
            ? []
            : ["--raw-field", `target_project_id=${targetProjectId}`]),
          "--raw-field",
          `title=${input.draft === true ? draftTitle(input.title) : input.title}`,
          "--field",
          "description=@-",
        ],
        stdin: description,
      });
      // Creation already succeeded. An unreadable reply falls back to branch lookup.
      const decoded = decodeGitLabMergeRequestJson(stdout.trim());
      return Result.isSuccess(decoded) ? decoded.success : undefined;
    }),
    getDefaultBranch: Effect.fn("GitLabCli.getDefaultBranch")(function (input) {
      return execute({
        cwd: input.cwd,
        args: ["api", "projects/:fullpath"],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabDefaultBranch(raw).pipe(
            Effect.mapError(
              (cause) =>
                new GitLabRepositoryDecodeError({
                  operation: "getDefaultBranch",
                  command: "glab",
                  cwd: input.cwd,
                  cause,
                }),
            ),
          ),
        ),
        Effect.map((value) => value.default_branch ?? null),
      );
    }),
    checkoutMergeRequest: Effect.fn("GitLabCli.checkoutMergeRequest")(function* (input) {
      return yield* executeMergeRequest({
        cwd: input.cwd,
        reference: input.reference,
        args: ["mr", "checkout", "--", input.reference],
      }).pipe(
        Effect.asVoid,
        Effect.catchTags({
          GitLabCliUnavailableError: Effect.fnUntraced(function* (unavailableError) {
            const iid = parseMrNumber(input.reference);
            if (iid === null) return yield* unavailableError;
            const remoteName = yield* git
              .resolvePrimaryRemoteName(input.cwd)
              .pipe(Effect.orElseSucceed(() => "origin"));
            const ref = `refs/merge-requests/${iid}/head`;
            const localBranch = `mr-${iid}`;
            const toCmdError = (cause: unknown) =>
              new GitLabCliCommandError({
                operation: "execute",
                command: "glab",
                cwd: input.cwd,
                cause,
              });
            yield* git
              .execute({
                operation: "GitLabCli.checkoutMergeRequest.fetch",
                cwd: input.cwd,
                args: ["fetch", remoteName, ref],
              })
              .pipe(Effect.mapError(toCmdError));
            yield* git
              .execute({
                operation: "GitLabCli.checkoutMergeRequest.checkout",
                cwd: input.cwd,
                args: ["checkout", "-B", localBranch, "FETCH_HEAD"],
              })
              .pipe(Effect.mapError(toCmdError));
          }),
        }),
      );
    }),
  });
});

export const layer = Layer.effect(GitLabCli, make);
