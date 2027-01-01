import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  trimAsciiWhitespace,
} from "@t3tools/contracts/baseSchemas";
import type { SourceControlRepositoryVisibility } from "@t3tools/contracts/sourceControl";
import type { VcsError, VcsProcessExitFailureKind } from "@t3tools/contracts/vcs";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { decodeGitRemotePathSeparators } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { AzureCliInstallLocation } from "./azureCliLauncher.ts";
import {
  AZURE_DEVOPS_RESOURCE_ID,
  makeAzureDevOpsRestClient,
  truncateUtf8Bytes,
} from "./azureDevOpsRest.ts";
import {
  decodeAzureDevOpsPullRequestJson,
  decodeAzureDevOpsPullRequestListJson,
  type NormalizedAzureDevOpsPullRequestRecord,
} from "./azureDevOpsPullRequests.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

// Endpoint security that scans each of the ~800 files az opens can make it take a minute to start.
export const AZ_TIMEOUT_MS = 120_000;

const azureDevOpsCommandErrorFields = {
  operation: Schema.Literal("execute"),
  command: Schema.Literal("az"),
  cwd: Schema.String,
  argumentCount: NonNegativeInt,
  cause: Schema.Defect(),
};

export class AzureDevOpsCliUnavailableError extends Schema.TaggedError<AzureDevOpsCliUnavailableError>()(
  "AzureDevOpsCliUnavailableError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure CLI (`az`) with the Azure DevOps extension is required but not available on PATH.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsCliAuthenticationError extends Schema.TaggedError<AzureDevOpsCliAuthenticationError>()(
  "AzureDevOpsCliAuthenticationError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure DevOps CLI is not authenticated. Run `az devops login` and retry.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsCliRateLimitError extends Schema.TaggedError<AzureDevOpsCliRateLimitError>()(
  "AzureDevOpsCliRateLimitError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure DevOps API rate limit exceeded.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsPullRequestNotFoundError extends Schema.TaggedError<AzureDevOpsPullRequestNotFoundError>()(
  "AzureDevOpsPullRequestNotFoundError",
  // No cause when the reference holds no pull request number and az never runs.
  { ...azureDevOpsCommandErrorFields, cause: Schema.optional(Schema.Defect()) },
) {
  get detail(): string {
    return "Pull request not found. Check the PR number or URL and try again.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsCommandFailedError extends Schema.TaggedError<AzureDevOpsCommandFailedError>()(
  "AzureDevOpsCommandFailedError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure DevOps CLI command failed.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }

  static fromVcsError(
    context: {
      readonly operation: "execute";
      readonly command: "az";
      readonly cwd: string;
      readonly argumentCount: number;
    },
    cause: VcsError,
  ): AzureDevOpsCliError {
    const fields = { ...context, cause };

    if (
      cause._tag === "VcsProcessSpawnError" &&
      cause.cause instanceof PlatformError.PlatformError &&
      cause.cause.reason._tag === "NotFound" &&
      cause.cause.reason.pathOrDescriptor !== context.cwd &&
      cause.cause.reason.syscall !== "chdir"
    ) {
      return new AzureDevOpsCliUnavailableError(fields);
    }

    if (cause._tag === "VcsProcessExitError") {
      if (cause.failureKind === "authentication") {
        return new AzureDevOpsCliAuthenticationError(fields);
      }
      if (cause.failureKind === "rate-limited") {
        return new AzureDevOpsCliRateLimitError(fields);
      }
      if (cause.failureKind === "not-found") {
        return new AzureDevOpsPullRequestNotFoundError(fields);
      }
    }

    return new AzureDevOpsCommandFailedError(fields);
  }
}

const azureDevOpsDecodeErrorFields = {
  command: Schema.Literal("az"),
  cwd: Schema.String,
  outputLength: NonNegativeInt,
  cause: Schema.Defect(),
};

export class AzureDevOpsPullRequestListDecodeError extends Schema.TaggedError<AzureDevOpsPullRequestListDecodeError>()(
  "AzureDevOpsPullRequestListDecodeError",
  {
    operation: Schema.Literal("listPullRequests"),
    ...azureDevOpsDecodeErrorFields,
  },
) {
  get detail(): string {
    return "Azure DevOps CLI returned invalid PR list JSON.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsPullRequestDecodeError extends Schema.TaggedError<AzureDevOpsPullRequestDecodeError>()(
  "AzureDevOpsPullRequestDecodeError",
  {
    operation: Schema.Literal("getPullRequest"),
    ...azureDevOpsDecodeErrorFields,
  },
) {
  get detail(): string {
    return "Azure DevOps CLI returned invalid pull request JSON.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

const AzureDevOpsRepositoryDecodeOperation = Schema.Literals([
  "getRepositoryCloneUrls",
  "getDefaultBranch",
  "createRepository",
]);

export class AzureDevOpsRepositoryDecodeError extends Schema.TaggedError<AzureDevOpsRepositoryDecodeError>()(
  "AzureDevOpsRepositoryDecodeError",
  {
    operation: AzureDevOpsRepositoryDecodeOperation,
    ...azureDevOpsDecodeErrorFields,
  },
) {
  get detail(): string {
    return "Azure DevOps CLI returned invalid repository JSON.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export const AzureDevOpsCliError = Schema.Union([
  AzureDevOpsCliUnavailableError,
  AzureDevOpsCliAuthenticationError,
  AzureDevOpsCliRateLimitError,
  AzureDevOpsPullRequestNotFoundError,
  AzureDevOpsCommandFailedError,
  AzureDevOpsPullRequestListDecodeError,
  AzureDevOpsPullRequestDecodeError,
  AzureDevOpsRepositoryDecodeError,
]);
export type AzureDevOpsCliError = typeof AzureDevOpsCliError.Type;

export interface AzureDevOpsRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
}

export class AzureDevOpsCli extends Context.Service<
  AzureDevOpsCli,
  {
    readonly execute: (input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      /** The remote T3 selected; without one, the checkout's primary remote scopes the command. */
      readonly remoteUrl?: string;
      readonly stdin?: string;
      /** Read-only command eligible for cross-request CLI batching when falling back from REST. */
      readonly batchable?: boolean;
    }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, AzureDevOpsCliError>;

    /** Whether concurrent reads are coalesced via REST or batched `az` subprocesses. */
    readonly batchesReads?: boolean;

    /** Whether a policy list read can overlap with `pr show` without missing the REST project GUID. */
    readonly canParallelizePolicyRead?: (input: {
      readonly cwd: string;
      readonly number: number;
    }) => Effect.Effect<boolean>;

    /**
     * `execute` for several reads at once, each with its own outcome. Where the interpreter is
     * known they share one `az` process; a command that fails there runs again through `execute`,
     * so only reads belong here.
     */
    readonly executeAll: <const Commands extends ReadonlyArray<ReadonlyArray<string>>>(input: {
      readonly cwd: string;
      readonly commands: Commands;
      /** How many `az` processes run at once when the commands cannot share one. */
      readonly concurrency: number;
    }) => Effect.Effect<{
      readonly [Index in keyof Commands]: Result.Result<
        SourceControlHost.SourceControlProcessOutput,
        AzureDevOpsCliError
      >;
    }>;

    readonly listPullRequests: (input: {
      readonly cwd: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly state: "open" | "closed" | "merged" | "all";
      readonly limit?: number;
      readonly remoteUrl?: string;
    }) => Effect.Effect<ReadonlyArray<NormalizedAzureDevOpsPullRequestRecord>, AzureDevOpsCliError>;

    readonly getPullRequest: (input: {
      readonly cwd: string;
      readonly reference: string;
      readonly remoteUrl?: string;
    }) => Effect.Effect<NormalizedAzureDevOpsPullRequestRecord, AzureDevOpsCliError>;

    readonly getRepositoryCloneUrls: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly remoteUrl?: string;
    }) => Effect.Effect<AzureDevOpsRepositoryCloneUrls, AzureDevOpsCliError>;

    readonly createRepository: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly visibility: SourceControlRepositoryVisibility;
    }) => Effect.Effect<AzureDevOpsRepositoryCloneUrls, AzureDevOpsCliError>;

    readonly createPullRequest: (input: {
      readonly cwd: string;
      readonly baseBranch: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly target?: SourceControlProvider.SourceControlRefSelector;
      readonly title: string;
      readonly bodyFile: string;
      readonly draft?: boolean;
      readonly remoteUrl?: string;
    }) => Effect.Effect<void, AzureDevOpsCliError>;

    readonly getDefaultBranch: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly remoteUrl?: string;
    }) => Effect.Effect<string | null, AzureDevOpsCliError>;
  }
>()("@t3tools/source-control-azure-devops/server/AzureDevOpsCli") {}

/** The pull request number in `42`, `#42` or a pull request URL. */
function normalizeChangeRequestId(reference: string): string | null {
  const trimmed = reference.trim().replace(/^#/, "");
  const urlMatch = /(?:pullrequest|pull-request|pull|_pulls?)\/(\d+)(?:\D.*)?$/i.exec(trimmed);
  const id = urlMatch?.[1] ?? trimmed;
  return /^\d+$/.test(id) ? id : null;
}

function toAzureStatus(state: "open" | "closed" | "merged" | "all"): string {
  switch (state) {
    case "open":
      return "active";
    case "closed":
      return "abandoned";
    case "merged":
      return "completed";
    case "all":
      return "all";
  }
}

const RawAzureDevOpsRepositorySchema = Schema.Struct({
  name: TrimmedNonEmptyString,
  webUrl: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
  project: Schema.optional(
    Schema.Struct({
      name: TrimmedNonEmptyString,
    }),
  ),
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawAzureDevOpsProjectSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)),
});

function normalizeDefaultBranch(value: string | null | undefined): string | null {
  const trimmed = trimAsciiWhitespace(value ?? "").replace(/^refs\/heads\//, "");
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRepositoryCloneUrls(
  raw: typeof RawAzureDevOpsRepositorySchema.Type,
): AzureDevOpsRepositoryCloneUrls {
  const projectName = raw.project?.name.trim();
  return {
    nameWithOwner: projectName ? `${projectName}/${raw.name}` : raw.name,
    url: raw.remoteUrl,
    sshUrl: raw.sshUrl,
  };
}

function parseRepositorySpecifier(repository: string): {
  readonly project: string | null;
  readonly name: string;
} {
  const parts: Array<string> = [];
  for (const part of repository.split("/")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
  }
  return {
    project: parts.length > 1 ? (parts.at(-2) ?? null) : null,
    name: parts.at(-1) ?? repository.trim(),
  };
}

function decodeAzureDevOpsJson<S extends Schema.Top>(
  raw: string,
  schema: S,
  operation: typeof AzureDevOpsRepositoryDecodeOperation.Type,
  cwd: string,
): Effect.Effect<S["Type"], AzureDevOpsRepositoryDecodeError, S["DecodingServices"]> {
  return Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
    Effect.mapError(
      (cause) =>
        new AzureDevOpsRepositoryDecodeError({
          operation,
          command: "az",
          cwd,
          outputLength: raw.length,
          cause,
        }),
    ),
  );
}

/** The remote that scopes `az` when T3 selected none, from `git remote -v` output. */
export function primaryRemoteUrl(output: string) {
  if (!output.endsWith("\n")) return null;
  const remotes = new Map<string, string>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^(\S+)\t(\S+(?: +\S+)*?) \((fetch|push)\)(?: \[[^[\]]+\])?$/u.exec(trimmed);
    if (!match?.[1] || !match[2]) return null;
    if (match[3] === "fetch" && !remotes.has(match[1])) remotes.set(match[1], match[2]);
  }
  // Match the provider context SourceControlProviderRegistry binds, and `az`'s own detection.
  return (
    remotes.get("origin") ??
    [...remotes.values()].find((url) => scopeFromRemoteUrl(url) !== null) ??
    null
  );
}

function scopeFromRemoteUrl(remote: string) {
  try {
    const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/u.exec(remote);
    const url = new URL(
      remote.includes("://")
        ? decodeGitRemotePathSeparators(remote)
        : scp
          ? `ssh://${scp[1]}/${scp[2]}`
          : remote,
    );
    if (url.search || url.hash) return null;
    const legacy = url.hostname.endsWith(".visualstudio.com");
    const parts = url.pathname.slice(1).replace(/\/+$/u, "").split("/").map(decodeURIComponent);
    let organization: string | undefined;
    if (
      url.protocol === "ssh:" &&
      (url.hostname === "ssh.dev.azure.com" || url.hostname === "vs-ssh.visualstudio.com")
    ) {
      if (parts.length !== 4 || parts.shift() !== "v3") return null;
      organization = parts.shift();
    } else if (url.protocol === "https:") {
      if (url.hostname === "dev.azure.com") organization = parts.shift();
      else {
        organization = /^([^.]+)\.visualstudio\.com$/u.exec(url.hostname)?.[1];
        if (!organization) return null;
        if (parts[0]?.toLowerCase() === "defaultcollection") parts.shift();
      }
      if (parts.length === 2 && parts[0] === "_git" && parts[1]) parts.unshift(parts[1]);
      if (parts.length !== 3 || parts[1] !== "_git") return null;
      parts.splice(1, 1);
    } else return null;
    const [project, repository] = parts;
    if (!organization || !project || !repository) return null;
    // `az` replaces a value starting with `@` by the contents of that local file.
    if ([organization, project, repository].some((part) => /^@|[\p{Cc}/\\]/u.test(part))) {
      return null;
    }
    if (legacy && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u.test(organization))
      return null;
    return {
      // az keys organization-scoped credentials by the original host family.
      organization: legacy
        ? `https://${organization}.visualstudio.com`
        : `https://dev.azure.com/${encodeURIComponent(organization)}`,
      project,
      repository,
    };
  } catch {
    return null;
  }
}

const remoteOf = (input: { readonly remoteUrl?: string }) =>
  input.remoteUrl === undefined ? {} : { remoteUrl: input.remoteUrl };

const hasOption = (args: ReadonlyArray<string>, pattern: RegExp) =>
  args.some((arg) => pattern.test(arg));

/** Whether `az` would run `--detect true`, which inspects the checkout from wherever `az` runs. */
const detectsScope = (args: ReadonlyArray<string>) => {
  const detect = args.indexOf("--detect");
  return (
    args[0] !== "account" &&
    detect !== -1 &&
    args[detect + 1] === "true" &&
    !hasOption(args, /^(?:--organization|--org)(?:=|$)/u)
  );
};

/** Replaces `--detect true` with the scope of an Azure remote. */
export function scopeAzureCliArgs(
  args: ReadonlyArray<string>,
  remoteUrl: string,
): ReadonlyArray<string> {
  const scope = detectsScope(args) ? scopeFromRemoteUrl(remoteUrl) : null;
  if (!scope) return args;
  const scoped = [...args, "--organization", scope.organization];
  scoped[args.indexOf("--detect") + 1] = "false";
  // PR-ID commands and devops invoke accept only organization scope.
  const acceptsProject =
    args[0] === "repos" &&
    (args[1] === "show" ||
      args[1] === "create" ||
      (args[1] === "pr" && (args[2] === "list" || args[2] === "create")));
  if (!acceptsProject) return scoped;
  // Joined so a name starting with `-` stays the option's value.
  if (!hasOption(args, /^(?:--project|-p)(?:=|$)/u)) scoped.push(`--project=${scope.project}`);
  if (args[1] !== "create" && !hasOption(args, /^(?:--repository|-r)(?:=|$)/u)) {
    scoped.push(`--repository=${scope.repository}`);
  }
  return scoped;
}

const classifyAzFailure = (stderr: string): VcsProcessExitFailureKind | null => {
  const normalized = stderr.toLowerCase();
  if (normalized.includes("az devops login") || /please run '?az login'?/.test(normalized)) {
    return "authentication";
  }
  // Azure DevOps reports usage-limit throttling as TF400733, often without an HTTP status.
  if (normalized.includes("tf400733")) return "rate-limited";
  return normalized.includes("pull request") &&
    (normalized.includes("not found") || normalized.includes("does not exist"))
    ? "not-found"
    : null;
};

export interface AzureCliInvocation {
  readonly command: string;
  /** Arguments `az` needs before the caller's, to run the CLI in UTF-8 mode. */
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
  /** Arguments that run `BATCH_SCRIPT` in the same interpreter; absent where only the launcher is known. */
  readonly batchArgs?: ReadonlyArray<string>;
}

/**
 * Runs each command on stdin through az's own entry module, as the launcher would, and ends what
 * it wrote to each stream with `<boundary> <exit code>`. Starting Python is most of an `az` call
 * on Windows, and here it is paid once.
 */
const BATCH_SCRIPT = `import json, runpy, sys, traceback
boundary = sys.argv[1]
for args in json.load(sys.stdin):
    sys.argv = ["az", *args]
    try:
        runpy.run_module("azure.cli", run_name="__main__")
        code = 0
    except SystemExit as exit:
        code = 0 if exit.code is None else (exit.code if isinstance(exit.code, int) else 1)
    except Exception:
        traceback.print_exc()
        code = 1
    for stream in (sys.stdout, sys.stderr):
        stream.write("%s %s\\n" % (boundary, code))
        stream.flush()
`;
// The host's own cap for one command's output, kept for each command of a batch.
const BATCH_OUTPUT_BYTES_PER_COMMAND = 1_000_000;

const encodeCommands = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
);

/** What each command of a batch wrote to one stream, and the exit code its marker carries. */
function batchSegments(output: string, boundary: string) {
  const segments: Array<{ readonly text: string; readonly exitCode: string }> = [];
  let start = 0;
  for (;;) {
    const marker = output.indexOf(boundary, start);
    const end = marker === -1 ? -1 : output.indexOf("\n", marker);
    if (end === -1) return segments;
    segments.push({
      text: output.slice(start, marker),
      exitCode: output.slice(marker + boundary.length, end).trim(),
    });
    start = end + 1;
  }
}

/**
 * `-X utf8` is the only way in: the launcher's `-I` implies `-E`, so `PYTHONUTF8` and
 * `PYTHONIOENCODING` are ignored, and the ANSI code page loses text `az` cannot encode.
 * Resolved once when the service is built: installing `az` later needs a restart.
 */
export const azureCliInvocation = Effect.fn("AzureDevOpsCli.invocation")(
  function* (): Effect.fn.Return<AzureCliInvocation> {
    const platform = yield* HostProcess.Platform;
    const resolveExecutable = yield* SpawnExecutableResolution;
    const env = yield* HostProcess.Environment;
    const launcher = yield* Effect.promise(async () => resolveExecutable("az", platform, env));
    const installFor = yield* AzureCliInstallLocation;
    const install = launcher === undefined ? undefined : installFor(launcher);
    // Unrecognized installs (pipx's Scripts\az.exe, custom POSIX wrappers) keep the launcher.
    if (install === undefined) {
      return { command: "az", args: [] } satisfies AzureCliInvocation;
    }
    const utf8Args = platform === "win32" ? ["-X", "utf8"] : [];
    return {
      command: install.interpreter,
      args: [...utf8Args, "-IBm", "azure.cli"],
      // What the launcher sets before running this same interpreter.
      ...(install.installer === undefined ? {} : { env: { AZ_INSTALLER: install.installer } }),
      batchArgs: [...utf8Args, "-IB", "-c", BATCH_SCRIPT],
    } satisfies AzureCliInvocation;
  },
);

/**
 * `--option=value` for free text. az replaces a value starting with `@` by that file's
 * contents; `@-` reads it from stdin instead, which reaches az wherever it runs (WSL included).
 */
export const textOption = (option: string, value: string) =>
  value.startsWith("@")
    ? { arg: `${option}=@-`, stdin: value }
    : { arg: `${option}=${value}`, stdin: undefined };

const SCOPE_CACHE_CAPACITY = 256;
const SCOPE_CACHE_TTL = Duration.seconds(30);
const BATCH_COALESCE_WINDOW = Duration.millis(10);
const BATCH_COALESCE_MAX_COMMANDS = 20;

class BatchedAzReadRequest extends Request.Class<
  {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly originalArgumentCount: number;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  },
  SourceControlHost.SourceControlProcessOutput,
  AzureDevOpsCliError
> {}

function organizationOptionFromArgs(args: ReadonlyArray<string>): string | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg.startsWith("--organization=")) return arg.slice("--organization=".length);
    if (arg.startsWith("--org=")) return arg.slice("--org=".length);
    if ((arg === "--organization" || arg === "--org") && index + 1 < args.length) {
      return args[index + 1]!;
    }
  }
  return null;
}

/** @public */
export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const hostEnv = yield* HostProcess.Environment;
  const invocation = yield* azureCliInvocation();
  const maybeHttpClient = yield* Effect.serviceOption(HttpClient.HttpClient);

  const readRemoteUrlFresh = (cwd: string, timeoutMs?: number) =>
    process
      .run({
        operation: "AzureDevOpsCli.resolveScope",
        command: "git",
        args: ["remote", "-v"],
        cwd,
        env: {
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_OBJECT_DIRECTORY: undefined,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        },
        timeoutMs: timeoutMs ?? AZ_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((remotes) =>
          remotes.exitCode === 0 && !remotes.stdoutTruncated && !remotes.stdoutInvalidUtf8
            ? primaryRemoteUrl(remotes.stdout)
            : null,
        ),
        Effect.orElseSucceed(() => null),
      );

  const remoteUrlCache = yield* Cache.makeWith((cwd: string) => readRemoteUrlFresh(cwd), {
    capacity: SCOPE_CACHE_CAPACITY,
    timeToLive: Exit.match({
      onSuccess: (url) => (url !== null ? SCOPE_CACHE_TTL : Duration.zero),
      onFailure: () => Duration.zero,
    }),
  });

  // Mutations always inspect the live checkout remotes and invalidate any cached scope (even when
  // an explicit `remoteUrl` is supplied) so subsequent reads cannot reuse a stale organization.
  const resolveScopeRemoteUrl = (
    cwd: string,
    options: {
      readonly explicitRemoteUrl?: string;
      readonly useCache: boolean;
      readonly timeoutMs?: number;
    },
  ) => {
    if (!options.useCache) {
      const invalidate = Cache.invalidate(remoteUrlCache, cwd);
      return options.explicitRemoteUrl !== undefined
        ? invalidate.pipe(Effect.as(options.explicitRemoteUrl))
        : invalidate.pipe(Effect.andThen(readRemoteUrlFresh(cwd, options.timeoutMs)));
    }
    if (options.explicitRemoteUrl !== undefined) return Effect.succeed(options.explicitRemoteUrl);
    const cached = Cache.get(remoteUrlCache, cwd);
    return options.timeoutMs === undefined
      ? cached
      : cached.pipe(
          Effect.timeoutOption(options.timeoutMs),
          Effect.map(Option.getOrElse(() => null)),
        );
  };

  const restClient = Option.isSome(maybeHttpClient)
    ? yield* makeAzureDevOpsRestClient({
        httpClient: maybeHttpClient.value,
        fetchEntraTokenJson: Effect.suspend(() =>
          process
            .run({
              operation: "AzureDevOpsCli.accessToken",
              command: invocation.command,
              args: [
                ...invocation.args,
                "account",
                "get-access-token",
                "--resource",
                AZURE_DEVOPS_RESOURCE_ID,
                "--only-show-errors",
                "--output",
                "json",
              ],
              cwd: ".",
              ...(invocation.env === undefined ? {} : { env: invocation.env }),
              timeoutMs: AZ_TIMEOUT_MS,
              maxOutputBytes: 64 * 1024,
              allowNonZeroExit: true,
            })
            .pipe(
              Effect.map((output) =>
                output.exitCode === 0 && !output.stdoutTruncated ? output.stdout : null,
              ),
              Effect.orElseSucceed(() => null),
            ),
        ),
        readEnvPat: Effect.sync(() => {
          const pat = hostEnv.AZURE_DEVOPS_EXT_PAT?.trim();
          return pat && pat.length > 0 ? pat : null;
        }),
        readAzureConfigDir: Effect.sync(() => hostEnv.AZURE_CONFIG_DIR ?? ""),
        hasStaticPat: () => {
          const pat = hostEnv.AZURE_DEVOPS_EXT_PAT?.trim();
          return pat !== undefined && pat.length > 0;
        },
      })
    : null;

  let lastObservedAccount: string | null = null;

  const observeCommandOutput = (
    args: ReadonlyArray<string>,
    output: SourceControlHost.SourceControlProcessOutput,
  ) => {
    if (restClient === null || output.exitCode !== 0 || output.stdoutTruncated) {
      return;
    }
    if (args[0] === "account" && args[1] === "show") {
      const account = output.stdout.trim();
      if (account.length > 0) {
        if (lastObservedAccount !== null && lastObservedAccount !== account) {
          restClient.invalidateToken();
        }
        lastObservedAccount = account;
      }
      return;
    }
    if (args[0] === "repos" && args[1] === "pr" && (args[2] === "show" || args[2] === "list")) {
      const org = organizationOptionFromArgs(args);
      if (org !== null) {
        restClient.rememberProjectIdsFromJson(org, output.stdout);
      }
    }
  };

  const executeDirect = (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly originalArgumentCount: number;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly stdin?: string;
  }) =>
    process
      .run({
        operation: "AzureDevOpsCli.execute",
        command: invocation.command,
        args: [...invocation.args, ...input.args],
        cwd: input.cwd,
        ...(invocation.env === undefined ? {} : { env: invocation.env }),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        classifyFailure: classifyAzFailure,
        notFoundDetail: "Pull request not found.",
        timeoutMs: input.timeoutMs ?? AZ_TIMEOUT_MS,
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      })
      .pipe(
        Effect.tap((output) => Effect.sync(() => observeCommandOutput(input.args, output))),
        Effect.tapError(() => Cache.invalidate(remoteUrlCache, input.cwd)),
        Effect.mapError((error) =>
          AzureDevOpsCommandFailedError.fromVcsError(
            {
              operation: "execute",
              command: "az",
              cwd: input.cwd,
              argumentCount: input.originalArgumentCount,
            },
            error,
          ),
        ),
      );

  const executeBatch = Effect.fn("AzureDevOpsCli.executeBatch")(function* (input: {
    readonly cwd: string;
    readonly commands: ReadonlyArray<ReadonlyArray<string>>;
    readonly batchArgs: ReadonlyArray<string>;
  }) {
    // Random, so nothing a command prints can pass for the marker that ends its output.
    const boundary = SecureRandom.uuidV4Unsafe();
    return yield* process
      .run({
        operation: "AzureDevOpsCli.executeBatch",
        command: invocation.command,
        args: [...input.batchArgs, boundary],
        cwd: input.cwd,
        ...(invocation.env === undefined ? {} : { env: invocation.env }),
        stdin: encodeCommands(input.commands),
        timeoutMs: AZ_TIMEOUT_MS,
        maxOutputBytes: input.commands.length * BATCH_OUTPUT_BYTES_PER_COMMAND,
      })
      .pipe(
        Effect.map((output) => {
          const stdout = batchSegments(output.stdout, boundary);
          const stderr = batchSegments(output.stderr, boundary);
          return input.commands.map((commandArgs, index) => {
            const written = stdout[index];
            const logged = stderr[index];
            if (written?.exitCode === "0" && logged !== undefined) {
              const cappedStdout = truncateUtf8Bytes(written.text, BATCH_OUTPUT_BYTES_PER_COMMAND);
              const cappedStderr = truncateUtf8Bytes(logged.text, BATCH_OUTPUT_BYTES_PER_COMMAND);
              const entryOutput = {
                ...output,
                stdout: cappedStdout.stdout,
                stderr: cappedStderr.stdout,
                stdoutTruncated: cappedStdout.stdoutTruncated,
                stderrTruncated: cappedStderr.stdoutTruncated,
              };
              observeCommandOutput(commandArgs, entryOutput);
              return entryOutput;
            }
            return undefined;
          });
        }),
        // Whatever the batch could not answer is asked again, one command per process.
        Effect.orElseSucceed(() => []),
      );
  });

  const batchedReadResolver =
    invocation.batchArgs === undefined
      ? null
      : RequestResolver.makeWith<BatchedAzReadRequest>({
          batchKey: ({ request }) => request.cwd,
          delay: Effect.sleep(BATCH_COALESCE_WINDOW),
          collectWhile: () => true,
          runAll: Effect.fnUntraced(function* (entries) {
            const batchArgs = invocation.batchArgs!;
            const cwd = entries[0]!.request.cwd;
            const commands = entries.map((entry) => entry.request.args);
            const answered =
              commands.length >= 2 && !commands.some(detectsScope)
                ? yield* executeBatch({ cwd, commands, batchArgs })
                : [];
            yield* Effect.forEach(
              entries,
              (entry, index) => {
                const output = answered[index];
                if (output !== undefined) {
                  const limit = entry.request.maxOutputBytes ?? BATCH_OUTPUT_BYTES_PER_COMMAND;
                  const cappedStdout = truncateUtf8Bytes(output.stdout, limit);
                  const cappedStderr = truncateUtf8Bytes(output.stderr, limit);
                  entry.completeUnsafe(
                    Exit.succeed({
                      ...output,
                      stdout: cappedStdout.stdout,
                      stderr: cappedStderr.stdout,
                      stdoutTruncated: output.stdoutTruncated || cappedStdout.stdoutTruncated,
                      stderrTruncated: output.stderrTruncated || cappedStderr.stdoutTruncated,
                    }),
                  );
                  return Effect.void;
                }
                return executeDirect({
                  cwd: entry.request.cwd,
                  args: entry.request.args,
                  originalArgumentCount: entry.request.originalArgumentCount,
                  ...(entry.request.timeoutMs === undefined
                    ? {}
                    : { timeoutMs: entry.request.timeoutMs }),
                  ...(entry.request.maxOutputBytes === undefined
                    ? {}
                    : { maxOutputBytes: entry.request.maxOutputBytes }),
                }).pipe(
                  Effect.exit,
                  Effect.map((exit) => {
                    entry.completeUnsafe(exit);
                  }),
                );
              },
              { concurrency: 4, discard: true },
            );
          }),
        }).pipe(RequestResolver.batchN(BATCH_COALESCE_MAX_COMMANDS));

  const execute: AzureDevOpsCli["Service"]["execute"] = Effect.fn("AzureDevOpsCli.execute")(
    function* (input) {
      let args = input.args;
      if (detectsScope(args)) {
        // Windows az running in WSL cannot inspect the server's Linux checkout.
        const remoteUrl = yield* resolveScopeRemoteUrl(input.cwd, {
          ...(input.remoteUrl === undefined ? {} : { explicitRemoteUrl: input.remoteUrl }),
          useCache: input.batchable === true,
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        });
        if (remoteUrl !== null) args = scopeAzureCliArgs(args, remoteUrl);
      }
      if (restClient !== null && input.stdin === undefined) {
        const restOutput = yield* restClient.tryRead({
          args,
          ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        });
        if (restOutput !== null) return restOutput;
      }
      if (
        input.batchable === true &&
        batchedReadResolver !== null &&
        input.stdin === undefined &&
        !detectsScope(args) &&
        (input.timeoutMs === undefined || input.timeoutMs >= AZ_TIMEOUT_MS) &&
        (input.maxOutputBytes === undefined ||
          input.maxOutputBytes <= BATCH_OUTPUT_BYTES_PER_COMMAND)
      ) {
        return yield* Effect.request(
          new BatchedAzReadRequest({
            cwd: input.cwd,
            args,
            originalArgumentCount: input.args.length,
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
          }),
          batchedReadResolver,
        );
      }
      return yield* executeDirect({
        cwd: input.cwd,
        args,
        originalArgumentCount: input.args.length,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      });
    },
  );

  const canParallelizePolicyRead: NonNullable<
    AzureDevOpsCli["Service"]["canParallelizePolicyRead"]
  > = Effect.fnUntraced(function* (input) {
    // Without REST, overlapping `pr show` + `policy list` always wins (coalesced in 1 Python process or parallel).
    if (restClient === null) return true;
    const remoteUrl = yield* resolveScopeRemoteUrl(input.cwd, { useCache: true });
    const scope = remoteUrl === null ? null : scopeFromRemoteUrl(remoteUrl);
    if (scope === null) return true;
    return !(yield* restClient.shouldWaitForProjectId(scope.organization, String(input.number)));
  });

  const executeAll: AzureDevOpsCli["Service"]["executeAll"] = Effect.fn(
    "AzureDevOpsCli.executeAll",
  )(function* (input: {
    readonly cwd: string;
    readonly commands: ReadonlyArray<ReadonlyArray<string>>;
    readonly concurrency: number;
  }) {
    const needsScope = input.commands.some(detectsScope);
    const remoteUrl = needsScope
      ? yield* resolveScopeRemoteUrl(input.cwd, { useCache: true })
      : null;
    const scopedCommands =
      remoteUrl !== null
        ? input.commands.map((args) =>
            detectsScope(args) ? scopeAzureCliArgs(args, remoteUrl) : args,
          )
        : input.commands;

    const restAnswered: Array<SourceControlHost.SourceControlProcessOutput | undefined> =
      restClient === null
        ? []
        : yield* Effect.forEach(
            scopedCommands,
            (args) => restClient.tryRead({ args }).pipe(Effect.map((out) => out ?? undefined)),
            { concurrency: input.concurrency },
          );

    const remainingIndexes: Array<number> = [];
    for (let index = 0; index < scopedCommands.length; index++) {
      if (restAnswered[index] === undefined) remainingIndexes.push(index);
    }

    const { batchArgs } = invocation;
    const remainingCommands = remainingIndexes.map((index) => scopedCommands[index]!);
    const batchAnswered =
      batchArgs === undefined ||
      remainingCommands.length < 2 ||
      remainingCommands.some(detectsScope)
        ? []
        : yield* executeBatch({ cwd: input.cwd, commands: remainingCommands, batchArgs });

    const batchByOriginalIndex = new Map<number, SourceControlHost.SourceControlProcessOutput>();
    for (let i = 0; i < remainingIndexes.length; i++) {
      const output = batchAnswered[i];
      if (output !== undefined) batchByOriginalIndex.set(remainingIndexes[i]!, output);
    }

    const results = yield* Effect.forEach(
      scopedCommands,
      (args, index) => {
        const output = restAnswered[index] ?? batchByOriginalIndex.get(index);
        return output === undefined
          ? Effect.result(
              executeDirect({
                cwd: input.cwd,
                args,
                originalArgumentCount: input.commands[index]!.length,
              }),
            )
          : Effect.succeed(Result.succeed(output));
      },
      { concurrency: input.concurrency },
    );
    // `forEach` answers in order, one per command; only the tuple's length is lost.
    return results as never;
  });

  const executeJson = (input: Parameters<AzureDevOpsCli["Service"]["execute"]>[0]) =>
    execute({
      ...input,
      args: [...input.args, "--only-show-errors", "--output", "json"],
    });

  /** The options naming a `project/name` repository, each a `textOption` so neither reads a file. */
  const repositoryOptions = Effect.fn("AzureDevOpsCli.repositoryOptions")(function* (
    input: { readonly cwd: string; readonly repository: string; readonly remoteUrl?: string },
    nameOption: "--repository" | "--name",
    operation: typeof AzureDevOpsRepositoryDecodeOperation.Type,
  ) {
    const scope = scopeFromRemoteUrl(input.repository.trim());
    if (scope) {
      // scopeFromRemoteUrl rejects values starting with `@`, so none of these reads a file.
      return {
        args: [
          `${nameOption}=${scope.repository}`,
          `--project=${scope.project}`,
          "--organization",
          scope.organization,
        ],
        stdin: undefined,
      };
    }
    const repository = parseRepositorySpecifier(input.repository);
    const name = textOption(nameOption, repository.name);
    if (repository.project === null) return { args: [name.arg], stdin: name.stdin };
    const project = textOption("--project", repository.project);
    if (name.stdin === undefined || project.stdin === undefined) {
      return { args: [name.arg, project.arg], stdin: name.stdin ?? project.stdin };
    }
    // az has one stdin, so the project is read in a call of its own and named by its ID here.
    const { id } = yield* executeJson({
      cwd: input.cwd,
      ...remoteOf(input),
      args: ["devops", "project", "show", "--detect", "true", project.arg],
      stdin: project.stdin,
    }).pipe(
      Effect.flatMap((result) =>
        decodeAzureDevOpsJson(
          result.stdout.trim(),
          RawAzureDevOpsProjectSchema,
          operation,
          input.cwd,
        ),
      ),
    );
    return { args: [name.arg, `--project=${id}`], stdin: name.stdin };
  });

  return AzureDevOpsCli.of({
    execute,
    get batchesReads(): boolean {
      return (
        batchedReadResolver !== null || (restClient !== null && restClient.hasActiveCredentials())
      );
    },
    canParallelizePolicyRead,
    executeAll,
    listPullRequests: Effect.fn("AzureDevOpsCli.listPullRequests")(function (input) {
      const branch = SourceControlProvider.sourceBranch(input);
      // az checks literal ref prefixes before constructing the request URL.
      const refPrefix =
        ["refs/heads/", "refs/pull/", "refs/tags/"].find((prefix) => branch.startsWith(prefix)) ??
        "";
      return executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        batchable: true,
        args: [
          "repos",
          "pr",
          "list",
          "--detect",
          "true",
          // az puts this in the query string unescaped; a `#` would cut the request. Encoding
          // also turns a leading `@` into `%40`; joined so a leading `-` stays the value.
          `--source-branch=${refPrefix + encodeURIComponent(branch.slice(refPrefix.length))}`,
          "--status",
          toAzureStatus(input.state),
          "--top",
          String(input.limit ?? 20),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          raw.length === 0
            ? Effect.succeed([])
            : Effect.sync(() => decodeAzureDevOpsPullRequestListJson(raw)).pipe(
                Effect.flatMap((decoded) => {
                  if (!Result.isSuccess(decoded)) {
                    return Effect.fail(
                      new AzureDevOpsPullRequestListDecodeError({
                        operation: "listPullRequests",
                        command: "az",
                        cwd: input.cwd,
                        outputLength: raw.length,
                        cause: decoded.failure,
                      }),
                    );
                  }

                  return Effect.succeed(decoded.success);
                }),
              ),
        ),
      );
    }),
    getPullRequest: Effect.fn("AzureDevOpsCli.getPullRequest")(function (input) {
      const id = normalizeChangeRequestId(input.reference);
      if (id === null) {
        // az takes only a number here, and would read `@path` as a file and `-x` as an option.
        return Effect.fail(
          new AzureDevOpsPullRequestNotFoundError({
            operation: "execute",
            command: "az",
            cwd: input.cwd,
            argumentCount: 0,
          }),
        );
      }
      return executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        batchable: true,
        args: ["repos", "pr", "show", "--detect", "true", "--id", id],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          Effect.sync(() => decodeAzureDevOpsPullRequestJson(raw)).pipe(
            Effect.flatMap((decoded) => {
              if (!Result.isSuccess(decoded)) {
                return Effect.fail(
                  new AzureDevOpsPullRequestDecodeError({
                    operation: "getPullRequest",
                    command: "az",
                    cwd: input.cwd,
                    outputLength: raw.length,
                    cause: decoded.failure,
                  }),
                );
              }

              return Effect.succeed(decoded.success);
            }),
          ),
        ),
      );
    }),
    getRepositoryCloneUrls: Effect.fn("AzureDevOpsCli.getRepositoryCloneUrls")(function* (input) {
      const repository = yield* repositoryOptions(input, "--repository", "getRepositoryCloneUrls");
      return yield* executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        args: ["repos", "show", "--detect", "true", ...repository.args],
        ...(repository.stdin === undefined ? {} : { stdin: repository.stdin }),
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(
            raw,
            RawAzureDevOpsRepositorySchema,
            "getRepositoryCloneUrls",
            input.cwd,
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createRepository: Effect.fn("AzureDevOpsCli.createRepository")(function* (input) {
      const repository = yield* repositoryOptions(input, "--name", "createRepository");
      // Project/organization permissions control visibility; `az repos create` has no flag.
      return yield* executeJson({
        cwd: input.cwd,
        args: ["repos", "create", "--detect", "true", ...repository.args],
        ...(repository.stdin === undefined ? {} : { stdin: repository.stdin }),
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(raw, RawAzureDevOpsRepositorySchema, "createRepository", input.cwd),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createPullRequest: Effect.fn("AzureDevOpsCli.createPullRequest")(function (input) {
      // A full ref keeps a branch named `@...` from reading as a file; az accepts either form.
      const branch = (name: string) => (name.startsWith("@") ? `refs/heads/${name}` : name);
      const title = textOption("--title", input.title);
      return execute({
        cwd: input.cwd,
        ...remoteOf(input),
        args: [
          "repos",
          "pr",
          "create",
          "--only-show-errors",
          "--detect",
          "true",
          `--target-branch=${branch(input.target?.refName ?? input.baseBranch)}`,
          `--source-branch=${branch(SourceControlProvider.sourceBranch(input))}`,
          title.arg,
          // Joined: az expands a separate `@file` value again, so a body of `@path` read that file.
          `--description=@${input.bodyFile}`,
          ...(input.draft === true ? ["--draft", "true"] : []),
        ],
        ...(title.stdin === undefined ? {} : { stdin: title.stdin }),
      }).pipe(Effect.asVoid);
    }),
    getDefaultBranch: Effect.fn("AzureDevOpsCli.getDefaultBranch")(function* (input) {
      const repository = yield* repositoryOptions(input, "--repository", "getDefaultBranch");
      return yield* executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        args: ["repos", "show", "--detect", "true", ...repository.args],
        ...(repository.stdin === undefined ? {} : { stdin: repository.stdin }),
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(raw, RawAzureDevOpsRepositorySchema, "getDefaultBranch", input.cwd),
        ),
        Effect.map((repo) => normalizeDefaultBranch(repo.defaultBranch)),
      );
    }),
  });
});

export const layer = Layer.effect(AzureDevOpsCli, make);
