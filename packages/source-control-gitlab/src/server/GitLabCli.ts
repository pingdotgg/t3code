import { repositoryLabel } from "@t3tools/contracts/environment";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A driver is built without the Path service.
import * as NodePath from "node:path";

import {
  GitRefName,
  TrimmedNonEmptyString,
  trimAsciiWhitespace,
} from "@t3tools/contracts/baseSchemas";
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
const RESOURCE_NOT_FOUND = "GitLab project or resource not found.";
/** An API route below a project named by its encoded path rather than its id. */
const PROJECT_ROUTE = /^projects\/([^/?]+%2F[^/?]+)/iu;
/** A `subfolder`, or an `api_host` with a path, in glab's YAML settings. */
const PATH_SETTING =
  /^[^#\n]*\b(?:subfolder["']?:[^\S\n]*(?!["']{2})[^\s#]|api_host["']?:[^\S\n]*["']?(?:https?:\/\/)?[^\s"'/#]+\/[^\s"'#])/imu;
/** glab prefers a checkout's own `api_host` to a global one, also where it has no path. */
const CHECKOUT_PATH_SETTING = /\b(?:subfolder|api_host)\b/u;
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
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

export class GitLabCliTimeoutError extends Schema.TaggedError<GitLabCliTimeoutError>()(
  "GitLabCliTimeoutError",
  { ...gitLabCliExecutionErrorContext, timeoutMs: Schema.Number },
) {
  get detail(): string {
    return `GitLab CLI command timed out after ${this.timeoutMs}ms.`;
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabCliCommandError extends Schema.TaggedError<GitLabCliCommandError>()(
  "GitLabCliCommandError",
  { ...gitLabCliExecutionErrorContext, userFacingDetail: Schema.optional(Schema.String) },
) {
  get detail(): string {
    // Use the classified failure, never the upstream text, which can include credentials.
    return isVcsProcessExitError(this.cause) && this.cause.failureKind === "not-found"
      ? RESOURCE_NOT_FOUND
      : "GitLab CLI command failed.";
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
      VcsProcessTimeoutError: (cause) =>
        new GitLabCliTimeoutError({ ...context, timeoutMs: cause.timeoutMs, cause }),
      VcsProcessStdinWriteError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessOutputReadError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessOutputLimitError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessMissingExitCodeError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsRepositoryDetectionError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsCheckpointSizeLimitError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsCheckpointLinkRemovalError: (cause) => new GitLabCliCommandError({ ...context, cause }),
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
  GitLabCliTimeoutError,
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
     * The path `host` is mounted below, `gitlab` for `https://host/gitlab/team/app`; empty when it
     * has none. A checkout at `cwd` can have its own.
     */
    readonly serverPath: (input: {
      readonly cwd?: string | undefined;
      readonly host: string;
    }) => Effect.Effect<string, GitLabCliError>;

    /** The API's name for `repository`, which is named as its web address does. */
    readonly apiProjectPath: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly repository: string;
    }) => Effect.Effect<string, GitLabCliError>;

    /** The name `glab` saved the login for `host:port` under, which may leave out the port. */
    readonly loginHost: (host: string) => Effect.Effect<string>;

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

/** glab reads a number with Unicode padding as a branch name. */
function mergeRequestArgument(reference: string): string {
  return /^#?(\d+)$/.exec(reference.trim())?.[1] ?? reference;
}

function normalizeHeadSelector(headSelector: string): string {
  const trimmed = trimAsciiWhitespace(headSelector);
  const ownerBranch = /^[^:]+:([^\r\n]+)$/.exec(trimmed);
  return trimAsciiWhitespace(ownerBranch?.[1] ?? "") || trimmed;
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

const SavedLogin = Schema.NullishOr(Schema.Record(Schema.String, Schema.Unknown));
const decodeSavedLogin = Schema.decodeUnknownEffect(SavedLogin);
const decodeSavedLogins = Schema.decodeUnknownEffect(
  Schema.Struct({ hosts: Schema.Record(Schema.String, Schema.Unknown) }),
);

/** `glab auth logout` keeps the entry and its `api_host`, and drops these. */
const isLoggedIn = (login: typeof SavedLogin.Type) =>
  Boolean(
    login?.token ||
    login?.job_token ||
    login?.use_keyring === true ||
    login?.use_keyring === "true",
  );

class ServerPathKey extends Data.Class<{ readonly cwd: string; readonly host: string }> {}

/** @public */
export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const defaultGitLabHost = defaultHost(environment);
  const defaultHostname = defaultGitLabHost.replace(/:\d+$/, "");
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;

  // Where glab looks for its config, in its order. It runs in the checkout, so a relative
  // folder is a different one there.
  const platformConfigHome =
    platform === "darwin"
      ? `${home}/Library/Application Support`
      : platform === "win32"
        ? environment.LOCALAPPDATA || `${home}/AppData/Local`
        : `${home}/.config`;
  const systemConfigHomes =
    environment.XDG_CONFIG_DIRS ||
    (platform === "darwin"
      ? `${home}/Library/Preferences:/Library/Application Support:/Library/Preferences`
      : platform === "win32"
        ? `${environment.ProgramData};${environment.APPDATA}`
        : "/etc/xdg");
  const isFullPath = (directory: string) =>
    platform === "win32" ? /^(?:[a-z]:[\\/]|\\\\)/i.test(directory) : directory.startsWith("/");
  const xdgConfigHome = environment.XDG_CONFIG_HOME ?? "";
  const configDirectories = (
    environment.GLAB_CONFIG_DIR
      ? [environment.GLAB_CONFIG_DIR]
      : [
          `${home}/.config/glab-cli`,
          `${isFullPath(xdgConfigHome) ? xdgConfigHome : platformConfigHome}/glab-cli`,
          ...systemConfigHomes
            .split(platform === "win32" ? ";" : ":")
            .map((directory) => `${directory}/glab-cli`),
        ]
  ).filter(isFullPath);

  // Reads the file because `glab config get` lets GITLAB_API_HOST answer and contacts gitlab.com.
  // The file holds tokens, so its errors are dropped unread.
  const loginHost = Effect.fnUntraced(
    function* (host: string) {
      const hostname = host.replace(/:\d+$/, "");
      const usesEnvironmentToken = host === defaultGitLabHost && hasEnvironmentToken(environment);
      if (hostname === host || usesEnvironmentToken || configDirectories.length === 0) return host;
      const text = yield* Effect.firstSuccessOf(
        configDirectories.map((directory) => fileSystem.readFileString(`${directory}/config.yml`)),
      );
      const { parse } = yield* Effect.promise(() => import("yaml"));
      const saved = yield* Effect.try({
        try: (): unknown => parse(text, { logLevel: "error" }),
        catch: () => "unreadable config" as const,
      });
      const { hosts } = yield* decodeSavedLogins(saved);
      const exact = yield* decodeSavedLogin(hosts[host]);
      const login = yield* decodeSavedLogin(hosts[hostname]);
      const reachesHost = typeof login?.api_host === "string" && hostOf(login.api_host) === host;
      return !isLoggedIn(exact) && isLoggedIn(login) && reachesHost ? hostname : host;
    },
    (effect, host) => Effect.orElseSucceed(effect, () => host),
  );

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
        notFoundDetail: RESOURCE_NOT_FOUND,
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

  const runCommand: GitLabCli["Service"]["execute"] = (input) =>
    run(input, (error) =>
      GitLabCliCommandError.fromVcsError(
        { operation: "execute", command: "glab", cwd: input.cwd },
        error,
      ),
    );

  // Most servers have no path, and a look into glab's settings file tells so without starting glab.
  // Only glab knows which of its settings apply to a host, so it is asked in every other case.
  const mayHavePath = Effect.gen(function* () {
    const { GITLAB_SUBFOLDER, GITLAB_API_HOST, GLAB_CONFIG_DIR, XDG_CONFIG_HOME } = environment;
    if (GITLAB_SUBFOLDER || GITLAB_API_HOST || GLAB_CONFIG_DIR) return true;
    const read = (directory: string) =>
      fileSystem.readFileString(`${directory}/glab-cli/config.yml`).pipe(
        Effect.map((text) => (PATH_SETTING.test(text) ? "path" : "none")),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("missing")),
        Effect.orElseSucceed(() => "path"),
      );
    const settings = yield* Effect.forEach(
      [XDG_CONFIG_HOME || `${home}/.config`, `${home}/Library/Application Support`],
      read,
    );
    return !settings.includes("none") || settings.includes("path");
  });

  // `glab config set` writes to the checkout's own Git directory unless told otherwise. Almost no
  // checkout has such settings, so all others share one answer for each host.
  const checkoutsWithPathSetting = yield* Cache.make({
    capacity: 512,
    timeToLive: Duration.minutes(15),
    lookup: Effect.fnUntraced(
      function* (cwd: string) {
        const found = <A>(read: Effect.Effect<A, PlatformError.PlatformError>) =>
          read.pipe(
            Effect.asSome,
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
          );
        // Without a `.git` above it, the folder can only be a bare repository.
        let gitDirectory = cwd;
        for (let directory = cwd; ; directory = NodePath.dirname(directory)) {
          const entry = NodePath.join(directory, ".git");
          const info = yield* found(fileSystem.stat(entry));
          if (Option.isSome(info)) {
            gitDirectory =
              info.value.type === "File"
                ? NodePath.resolve(
                    directory,
                    (yield* fileSystem.readFileString(entry)).replace(/^gitdir:/u, "").trim(),
                  )
                : entry;
            break;
          }
          if (NodePath.dirname(directory) === directory) break;
        }
        const settings = yield* found(
          fileSystem.readFileString(NodePath.join(gitDirectory, "glab-cli", "config.yml")),
        );
        return Option.isSome(settings) && CHECKOUT_PATH_SETTING.test(settings.value);
      },
      // glab decides about what can't be read here.
      Effect.orElseSucceed(() => true),
    ),
  });

  // glab needs the path a server is mounted below for every request, so its settings have it. They
  // are read without asking the server: no outage can change which project a name means.
  const serverPaths = yield* Cache.makeWith(
    Effect.fnUntraced(function* ({ cwd, host }: ServerPathKey) {
      if (cwd === home && !(yield* mayHavePath)) return "";
      const setting = (key: string) =>
        runCommand({ cwd, host, args: ["config", "get", key, "--host", host] }).pipe(
          Effect.map(({ stdout }) => stdout.trim()),
        );
      // Most servers have no path and need both answers, so neither read waits for the other.
      const [subfolder, apiHost] = yield* Effect.all([setting("subfolder"), setting("api_host")], {
        concurrency: 2,
      });
      let path = subfolder;
      if (path === "") {
        // Before glab 1.87 only `api_host` could have the path. It can also name another server.
        const hostname = (value: string) => hostOf(value).replace(/:\d+$/, "");
        if (hostname(apiHost) === hostname(host)) {
          path = apiHost.replace(/^(?:[a-z]+:\/\/)?[^/]*/iu, "");
        }
      }
      return path.replace(/^\/+|\/+$/gu, "");
    }),
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(15) : Duration.zero),
    },
  );
  const serverPath: GitLabCli["Service"]["serverPath"] = ({ cwd = home, host }) =>
    host === "gitlab.com"
      ? Effect.succeed("")
      : Cache.get(checkoutsWithPathSetting, cwd).pipe(
          Effect.flatMap((hasOwn) =>
            Cache.get(serverPaths, new ServerPathKey({ cwd: hasOwn ? cwd : home, host })),
          ),
        );

  const apiProjectPath: GitLabCli["Service"]["apiProjectPath"] = ({ cwd, host, repository }) => {
    const path = repository.trim();
    // A name below a path has at least three parts.
    return host === undefined || path.split("/").length < 3
      ? Effect.succeed(path)
      : serverPath({ cwd, host }).pipe(Effect.map((mount) => repositoryLabel(path, mount)));
  };

  const execute: GitLabCli["Service"]["execute"] = (input) => {
    if (input.args[0] !== "api") return runCommand(input);
    const host = input.host ?? input.callerNamedHost;
    return Effect.forEach(input.args, (arg) => {
      const route = PROJECT_ROUTE.exec(arg);
      if (route === null) return Effect.succeed(arg);
      return apiProjectPath({
        cwd: input.cwd,
        host,
        repository: decodeURIComponent(route[1]!),
      }).pipe(
        Effect.map((path) => `projects/${encodeURIComponent(path)}${arg.slice(route[0].length)}`),
      );
    }).pipe(Effect.flatMap((args) => runCommand({ ...input, args })));
  };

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
    serverPath,
    apiProjectPath,
    loginHost,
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
        args: ["mr", "view", "--output", "json", "--", mergeRequestArgument(input.reference)],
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
    checkoutMergeRequest: Effect.fn("GitLabCli.checkoutMergeRequest")(function (input) {
      return executeMergeRequest({
        cwd: input.cwd,
        reference: input.reference,
        args: ["mr", "checkout", "--", mergeRequestArgument(input.reference)],
      }).pipe(Effect.asVoid);
    }),
  });
});

export const layer = Layer.effect(GitLabCli, make);
