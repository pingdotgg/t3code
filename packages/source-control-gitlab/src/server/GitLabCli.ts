import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";

import { GitRefName, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { SourceControlRepositoryVisibility } from "@t3tools/contracts/sourceControl";
import {
  VcsProcessExitError,
  type VcsError,
  type VcsProcessExitFailureKind,
} from "@t3tools/contracts/vcs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  decodeGitLabMergeRequestJson,
  decodeGitLabMergeRequestListJson,
  type NormalizedGitLabMergeRequestRecord,
  withSourceProjectPath,
} from "./gitLabMergeRequests.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

const DEFAULT_TIMEOUT_MS = 30_000;
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
/** How long a host's URL prefix is reused. */
const PREFIX_TTL = Duration.minutes(5);
/** How long reads reuse a path that only a 404 speaks for; see `ProjectPath`. */
const GUESSED_PATH_TTL = Duration.minutes(1);
/** A glab that cannot answer is asked again soon, but not by every read. */
const UNREADABLE_PREFIX_TTL = Duration.minutes(1);
// GitLab allows ~1M-character descriptions; glab's JSON escaping (`\u003c`) can grow one sixfold.
const MERGE_REQUEST_LIST_MAX_BYTES = 8_000_000;

const gitLabCliExecutionErrorContext = {
  operation: Schema.Literal("execute"),
  command: Schema.Literal("glab"),
  cwd: Schema.String,
  cause: Schema.Defect(),
};

const gitLabCliDecodeErrorContext = {
  command: Schema.Literal("glab"),
  cwd: Schema.String,
  cause: Schema.Defect(),
};

export class GitLabCliUnavailableError extends Schema.TaggedError<GitLabCliUnavailableError>()(
  "GitLabCliUnavailableError",
  gitLabCliExecutionErrorContext,
) {
  get detail(): string {
    return "GitLab CLI (`glab`) is required but not available on PATH.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabCliAuthenticationError extends Schema.TaggedError<GitLabCliAuthenticationError>()(
  "GitLabCliAuthenticationError",
  gitLabCliExecutionErrorContext,
) {
  get detail(): string {
    return "GitLab CLI is not authenticated. Run `glab auth login` and retry.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabCliRateLimitError extends Schema.TaggedError<GitLabCliRateLimitError>()(
  "GitLabCliRateLimitError",
  {
    ...gitLabCliExecutionErrorContext,
    /** One endpoint's own limit, such as search; the host still answers other requests. */
    endpointOnly: Schema.optional(Schema.Boolean),
  },
) {
  get detail(): string {
    return "GitLab API rate limit exceeded.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabMergeRequestNotFoundError extends Schema.TaggedError<GitLabMergeRequestNotFoundError>()(
  "GitLabMergeRequestNotFoundError",
  {
    ...gitLabCliExecutionErrorContext,
    reference: Schema.String,
  },
) {
  get detail(): string {
    return `Merge request ${this.reference} was not found. Check the MR number or URL and try again.`;
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }

  static fromVcsError(
    context: {
      readonly operation: "execute";
      readonly command: "glab";
      readonly cwd: string;
      readonly reference: string;
    },
    error: VcsError,
  ): GitLabCliError {
    if (error._tag === "VcsProcessExitError" && error.failureKind === "not-found") {
      return new GitLabMergeRequestNotFoundError({ ...context, cause: error });
    }

    return GitLabCliCommandError.fromVcsError(
      {
        operation: context.operation,
        command: context.command,
        cwd: context.cwd,
      },
      error,
    );
  }
}

export class GitLabCliCommandError extends Schema.TaggedError<GitLabCliCommandError>()(
  "GitLabCliCommandError",
  { ...gitLabCliExecutionErrorContext, userFacingDetail: Schema.optional(Schema.String) },
) {
  get detail(): string {
    return "GitLab CLI command failed.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }

  static fromVcsError(
    context: {
      readonly operation: "execute";
      readonly command: "glab";
      readonly cwd: string;
    },
    error: VcsError,
  ): GitLabCliError {
    return Match.valueTags(error, {
      VcsProcessSpawnError: (cause) => new GitLabCliUnavailableError({ ...context, cause }),
      VcsProcessExitError: (cause) => {
        switch (cause.failureKind) {
          case "authentication":
            return new GitLabCliAuthenticationError({ ...context, cause });
          case "rate-limited":
            return new GitLabCliRateLimitError({ ...context, cause });
          case "not-found":
          case "command-failed":
          case undefined:
            return new GitLabCliCommandError({ ...context, cause });
        }
      },
      VcsProcessTimeoutError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessStdinWriteError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessOutputReadError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessOutputLimitError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessMissingExitCodeError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsRepositoryDetectionError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsCheckpointStorageError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsUnsupportedOperationError: (cause) => new GitLabCliCommandError({ ...context, cause }),
    });
  }
}

export class GitLabMergeRequestListDecodeError extends Schema.TaggedError<GitLabMergeRequestListDecodeError>()(
  "GitLabMergeRequestListDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literal("listMergeRequests"),
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid MR list JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabMergeRequestDecodeError extends Schema.TaggedError<GitLabMergeRequestDecodeError>()(
  "GitLabMergeRequestDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literal("getMergeRequest"),
    reference: Schema.String,
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid merge request JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabRepositoryDecodeError extends Schema.TaggedError<GitLabRepositoryDecodeError>()(
  "GitLabRepositoryDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literals([
      "getRepositoryCloneUrls",
      "createRepository",
      "getDefaultBranch",
      "createMergeRequest",
    ]),
    repository: Schema.optional(Schema.String),
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid repository JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabNamespaceDecodeError extends Schema.TaggedError<GitLabNamespaceDecodeError>()(
  "GitLabNamespaceDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literal("createRepository"),
    namespacePath: Schema.String,
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid namespace JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabMergeRequestBodyReadError extends Schema.TaggedError<GitLabMergeRequestBodyReadError>()(
  "GitLabMergeRequestBodyReadError",
  {
    operation: Schema.Literal("createMergeRequest"),
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get detail(): string {
    return "The merge request description could not be read.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export const GitLabCliError = Schema.Union([
  GitLabCliUnavailableError,
  GitLabCliAuthenticationError,
  GitLabCliRateLimitError,
  GitLabMergeRequestNotFoundError,
  GitLabCliCommandError,
  GitLabMergeRequestListDecodeError,
  GitLabMergeRequestDecodeError,
  GitLabRepositoryDecodeError,
  GitLabNamespaceDecodeError,
  GitLabMergeRequestBodyReadError,
]);
export type GitLabCliError = typeof GitLabCliError.Type;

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

export interface GitLabProjectRef {
  readonly cwd: string;
  readonly host?: string | undefined;
  readonly repository: string;
}

/**
 * GitLab answers a web path and a private project the same way: 404. A "read" may guess that it
 * was a web path; a "write", and the permission check before it, may not.
 */
export type ProjectPathPurpose = "read" | "write";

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

    /**
     * The path GitLab's API knows `repository` by. A path taken from a web URL starts with the
     * URL prefix of a GitLab installed below one (`/gitlab/group/project`); the API's does not.
     * Can wait on glab, so a read goes through `onProjectRead`, which asks only after a 404.
     */
    readonly projectPath: (
      input: GitLabProjectRef,
      purpose: ProjectPathPurpose,
    ) => Effect.Effect<string, GitLabCliError>;

    /** What `projectPath` already found, else `repository` as given. Never waits on glab. */
    readonly knownProjectPath: (
      input: GitLabProjectRef,
      purpose: ProjectPathPurpose,
    ) => Effect.Effect<string>;

    /** Settles `repository` as the project's own path, once GitLab has answered for it. */
    readonly confirmProjectPath: (input: GitLabProjectRef) => Effect.Effect<void>;

    /** Drops the path found for `repository` when GitLab has nothing there either. */
    readonly forgetProjectPath: (input: GitLabProjectRef) => Effect.Effect<void>;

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
    }) => Effect.Effect<void, GitLabCliError>;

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

// The create-MR endpoint has no draft attribute; GitLab reads the draft marker from the title.
// Same markers and case rule as glab's `EnsureTitlePrefix`.
const draftTitle = (title: string) =>
  /^\s*(?:\[draft\]|\(draft\)|draft:)/i.test(title) ? title : `Draft: ${title}`;

const RawGitLabRepositoryCloneUrlsSchema = Schema.Struct({
  path_with_namespace: TrimmedNonEmptyString,
  web_url: TrimmedNonEmptyString,
  http_url_to_repo: TrimmedNonEmptyString,
  ssh_url_to_repo: TrimmedNonEmptyString,
});

const RawGitLabDefaultBranchSchema = Schema.Struct({
  default_branch: Schema.optional(Schema.NullOr(GitRefName)),
});

const decodeGitLabMergeRequestProject = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, path: TrimmedNonEmptyString })),
);

const decodeGitLabProjectPath = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ path_with_namespace: TrimmedNonEmptyString })),
);

const RawGitLabNamespaceSchema = Schema.Struct({
  id: Schema.Number,
});

const decodeGitLabRepositoryCloneUrls = Schema.decodeEffect(
  Schema.fromJsonString(RawGitLabRepositoryCloneUrlsSchema),
);
const decodeGitLabDefaultBranch = Schema.decodeEffect(
  Schema.fromJsonString(RawGitLabDefaultBranchSchema),
);
const decodeGitLabNamespace = Schema.decodeEffect(Schema.fromJsonString(RawGitLabNamespaceSchema));

function normalizeRepositoryCloneUrls(
  raw: typeof RawGitLabRepositoryCloneUrlsSchema.Type,
): GitLabRepositoryCloneUrls {
  return {
    nameWithOwner: raw.path_with_namespace,
    url: raw.web_url,
    sshUrl: raw.ssh_url_to_repo,
  };
}

function stateArgs(state: "open" | "closed" | "merged" | "all"): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return [];
    case "closed":
      return ["--closed"];
    case "merged":
      return ["--merged"];
    case "all":
      return ["--all"];
  }
}

function normalizeHeadSelector(headSelector: string): string {
  const trimmed = headSelector.trim();
  const ownerBranch = /^[^:]+:(.+)$/.exec(trimmed);
  return ownerBranch?.[1]?.trim() || trimmed;
}

function sourceRefName(input: {
  readonly headSelector: string;
  readonly source?: SourceControlProvider.SourceControlRefSelector;
}): string {
  return input.source?.refName ?? normalizeHeadSelector(input.headSelector);
}

function toSummaryWithOptionalUpdatedAt(
  record: GitLabMergeRequestSummary & {
    readonly updatedAt: Option.Option<DateTime.Utc>;
  },
): GitLabMergeRequestSummary {
  const { updatedAt, ...summary } = record;
  return Option.isSome(updatedAt) ? { ...summary, updatedAt } : summary;
}

function parseRepositoryPath(repository: string): {
  readonly namespacePath: string | null;
  readonly projectPath: string;
} {
  const parts: Array<string> = [];
  for (const part of repository.split("/")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
  }
  const projectPath = parts.at(-1) ?? repository.trim();
  const namespacePath = parts.length > 1 ? parts.slice(0, -1).join("/") : null;
  return { namespacePath, projectPath };
}

function parseRepositoryLookup(repository: string): {
  readonly host: string | null;
  readonly projectPath: string;
} {
  const trimmed = repository.trim();
  if (!/^https?:\/\//i.test(trimmed)) return { host: null, projectPath: repository };
  try {
    const url = new URL(trimmed);
    const projectPath = decodeURIComponent(url.pathname)
      .replace(/\/-(?:\/.*)?$/, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.git$/, "");
    return projectPath.length === 0
      ? { host: null, projectPath: repository }
      : { host: url.host, projectPath };
  } catch {
    return { host: null, projectPath: repository };
  }
}

// glab prints GitLab's sentence for an endpoint's own limit, such as search, without the status.
const isEndpointLimit = (stderr: string) =>
  stderr.toLowerCase().includes("too many times. try again later");

// glab prints a missing resource as `404 ... Not Found (HTTP 404)`, or just `HTTP 404` when the
// response has no message, and an expired OAuth login as an `invalid_grant` refresh failure
// without suggesting `glab auth login`.
// A bare "404" is not enough: connection errors echo the request URL, which can contain those digits.
const classifyGlabFailure = (stderr: string): VcsProcessExitFailureKind | null => {
  const normalized = stderr.toLowerCase();
  if (normalized.includes("glab auth login") || normalized.includes("invalid_grant")) {
    return "authentication";
  }

  if (isEndpointLimit(stderr)) {
    return "rate-limited";
  }

  if (normalized.includes("not found") || normalized.includes("http 404")) {
    return "not-found";
  }

  return null;
};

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

const pathSegments = (path: string) => path.split("/").filter((segment) => segment !== "");

/** `repository` below `prefix`, or null when it is not a `group/project` there. */
function withoutPrefix(repository: string, prefix: ReadonlyArray<string>): string | null {
  const segments = pathSegments(repository);
  return prefix.length > 0 &&
    segments.length >= prefix.length + 2 &&
    prefix.every((segment, index) => segment.toLowerCase() === segments[index]!.toLowerCase())
    ? segments.slice(prefix.length).join("/")
    : null;
}

interface ProjectPath {
  readonly path: string;
  /**
   * `settled` is known to be the project, and kept: losing access to it must not turn it into
   * another one. `guessed` has only a 404 to go by. `literal` is the path as given.
   */
  readonly basis: "settled" | "guessed" | "literal";
}
const projectKey = ({ cwd, host, repository }: GitLabProjectRef) =>
  JSON.stringify([cwd, host, repository.trim()]);

const parseProjectKey = (key: string) =>
  JSON.parse(key) as [cwd: string, host: string, repository: string];

export const isNotFound = (error: { readonly _tag: string; readonly cause?: unknown }) =>
  error._tag === "GitLabCliCommandError" &&
  isVcsProcessExitError(error.cause) &&
  error.cause.failureKind === "not-found";

/**
 * Reads the project by the path at hand, and looks for a URL prefix in it only when GitLab knows
 * no such project, so every other read costs nothing extra. Not for writes: `run` can run twice.
 */
export const onProjectRead = <A, E>(
  gitlab: Pick<GitLabCli["Service"], "projectPath" | "knownProjectPath" | "forgetProjectPath">,
  input: GitLabProjectRef,
  run: (repository: string) => Effect.Effect<A, E>,
  options: {
    readonly isNotFound: (error: E) => boolean;
    readonly fromCli: (error: GitLabCliError) => E;
    readonly purpose?: ProjectPathPurpose;
  },
): Effect.Effect<A, E> => {
  const purpose = options.purpose ?? "read";
  const literal = input.repository.trim();
  const runAt = (path: string) =>
    path === literal
      ? run(path)
      : run(path).pipe(
          Effect.tapError((error) =>
            options.isNotFound(error) ? gitlab.forgetProjectPath(input) : Effect.void,
          ),
        );
  return gitlab.knownProjectPath(input, purpose).pipe(
    Effect.flatMap((known) =>
      known !== literal
        ? runAt(known)
        : runAt(literal).pipe(
            Effect.catchIf(options.isNotFound, (error) =>
              gitlab.projectPath(input, purpose).pipe(
                Effect.mapError(options.fromCli),
                Effect.flatMap((path) => (path === literal ? Effect.fail(error) : runAt(path))),
              ),
            ),
          ),
    ),
  );
};

/** @public */
export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const defaultGitLabHost = defaultHost(environment);
  const defaultHostname = defaultGitLabHost.replace(/:\d+$/, "");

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
        notFoundDetail: "Merge request not found.",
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
    run(input, (error) =>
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

  const hostSetting = (host: string, key: string) =>
    execute({
      cwd: workingDirectory,
      callerNamedHost: host,
      args: ["config", "get", key, "--host", host],
    }).pipe(Effect.map((result) => result.stdout.trim()));

  // glab takes the prefix as `subfolder: gitlab` or as `api_host: code.example.com/gitlab`.
  const installationPrefixes = yield* Cache.makeWith(
    (host: string) =>
      Effect.all([hostSetting(host, "subfolder"), hostSetting(host, "api_host")], {
        concurrency: 2,
      }).pipe(
        Effect.map(([subfolder, apiHost]) =>
          subfolder === ""
            ? pathSegments(apiHost.replace(/^https?:\/\//i, "")).slice(1)
            : pathSegments(subfolder),
        ),
        Effect.orElseSucceed(() => null),
      ),
    {
      capacity: 32,
      timeToLive: (exit) =>
        !Exit.isSuccess(exit)
          ? Duration.zero
          : exit.value === null
            ? UNREADABLE_PREFIX_TTL
            : PREFIX_TTL,
    },
  );

  // An SSH remote never carries the web prefix and an HTTP remote always does.
  const remoteNaming = (cwd: string, host: string, repository: string) =>
    process
      .run({
        operation: "GitLabCli.remotes",
        command: "git",
        args: ["remote", "-v"],
        cwd,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result): "ssh" | "http" | null => {
          let named: "http" | null = null;
          for (const line of result.stdout.split("\n")) {
            const url = line.split("\t")[1]?.replace(/ \((?:fetch|push)\).*$/, "") ?? "";
            const path = SourceControlProvider.repositoryPathFromRemoteUrl(url);
            if (path?.toLowerCase() !== repository.toLowerCase()) continue;
            if (!/^https?:/i.test(url)) return "ssh";
            if (parseGitRemoteHost(url)?.host === host.toLowerCase()) named = "http";
          }
          return named;
        }),
        Effect.orElseSucceed(() => "ssh" as const),
      );

  const projectPaths = yield* Cache.makeWith(
    Effect.fnUntraced(function* (key: string): Effect.fn.Return<ProjectPath, GitLabCliError> {
      const [cwd, host, repository] = parseProjectKey(key);
      const prefix = yield* Cache.get(installationPrefixes, host);
      const unprefixed = prefix === null ? null : withoutPrefix(repository, prefix);
      if (unprefixed === null) return { path: repository, basis: "literal" };
      const remote = yield* remoteNaming(cwd, host, repository);
      if (remote === "ssh") return { path: repository, basis: "settled" };
      // A top-level group can share the prefix's name, so the path as given is the project if
      // GitLab has one there.
      return yield* execute({
        cwd,
        host,
        args: ["api", `projects/${encodeURIComponent(repository)}`],
      }).pipe(
        Effect.as<ProjectPath>({ path: repository, basis: "settled" }),
        Effect.catchIf(isNotFound, () =>
          Effect.succeed<ProjectPath>({
            path: unprefixed,
            basis: remote === "http" ? "settled" : "guessed",
          }),
        ),
      );
    }),
    {
      capacity: 1024,
      timeToLive: (exit) =>
        !Exit.isSuccess(exit) || exit.value.basis === "literal"
          ? Duration.zero
          : exit.value.basis === "guessed"
            ? GUESSED_PATH_TTL
            : Duration.infinity,
    },
  );

  const pathFor = (found: ProjectPath, repository: string, purpose: ProjectPathPurpose) =>
    purpose === "write" && found.basis === "guessed" ? repository : found.path;

  // Below a prefix a project has at least three segments, and gitlab.com has no prefix.
  const canHavePrefix = ({ host, repository }: GitLabProjectRef) =>
    host !== undefined && hostOf(host) !== "gitlab.com" && pathSegments(repository).length >= 3;

  const confirmProjectPath: GitLabCli["Service"]["confirmProjectPath"] = (input) =>
    canHavePrefix(input)
      ? Cache.set(projectPaths, projectKey(input), {
          path: input.repository.trim(),
          basis: "settled" as const,
        })
      : Effect.void;

  const forgetProjectPath: GitLabCli["Service"]["forgetProjectPath"] = (input) =>
    Cache.invalidate(projectPaths, projectKey(input));

  const knownProjectPath: GitLabCli["Service"]["knownProjectPath"] = (input, purpose) => {
    const repository = input.repository.trim();
    return canHavePrefix(input)
      ? Cache.getSuccess(projectPaths, projectKey(input)).pipe(
          Effect.map((known) =>
            Option.isSome(known) ? pathFor(known.value, repository, purpose) : repository,
          ),
        )
      : Effect.succeed(repository);
  };

  const projectPath: GitLabCli["Service"]["projectPath"] = Effect.fn("GitLabCli.projectPath")(
    function* (input, purpose) {
      const repository = input.repository.trim();
      if (!canHavePrefix(input)) return repository;
      const path = pathFor(yield* Cache.get(projectPaths, projectKey(input)), repository, purpose);
      // The result is not a web path, so nothing may take a second prefix off it.
      if (path !== repository) yield* confirmProjectPath({ ...input, repository: path });
      return path;
    },
  );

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
    projectPath,
    knownProjectPath,
    confirmProjectPath,
    forgetProjectPath,
    listMergeRequests: Effect.fn("GitLabCli.listMergeRequests")(function* (input) {
      const limit = input.limit ?? 20;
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
          ? yield* resolveSourceProjectPaths(input.cwd, decoded.success.records, sourceProjectPaths)
          : decoded.success.records;
        items.push(...records.map(toSummaryWithOptionalUpdatedAt));
        if (page * pageSize >= limit || decoded.success.rawCount < pageSize) break;
        page += 1;
      }
      return items.slice(0, limit);
    }),
    getMergeRequest: Effect.fn("GitLabCli.getMergeRequest")(function (input) {
      return executeMergeRequest({
        cwd: input.cwd,
        reference: input.reference,
        args: ["mr", "view", "--output", "json", "--", input.reference],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          Effect.sync(() => decodeGitLabMergeRequestJson(raw)).pipe(
            Effect.flatMap((decoded) => {
              if (!Result.isSuccess(decoded)) {
                return Effect.fail(
                  new GitLabMergeRequestDecodeError({
                    operation: "getMergeRequest",
                    command: "glab",
                    cwd: input.cwd,
                    reference: input.reference,
                    cause: decoded.failure,
                  }),
                );
              }

              return resolveSourceProjectPaths(input.cwd, [decoded.success], new Map()).pipe(
                Effect.map(([record]) => toSummaryWithOptionalUpdatedAt(record!)),
              );
            }),
          ),
        ),
      );
    }),
    getRepositoryCloneUrls: Effect.fn("GitLabCli.getRepositoryCloneUrls")(function (input) {
      const lookup = parseRepositoryLookup(input.repository);
      const host = lookup.host;
      return onProjectRead(
        { projectPath, knownProjectPath, forgetProjectPath },
        { cwd: input.cwd, host: host ?? undefined, repository: lookup.projectPath },
        (repository) =>
          execute({
            cwd: input.cwd,
            ...(host === null ? {} : { callerNamedHost: host }),
            args: [
              "api",
              ...(host === null ? [] : ["--hostname", host]),
              `projects/${encodeURIComponent(repository)}`,
            ],
          }),
        { isNotFound, fromCli: (error) => error },
      ).pipe(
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
      yield* execute({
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
    checkoutMergeRequest: Effect.fn("GitLabCli.checkoutMergeRequest")(function (input) {
      return executeMergeRequest({
        cwd: input.cwd,
        reference: input.reference,
        args: ["mr", "checkout", "--", input.reference],
      }).pipe(Effect.asVoid);
    }),
  });
});

export const layer = Layer.effect(GitLabCli, make);
