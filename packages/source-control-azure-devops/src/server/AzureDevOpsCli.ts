import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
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
import {
  VcsProcessExitError,
  type VcsError,
  type VcsProcessExitFailureKind,
} from "@t3tools/contracts/vcs";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { decodeGitRemotePathSeparators } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { AzureCliInstallLocation } from "./azureCliLauncher.ts";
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
      /**
       * A read that changes nothing, so it may be run again. Background work shares one `az`
       * process between such reads, and waits for the others in it.
       */
      readonly batchable?: boolean;
    }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, AzureDevOpsCliError>;

    /**
     * `execute` for several reads at once, each with its own outcome. Where one process answers
     * sooner than several they share one; a command it cannot answer runs again through
     * `execute`, so only reads belong here.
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
  /** Runs `BATCH_SCRIPT` in az's own interpreter; absent where only the launcher is known. */
  readonly batch?: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
    /**
     * Whether reads someone waits for share it too. Only on Windows does Python start slowly
     * enough that one process answers sooner than several side by side.
     */
    readonly foreground: boolean;
  };
}

/**
 * Runs each command on stdin through az's own entry module, in the directory it was asked from, as
 * the launcher would, and ends what it wrote to each stream with `<boundary> <exit code>`. The
 * interpreter starts once and az reads the stored login once for all of them.
 */
const BATCH_SCRIPT = `import json, os, runpy, sys, traceback
boundary = sys.argv[1]
for cwd, args in json.load(sys.stdin):
    sys.argv = ["az", *args]
    try:
        os.chdir(cwd)
        runpy.run_module("azure.cli", run_name="__main__")
        code = 0
    except SystemExit as exit:
        code = exit.code
    except Exception:
        traceback.print_exc()
        code = 1
    for stream in (sys.stdout, sys.stderr):
        stream.write("%s %s\\n" % (boundary, code))
        stream.flush()
`;
// The host's own cap for one command's output, kept for each command of a batch.
const BATCH_OUTPUT_BYTES_PER_COMMAND = 1_000_000;

// Reads of one sweep arrive a few milliseconds apart, after their cache checks.
const BATCH_WINDOW = Duration.millis(10);
const BATCH_COMMANDS = 20;
const BATCH_RERUN_CONCURRENCY = 4;
/**
 * Where `az` cannot be batched, how long a background read is answered by what the same read last
 * found. Watched and linked pull requests are read every minute or two.
 */
const UNBATCHED_REUSE_MS = 3 * 60_000;
const UNBATCHED_REUSE_CAPACITY = 512;

interface BatchCommand {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
}

const encodeCommands = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Array(Schema.String)]))),
);

class BatchedRead extends Request.Class<
  BatchCommand & {
    readonly maxOutputBytes: number;
    readonly run: Effect.Effect<SourceControlHost.SourceControlProcessOutput, AzureDevOpsCliError>;
  },
  SourceControlHost.SourceControlProcessOutput,
  AzureDevOpsCliError
> {}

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
 * On Windows `-X utf8` is the only way in: the launcher's `-I` implies `-E`, so `PYTHONUTF8` and
 * `PYTHONIOENCODING` are ignored, and the ANSI code page loses text `az` cannot encode.
 * Resolved once when the service is built: installing `az` later needs a restart.
 */
export const azureCliInvocation = Effect.fn("AzureDevOpsCli.invocation")(
  function* (): Effect.fn.Return<AzureCliInvocation> {
    const platform = yield* HostProcess.Platform;
    const resolveExecutable = yield* SpawnExecutableResolution;
    const env = yield* HostProcess.Environment;
    const installFor = yield* AzureCliInstallLocation;
    const interpreter = yield* Effect.promise(async () => {
      const launcher = await resolveExecutable("az", platform, env);
      const install = launcher === undefined ? undefined : installFor(launcher, env);
      if (install === undefined) return undefined;
      for (const candidate of install.interpreters) {
        // A path was checked where the launcher was read; a name is looked up as the launcher would.
        const command = /[\\/]/u.test(candidate)
          ? candidate
          : await resolveExecutable(candidate, platform, env);
        if (command !== undefined) return { command, install };
      }
      return undefined;
    });
    // Unrecognized installs (pipx's Scripts\az.exe, a wrapper script) keep the launcher.
    if (interpreter === undefined) return { command: "az", args: [] };
    const { command, install } = interpreter;
    return platform === "win32"
      ? {
          command,
          args: ["-X", "utf8", ...install.options, "-Bm", "azure.cli"],
          env: install.env,
          batch: {
            command,
            args: ["-X", "utf8", ...install.options, "-B", "-c", BATCH_SCRIPT],
            env: install.env,
            foreground: true,
          },
        }
      : {
          // One command still goes through the launcher, which is what the user runs.
          command: "az",
          args: [],
          batch: {
            command,
            args: [...install.options, "-c", BATCH_SCRIPT],
            env: install.env,
            foreground: false,
          },
        };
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

/** @public */
export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const invocation = yield* azureCliInvocation();
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const readPrimaryRemote = (cwd: string, timeoutMs: number) =>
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
        timeoutMs,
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

  // Reads of one checkout that start together share a lookup, so they reach one batch together.
  // Nothing is kept once it answers: the remote may change before the next read.
  const remoteLookups = new Map<string, Deferred.Deferred<string | null>>();
  const sharedPrimaryRemote = (cwd: string) =>
    Effect.suspend(() => {
      const running = remoteLookups.get(cwd);
      if (running !== undefined) return Deferred.await(running);
      const lookup = Deferred.makeUnsafe<string | null>();
      remoteLookups.set(cwd, lookup);
      return readPrimaryRemote(cwd, AZ_TIMEOUT_MS).pipe(
        Effect.onExit((exit) => {
          remoteLookups.delete(cwd);
          return Deferred.succeed(lookup, Exit.isSuccess(exit) ? exit.value : null);
        }),
      );
    });

  const failure = (input: BatchCommand, cause: VcsError) =>
    AzureDevOpsCommandFailedError.fromVcsError(
      { operation: "execute", command: "az", cwd: input.cwd, argumentCount: input.args.length },
      cause,
    );

  /**
   * One process for the commands, each answered as `execute` would: its output, or the failure az
   * named. Undefined is a command the batch could not answer, to be run by itself.
   */
  const executeBatch = Effect.fn("AzureDevOpsCli.executeBatch")(function* (input: {
    readonly commands: ReadonlyArray<BatchCommand>;
    readonly batch: NonNullable<AzureCliInvocation["batch"]>;
  }) {
    // Random, so nothing a command prints can pass for the marker that ends its output.
    const boundary = SecureRandom.uuidV4Unsafe();
    return yield* process
      .run({
        operation: "AzureDevOpsCli.executeBatch",
        command: input.batch.command,
        args: [...input.batch.args, boundary],
        // Each command changes to its own directory, so one that is gone fails alone.
        cwd: homeDirectory,
        env: input.batch.env,
        stdin: encodeCommands(input.commands.map((command) => [command.cwd, command.args])),
        timeoutMs: AZ_TIMEOUT_MS,
        maxOutputBytes: input.commands.length * BATCH_OUTPUT_BYTES_PER_COMMAND,
      })
      .pipe(
        Effect.map((output) => {
          const stdout = batchSegments(output.stdout, boundary);
          const stderr = batchSegments(output.stderr, boundary);
          return input.commands.map((command, index) => {
            const written = stdout[index];
            const logged = stderr[index];
            if (written === undefined || logged === undefined) return undefined;
            if (written.exitCode === "0") {
              return Result.succeed({
                ...output,
                stdout: written.text,
                stderr: logged.text,
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            // Asking again would only repeat a sign-in, throttling or missing pull request.
            const failureKind = classifyAzFailure(logged.text);
            return failureKind === null
              ? undefined
              : Result.fail(
                  failure(
                    command,
                    VcsProcessExitError.fromProcessExit(
                      {
                        operation: "AzureDevOpsCli.executeBatch",
                        command: "az",
                        cwd: command.cwd,
                        argumentCount: command.args.length,
                      },
                      {
                        exitCode: Number(written.exitCode) || 1,
                        stderr: logged.text,
                        stderrTruncated: false,
                      },
                      failureKind,
                      { notFoundDetail: "Pull request not found." },
                    ),
                  ),
                );
          });
        }),
        // Whatever the batch could not answer is asked again, one command per process.
        Effect.orElseSucceed(() => []),
      );
  });

  // One key for every checkout: these reads name their organization, so worktrees share a process.
  const batchedReads =
    invocation.batch === undefined
      ? null
      : RequestResolver.makeWith<BatchedRead>({
          batchKey: () => "az",
          delay: Effect.sleep(BATCH_WINDOW),
          collectWhile: () => true,
          runAll: Effect.fnUntraced(
            function* (entries) {
              const answered =
                entries.length < 2 || invocation.batch === undefined
                  ? []
                  : yield* executeBatch({
                      commands: entries.map(({ request }) => request),
                      batch: invocation.batch,
                    });
              yield* Effect.forEach(
                entries,
                (entry, index) => {
                  const answer = answered[index];
                  // Alone, the host applies the read's own limit.
                  const fits =
                    answer !== undefined &&
                    (Result.isFailure(answer) ||
                      Buffer.byteLength(answer.success.stdout) <= entry.request.maxOutputBytes);
                  return (fits ? Effect.fromResult(answer) : entry.request.run).pipe(
                    Effect.exit,
                    Effect.map((exit) => entry.completeUnsafe(exit)),
                  );
                },
                { concurrency: BATCH_RERUN_CONCURRENCY, discard: true },
              );
            },
            Effect.provideService(SourceControlHost.Background, true),
          ),
        }).pipe(RequestResolver.batchN(BATCH_COMMANDS));

  const reusable = new Map<
    string,
    { readonly output: SourceControlHost.SourceControlProcessOutput; readonly expiresAt: number }
  >();
  /**
   * For an `az` that cannot be batched: background reads repeat what the same read found within
   * `UNBATCHED_REUSE_MS`. A read someone waits for always runs, and replaces what is kept.
   */
  const reuse = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    run: Effect.Effect<SourceControlHost.SourceControlProcessOutput, AzureDevOpsCliError>,
  ) {
    const key = args.join("\0");
    const known = reusable.get(key);
    if (
      known !== undefined &&
      known.expiresAt > (yield* Clock.currentTimeMillis) &&
      (yield* SourceControlHost.Background)
    ) {
      return known.output;
    }
    const output = yield* run;
    const found = output.stdout.trim();
    // A branch's pull request has to show once it is opened, so a list that found none is not kept.
    if (found.length === 0 || output.stdoutTruncated || (args[2] === "list" && found === "[]")) {
      reusable.delete(key);
      return output;
    }
    if (reusable.size >= UNBATCHED_REUSE_CAPACITY) reusable.clear();
    reusable.set(key, {
      output,
      expiresAt: (yield* Clock.currentTimeMillis) + UNBATCHED_REUSE_MS,
    });
    return output;
  });

  const execute: AzureDevOpsCli["Service"]["execute"] = Effect.fn("AzureDevOpsCli.execute")(
    function* (input) {
      // Only reads with nothing of their own to wait on or send can share a process or an answer.
      const shareable =
        input.batchable === true && input.stdin === undefined && input.timeoutMs === undefined;
      let args = input.args;
      if (detectsScope(args)) {
        // Windows az running in WSL cannot inspect the server's Linux checkout.
        const remoteUrl =
          input.remoteUrl ??
          (yield* shareable
            ? sharedPrimaryRemote(input.cwd)
            : readPrimaryRemote(input.cwd, input.timeoutMs ?? AZ_TIMEOUT_MS));
        if (remoteUrl !== null) args = scopeAzureCliArgs(args, remoteUrl);
      }
      const run = Effect.suspend(() =>
        process.run({
          operation: "AzureDevOpsCli.execute",
          command: invocation.command,
          args: [...invocation.args, ...args],
          cwd: input.cwd,
          ...(invocation.env === undefined ? {} : { env: invocation.env }),
          ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
          classifyFailure: classifyAzFailure,
          notFoundDetail: "Pull request not found.",
          timeoutMs: input.timeoutMs ?? AZ_TIMEOUT_MS,
          ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
        }),
      ).pipe(Effect.mapError((error) => failure(input, error)));
      if (!shareable) {
        // Anything else may change what a read would find.
        reusable.clear();
        return yield* run;
      }
      // With `--detect true` left in, az reads the organization from the directory it runs in.
      if (detectsScope(args)) return yield* run;
      if (batchedReads === null) return yield* reuse(args, run);
      if (!(yield* SourceControlHost.Background)) return yield* run;
      return yield* Effect.request(
        new BatchedRead({
          cwd: input.cwd,
          args,
          maxOutputBytes: input.maxOutputBytes ?? BATCH_OUTPUT_BYTES_PER_COMMAND,
          run,
        }),
        batchedReads,
      );
    },
  );

  const executeAll: AzureDevOpsCli["Service"]["executeAll"] = Effect.fn(
    "AzureDevOpsCli.executeAll",
  )(function* (input: {
    readonly cwd: string;
    readonly commands: ReadonlyArray<ReadonlyArray<string>>;
    readonly concurrency: number;
  }) {
    const { batch } = invocation;
    const answered =
      batch?.foreground !== true || input.commands.length < 2 || input.commands.some(detectsScope)
        ? []
        : yield* executeBatch({
            commands: input.commands.map((args) => ({ cwd: input.cwd, args })),
            batch,
          });
    const results = yield* Effect.forEach(
      input.commands,
      (args, index) => {
        const answer = answered[index];
        return answer === undefined
          ? Effect.result(execute({ cwd: input.cwd, args }))
          : Effect.succeed(answer);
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
