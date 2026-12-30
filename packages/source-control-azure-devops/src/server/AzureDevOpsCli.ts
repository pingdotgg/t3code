import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- az's own extension path layout, joined for the host platform.
import * as NodePath from "node:path";
import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  trimAsciiWhitespace,
} from "@t3tools/contracts/baseSchemas";
import type { SourceControlRepositoryVisibility } from "@t3tools/contracts/sourceControl";
import type { VcsError, VcsProcessExitFailureKind } from "@t3tools/contracts/vcs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { PullRequestCheckoutRemote } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { AzureCliInstallLocation } from "./azureCliLauncher.ts";
import {
  decodeAzureDevOpsPullRequestJson,
  decodeAzureDevOpsPullRequestListJson,
  type NormalizedAzureDevOpsPullRequestRecord,
} from "./azureDevOpsPullRequests.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

import * as AzureDevOpsCredentials from "./AzureDevOpsCredentials.ts";
import { azureDevOpsOrganizationKey } from "../shared/organization.ts";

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

export class AzureDevOpsSavedTokenUnreadableError extends Schema.TaggedError<AzureDevOpsSavedTokenUnreadableError>()(
  "AzureDevOpsSavedTokenUnreadableError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "The token saved for this organization could not be read from its secret provider. Unlock or fix it in Settings, then try again.";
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

export class AzureDevOpsRemoteDiscoveryError extends Schema.TaggedError<AzureDevOpsRemoteDiscoveryError>()(
  "AzureDevOpsRemoteDiscoveryError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "The Azure DevOps remote could not be determined. Check the checkout and its git remotes, then retry.";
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
  AzureDevOpsSavedTokenUnreadableError,
  AzureDevOpsRemoteDiscoveryError,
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

interface AzureDevOpsCommandInput {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  /** Undefined discovers a remote when needed. Null means discovery already found none. */
  readonly remoteUrl?: string | null;
  readonly maxOutputBytes?: number;
  readonly stdin?: string;
}

type AzureDevOpsCommand = Effect.Effect<
  SourceControlHost.SourceControlProcessOutput,
  AzureDevOpsCliError
>;

export class AzureDevOpsCli extends Context.Service<
  AzureDevOpsCli,
  {
    readonly resolveCheckoutRemote: (input: {
      readonly cwd: string;
      readonly timeoutMs?: number;
    }) => Effect.Effect<string | null, AzureDevOpsRemoteDiscoveryError>;
    readonly readDefaults: (input: {
      readonly cwd: string;
      readonly timeoutMs?: number;
      readonly includeProject?: boolean;
    }) => Effect.Effect<
      { readonly organization: string; readonly project?: string } | null,
      AzureDevOpsCliError
    >;
    /** Resolve the organization once and defer running az until the CLI path is needed. */
    readonly prepareCommand: (
      input: AzureDevOpsCommandInput,
    ) => Effect.Effect<
      { readonly organization: string | undefined; readonly run: AzureDevOpsCommand },
      AzureDevOpsCliError
    >;
    readonly execute: (input: AzureDevOpsCommandInput) => AzureDevOpsCommand;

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

function parseCheckoutRemotes(output: string) {
  if (output !== "" && !output.endsWith("\n")) return null;
  const fetch = new Map<string, string>();
  const push = new Map<string, string>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    // Git lists remotes configured with only a refspec as a name and an empty URL.
    if (/^\S+\t?[\r]?$/u.test(line)) continue;
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^(\S+)\t(\S+(?: +\S+)*?) \((fetch|push)\)(?: \[[^[\]]+\])?$/u.exec(trimmed);
    if (!match?.[1] || !match[2]) return null;
    const urls = match[3] === "fetch" ? fetch : push;
    if (urls === push || !urls.has(match[1])) urls.set(match[1], match[2]);
  }
  return { fetch, push };
}

function selectCheckoutRemote({
  fetch,
  push,
}: NonNullable<ReturnType<typeof parseCheckoutRemotes>>) {
  // T3 scopes to origin's fetch remote when it can. Otherwise follow the extension's detection:
  // origin's push remote if it looks like Azure DevOps, then the first other one that does.
  const origin = fetch.get("origin");
  if (origin !== undefined && scopeFromRemoteUrl(origin) !== null) return origin;
  const originPush = push.get("origin");
  if (originPush !== undefined && isAzCandidate(originPush)) return originPush;
  return (
    [...push.values()].find(isAzCandidate) ??
    [...fetch.values()].find((url) => scopeFromRemoteUrl(url) !== null) ??
    null
  );
}

/** The remote that scopes `az` when T3 selected none, from `git remote -v` output. */
export function primaryRemoteUrl(output: string) {
  const remotes = parseCheckoutRemotes(output);
  return remotes === null ? null : selectCheckoutRemote(remotes);
}

const isAzCandidate = (url: string): boolean => {
  const remote = parseCheckoutRemoteUrl(url);
  if (remote === null || remote.hostname === "github.com") return false;
  const path = remote.pathname.toLowerCase();
  if (path.includes("/_git/") || path.includes("/_ssh/")) return true;
  return (
    remote.protocol === "ssh:" &&
    (remote.hostname === "ssh.dev.azure.com" || remote.hostname === "vs-ssh.visualstudio.com")
  );
};

function parseCheckoutRemoteUrl(remote: string) {
  const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/u.exec(remote);
  return URL.parse(remote.includes("://") ? remote : scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
}

function scopeFromRemoteUrl(remote: string) {
  try {
    const url = parseCheckoutRemoteUrl(remote);
    if (url === null) return null;
    const legacy = url.hostname.endsWith(".visualstudio.com");
    const parts = url.pathname.slice(1).replace(/\/+$/u, "").split("/").map(decodeURIComponent);
    let organization: string | undefined;
    if (
      url.protocol === "ssh:" &&
      (url.hostname === "ssh.dev.azure.com" || url.hostname === "vs-ssh.visualstudio.com")
    ) {
      if (parts.length !== 4 || parts.shift() !== "v3") return null;
      organization = parts.shift();
    } else if (url.protocol === "https:" && url.port === "") {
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

const ORGANIZATION_OPTION = /^(?:--organization|--org)(?:=|$)/u;
const PROJECT_OPTION = /^(?:--project|-p)(?:=|$)/u;
const DEFAULT_OVERRIDE_ENV = {
  organization: "AZURE_DEVOPS_EXT__DEFAULTS_ORGANIZATION",
  project: "AZURE_DEVOPS_EXT__DEFAULTS_PROJECT",
} as const;

function organizationArg(args: ReadonlyArray<string>): string | undefined {
  const index = args.findIndex((arg) => ORGANIZATION_OPTION.test(arg));
  if (index === -1) return undefined;
  const arg = args[index]!;
  const equals = arg.indexOf("=");
  return equals === -1 ? args[index + 1] : arg.slice(equals + 1);
}

const needsOrganization = (args: ReadonlyArray<string>) =>
  args[0] !== "account" && args.includes("--detect") && !hasOption(args, ORGANIZATION_OPTION);

/** Whether `az` would inspect the checkout before applying its defaults. */
const detectsScope = (args: ReadonlyArray<string>) =>
  needsOrganization(args) && args[args.indexOf("--detect") + 1] === "true";

/** Replaces `--detect true` with the scope of an Azure remote. */
export function scopeAzureCliArgs(
  args: ReadonlyArray<string>,
  remoteUrl: string,
): ReadonlyArray<string> {
  const scope = detectsScope(args) ? scopeFromRemoteUrl(remoteUrl) : null;
  return scope === null ? args : pinScope(args, scope);
}

// PR-ID commands and devops invoke accept only organization scope.
const acceptsProject = (args: ReadonlyArray<string>) =>
  args[0] === "repos" &&
  (args[1] === "show" ||
    args[1] === "create" ||
    (args[1] === "pr" && (args[2] === "list" || args[2] === "create")));

function pinScope(
  args: ReadonlyArray<string>,
  scope: { readonly organization: string; readonly project?: string; readonly repository?: string },
) {
  const scoped = [...args, "--organization", scope.organization];
  const detect = args.indexOf("--detect");
  if (detect !== -1) scoped[detect + 1] = "false";
  if (!acceptsProject(args)) return scoped;
  // Joined so a name starting with `-` stays the option's value.
  if (scope.project !== undefined && !hasOption(args, PROJECT_OPTION)) {
    scoped.push(`--project=${scope.project}`);
  }
  if (
    scope.repository !== undefined &&
    args[1] !== "create" &&
    !hasOption(args, /^(?:--repository|-r)(?:=|$)/u)
  ) {
    scoped.push(`--repository=${scope.repository}`);
  }
  return scoped;
}

function cliDefaults(output: string) {
  const defaults = new Map<string, string>();
  let inDefaults = false;
  for (const line of output.split(/\r?\n/u)) {
    const section = /^\[([^\]]+)\]\s*$/u.exec(line);
    if (section) inDefaults = section[1] === "defaults";
    if (!inDefaults) continue;
    const entry = /^(organization|project)\s*=\s*(.*)$/u.exec(line);
    if (entry?.[1] && entry[2]) defaults.set(entry[1], entry[2].trim());
  }
  return defaults;
}

const decodeCliConfig = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ name: Schema.String, source: Schema.String, value: Schema.String }),
    ),
  ),
);

function wslCredentialEnvironment(
  environment: NodeJS.ProcessEnv,
  extensionDir: string,
): NodeJS.ProcessEnv {
  const forwarded = [
    "AZURE_DEVOPS_EXT_PAT/w",
    "AZURE_CONFIG_DIR/pw",
    NodePath.win32.isAbsolute(extensionDir) && !extensionDir.startsWith("/")
      ? "AZURE_EXTENSION_DIR/w"
      : "AZURE_EXTENSION_DIR/pw",
  ];
  const overridden = new Set(forwarded.map((entry) => entry.split("/")[0]));
  return {
    WSLENV: [
      ...(environment.WSLENV ?? "")
        .split(":")
        .filter((entry) => entry.length > 0 && !overridden.has(entry.split("/")[0])),
      ...forwarded,
    ].join(":"),
  };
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
export const azureCliInvocation = Effect.fn("AzureDevOpsCli.invocation")(function* () {
  if ((yield* HostProcess.Platform) !== "win32") {
    return { command: "az", args: [] } satisfies AzureCliInvocation;
  }
  const resolveExecutable = yield* SpawnExecutableResolution;
  const env = yield* HostProcess.Environment;
  const launcher = yield* Effect.promise(async () => resolveExecutable("az", "win32", env));
  const installFor = yield* AzureCliInstallLocation;
  const install = launcher === undefined ? undefined : installFor(launcher);
  // Unrecognized installs (pipx's Scripts\az.exe) keep the launcher and today's decode.
  return install === undefined
    ? ({ command: "az", args: [] } satisfies AzureCliInvocation)
    : ({
        command: install.interpreter,
        args: ["-X", "utf8", "-IBm", "azure.cli"],
        // What the launcher sets before running this same interpreter.
        env: { AZ_INSTALLER: install.installer },
        batchArgs: ["-X", "utf8", "-IB", "-c", BATCH_SCRIPT],
      } satisfies AzureCliInvocation);
});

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
  const credentials = yield* AzureDevOpsCredentials.AzureDevOpsCredentials;
  const fileSystem = yield* FileSystem.FileSystem;
  const scope = yield* Scope.Scope;
  const environment = yield* HostProcess.Environment;
  const isWsl =
    (yield* HostProcess.Platform) === "linux" &&
    (environment.WSL_DISTRO_NAME !== undefined || environment.WSL_INTEROP !== undefined);
  const localExtensionDir =
    environment.AZURE_EXTENSION_DIR ||
    NodePath.join(
      environment.AZURE_CONFIG_DIR || NodePath.join(yield* HostProcess.HomeDirectory, ".azure"),
      "cliextensions",
    );

  // The extension tries every az login account before AZURE_DEVOPS_EXT_PAT, so a run with a
  // saved token gets a config directory with no accounts. It keeps the user's extensions.
  const configDirLock = yield* Semaphore.make(1);
  let configDir: string | undefined;
  const isolatedConfigDir = configDirLock.withPermit(
    Effect.suspend(() =>
      configDir !== undefined
        ? Effect.succeed(configDir)
        : fileSystem.makeTempDirectoryScoped({ prefix: "t3code-az-" }).pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.tap((directory) => Effect.sync(() => (configDir = directory))),
          ),
    ),
  );

  const invocation = yield* azureCliInvocation();

  const readDefaults: AzureDevOpsCli["Service"]["readDefaults"] = Effect.fn(
    "AzureDevOpsCli.readDefaults",
  )(function* (input) {
    const errorContext = (argumentCount: number) =>
      ({ operation: "execute", command: "az", cwd: input.cwd, argumentCount }) as const;
    const unverifiable = (cause: string) =>
      new AzureDevOpsRemoteDiscoveryError({ ...errorContext(3), cause });
    const readConfig = (args: ReadonlyArray<string>) =>
      process
        .run({
          operation: "AzureDevOpsCli.readDefaults",
          command: invocation.command,
          args: [...invocation.args, ...args, "--only-show-errors"],
          cwd: input.cwd,
          ...(invocation.env === undefined ? {} : { env: invocation.env }),
          timeoutMs: input.timeoutMs ?? AZ_TIMEOUT_MS,
          maxOutputBytes: 64 * 1024,
        })
        .pipe(
          Effect.mapError((cause) =>
            AzureDevOpsCommandFailedError.fromVcsError(errorContext(args.length), cause),
          ),
          Effect.flatMap((output) =>
            output.stdoutTruncated || output.stdoutInvalidUtf8
              ? Effect.fail(
                  unverifiable("Azure DevOps CLI defaults output was incomplete or invalid"),
                )
              : Effect.succeed(output.stdout),
          ),
        );
    const listing = yield* readConfig(["devops", "configure", "--list"]);
    const defaults = cliDefaults(listing);
    const listedOverrides = new Set(listing.split(/\r?\n/u).map((line) => line.trim()));
    const wslOverrides = new Map<string, string>();
    if (isWsl) {
      const names =
        input.includeProject === false
          ? (["organization"] as const)
          : (["organization", "project"] as const);
      const requested = names.filter((name) => listedOverrides.has(DEFAULT_OVERRIDE_ENV[name]));
      if (requested.length > 0) {
        // The extension lists override names. The same az process environment can expose their
        // values through core config, where this section uses the extension's variable prefix.
        const query = `[?${requested.map((name) => `name=='${name}'`).join(" || ")}]`;
        const decoded = decodeCliConfig(
          yield* readConfig([
            "config",
            "get",
            "devops_ext__defaults",
            "--query",
            query,
            "--output",
            "json",
          ]),
        );
        if (Result.isFailure(decoded)) {
          return yield* unverifiable("The Azure DevOps CLI override values could not be read");
        }
        for (const name of requested) {
          const key = DEFAULT_OVERRIDE_ENV[name];
          const matches = decoded.success.filter((entry) => entry.name === name);
          if (matches.length !== 1 || matches[0]?.source !== key) {
            return yield* unverifiable(
              `The Azure DevOps CLI ${name} override could not be verified`,
            );
          }
          wslOverrides.set(key, matches[0].value);
        }
      }
    }
    const override = (key: string) => (isWsl ? wslOverrides.get(key) : environment[key]);
    const organizationOverride = override(DEFAULT_OVERRIDE_ENV.organization);
    if (
      listedOverrides.has(DEFAULT_OVERRIDE_ENV.organization) &&
      organizationOverride === undefined
    ) {
      return yield* unverifiable(
        "The Azure DevOps CLI organization override could not be read from its environment",
      );
    }
    const organization = organizationOverride ?? defaults.get("organization");
    // Azure DevOps Server URLs stay with the CLI's native defaults.
    if (organization === undefined || azureDevOpsOrganizationKey(organization) === null) {
      if (isWsl) {
        return yield* unverifiable("The Azure DevOps CLI has no usable default organization");
      }
      return null;
    }
    const url = URL.parse(organization);
    if (url?.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return yield* unverifiable("The Azure DevOps CLI default is not an HTTPS organization URL");
    }
    if (input.includeProject === false) return { organization };
    const projectOverride = override(DEFAULT_OVERRIDE_ENV.project);
    if (listedOverrides.has(DEFAULT_OVERRIDE_ENV.project) && projectOverride === undefined) {
      return yield* unverifiable(
        "The Azure DevOps CLI project override could not be read from its environment",
      );
    }
    const project = projectOverride ?? defaults.get("project");
    if (isWsl && !project?.trim()) {
      return yield* unverifiable("The Azure DevOps CLI has no usable default project");
    }
    if (project !== undefined && /^@|[\p{Cc}]/u.test(project)) {
      return yield* unverifiable(
        "The Azure DevOps CLI project default cannot be passed as a command option",
      );
    }
    return { organization, ...(project ? { project } : {}) };
  });

  let wslExtensionDir = environment.AZURE_EXTENSION_DIR;
  const credentialExtensionDir = Effect.fn("AzureDevOpsCli.credentialExtensionDir")(function* (
    context: Pick<
      AzureDevOpsSavedTokenUnreadableError,
      "operation" | "command" | "cwd" | "argumentCount"
    >,
  ) {
    if (!isWsl) return localExtensionDir;
    if (wslExtensionDir) return wslExtensionDir;
    // The az on PATH can be a Windows launcher. Ask that installation for its extension path.
    const output = yield* process
      .run({
        operation: "AzureDevOpsCli.extensionPath",
        command: invocation.command,
        args: [
          ...invocation.args,
          "extension",
          "show",
          "--name",
          "azure-devops",
          "--query",
          "path",
          "--output",
          "tsv",
          "--only-show-errors",
        ],
        cwd: context.cwd,
        timeoutMs: AZ_TIMEOUT_MS,
        maxOutputBytes: 16 * 1024,
      })
      .pipe(Effect.mapError((cause) => AzureDevOpsCommandFailedError.fromVcsError(context, cause)));
    const path = output.stdout.trim();
    const pathApi = path.startsWith("/") ? NodePath.posix : NodePath.win32;
    if (
      output.stdoutTruncated ||
      output.stdoutInvalidUtf8 ||
      !pathApi.isAbsolute(path) ||
      /[\p{Cc}]/u.test(path) ||
      pathApi.basename(path) !== "azure-devops"
    ) {
      return yield* new AzureDevOpsCommandFailedError({
        ...context,
        cause: "The Azure DevOps extension path could not be determined",
      });
    }
    wslExtensionDir = pathApi.dirname(path);
    return wslExtensionDir;
  });

  const resolveCheckoutRemote: AzureDevOpsCli["Service"]["resolveCheckoutRemote"] = Effect.fn(
    "AzureDevOpsCli.resolveCheckoutRemote",
  )(function* (input) {
    const failed = (cause: unknown) =>
      new AzureDevOpsRemoteDiscoveryError({
        operation: "execute",
        command: "az",
        cwd: input.cwd,
        argumentCount: 0,
        cause,
      });
    // Windows az running in WSL cannot inspect the server's Linux checkout.
    const result = yield* process
      .run({
        operation: "AzureDevOpsCli.resolveScope",
        command: "git",
        args: ["remote", "-v"],
        cwd: input.cwd,
        env: {
          LC_ALL: "C",
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_OBJECT_DIRECTORY: undefined,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        },
        timeoutMs: input.timeoutMs ?? AZ_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024,
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(failed));
    if (
      result.exitCode === 128 &&
      !result.stderrTruncated &&
      !result.stderrInvalidUtf8 &&
      /^fatal: not a git repository(?: \(or any of the parent directories\): \.git| \(or any parent up to mount point [^\r\n]+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.)?$/.test(
        result.stderr.trimEnd(),
      )
    ) {
      return null;
    }
    const remotes =
      result.exitCode === 0 && !result.stdoutTruncated && !result.stdoutInvalidUtf8
        ? parseCheckoutRemotes(result.stdout)
        : null;
    if (remotes === null) return yield* failed("git remote output was incomplete or invalid");
    return selectCheckoutRemote(remotes);
  });

  const credentialEnvironment = Effect.fn("AzureDevOpsCli.credentialEnvironment")(function* (
    organization: string | undefined,
    context: Pick<
      AzureDevOpsSavedTokenUnreadableError,
      "operation" | "command" | "cwd" | "argumentCount"
    >,
  ) {
    if (organization === undefined) return invocation.env;
    const saved = yield* credentials
      .savedToken(organization)
      .pipe(
        Effect.mapError((cause) => new AzureDevOpsSavedTokenUnreadableError({ ...context, cause })),
      );
    if (Option.isNone(saved)) return invocation.env;
    const extensionDir = yield* credentialExtensionDir(context);
    return {
      ...invocation.env,
      ...(isWsl ? wslCredentialEnvironment(environment, extensionDir) : {}),
      AZURE_CONFIG_DIR: yield* isolatedConfigDir.pipe(
        Effect.mapError((cause) => new AzureDevOpsCommandFailedError({ ...context, cause })),
      ),
      AZURE_EXTENSION_DIR: extensionDir,
      AZURE_DEVOPS_EXT_PAT: Redacted.value(saved.value),
    };
  });

  const prepareCommand: AzureDevOpsCli["Service"]["prepareCommand"] = Effect.fn(
    "AzureDevOpsCli.prepareCommand",
  )(function* (input) {
    const context = {
      operation: "execute",
      command: "az",
      cwd: input.cwd,
      argumentCount: input.args.length,
    } as const;
    const detect = detectsScope(input.args);
    const remoteUrl =
      input.remoteUrl !== undefined
        ? input.remoteUrl
        : detect
          ? ((yield* PullRequestCheckoutRemote) ?? (yield* resolveCheckoutRemote(input)))
          : null;
    let args = remoteUrl === null ? input.args : scopeAzureCliArgs(input.args, remoteUrl);
    if (
      detect &&
      args === input.args &&
      remoteUrl !== null &&
      azureDevOpsOrganizationKey(remoteUrl) !== null
    ) {
      return yield* new AzureDevOpsRemoteDiscoveryError({
        ...context,
        cause: "The selected Azure DevOps remote cannot scope this command",
      });
    }
    if ((remoteUrl === null || !isAzCandidate(remoteUrl)) && needsOrganization(args)) {
      const defaults = yield* readDefaults({
        ...input,
        includeProject: acceptsProject(args) && !hasOption(args, PROJECT_OPTION),
      });
      if (defaults !== null) args = pinScope(args, defaults);
    }
    const organization = organizationArg(args);
    const run = Effect.gen(function* () {
      const env = yield* credentialEnvironment(organization, context);
      return yield* process
        .run({
          operation: "AzureDevOpsCli.execute",
          command: invocation.command,
          args: [...invocation.args, ...args],
          cwd: input.cwd,
          ...(env === undefined ? {} : { env }),
          ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
          classifyFailure: classifyAzFailure,
          notFoundDetail: "Pull request not found.",
          timeoutMs: input.timeoutMs ?? AZ_TIMEOUT_MS,
          ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
        })
        .pipe(
          Effect.mapError((error) => AzureDevOpsCommandFailedError.fromVcsError(context, error)),
        );
    });
    return { organization, run };
  });

  const execute: AzureDevOpsCli["Service"]["execute"] = Effect.fn("AzureDevOpsCli.execute")(
    function* (input) {
      const command = yield* prepareCommand(input);
      return yield* command.run;
    },
  );

  const executeBatch = Effect.fn("AzureDevOpsCli.executeBatch")(function* (input: {
    readonly cwd: string;
    readonly commands: ReadonlyArray<ReadonlyArray<string>>;
    readonly batchArgs: ReadonlyArray<string>;
    readonly organization: string | undefined;
  }) {
    const env = yield* credentialEnvironment(input.organization, {
      operation: "execute",
      command: "az",
      cwd: input.cwd,
      argumentCount: input.commands[0]?.length ?? 0,
    });
    // Random, so nothing a command prints can pass for the marker that ends its output.
    const boundary = SecureRandom.uuidV4Unsafe();
    return yield* process
      .run({
        operation: "AzureDevOpsCli.executeBatch",
        command: invocation.command,
        args: [...input.batchArgs, boundary],
        cwd: input.cwd,
        ...(env === undefined ? {} : { env }),
        stdin: encodeCommands(input.commands),
        timeoutMs: AZ_TIMEOUT_MS,
        maxOutputBytes: input.commands.length * BATCH_OUTPUT_BYTES_PER_COMMAND,
      })
      .pipe(
        Effect.map((output) => {
          const stdout = batchSegments(output.stdout, boundary);
          const stderr = batchSegments(output.stderr, boundary);
          return input.commands.map((_, index) => {
            const written = stdout[index];
            const logged = stderr[index];
            return written?.exitCode === "0" && logged !== undefined
              ? {
                  ...output,
                  stdout: written.text,
                  stderr: logged.text,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                }
              : undefined;
          });
        }),
        // Whatever the batch could not answer is asked again, one command per process.
        Effect.orElseSucceed(() => []),
      );
  });

  const executeAll: AzureDevOpsCli["Service"]["executeAll"] = Effect.fn(
    "AzureDevOpsCli.executeAll",
  )(function* (input: {
    readonly cwd: string;
    readonly commands: ReadonlyArray<ReadonlyArray<string>>;
    readonly concurrency: number;
  }) {
    const { batchArgs } = invocation;
    const organization = organizationArg(input.commands[0] ?? []);
    // One process has one credential environment. Mixed scopes use individual commands.
    const canBatch =
      batchArgs !== undefined &&
      input.commands.length > 1 &&
      input.commands.every(
        (args) => !needsOrganization(args) && organizationArg(args) === organization,
      );
    const answered = canBatch
      ? yield* executeBatch({ ...input, batchArgs, organization }).pipe(
          Effect.orElseSucceed(() => []),
        )
      : [];
    const results = yield* Effect.forEach(
      input.commands,
      (args, index) => {
        const output = answered[index];
        return output === undefined
          ? Effect.result(execute({ cwd: input.cwd, args }))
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
    resolveCheckoutRemote,
    readDefaults,
    prepareCommand,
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
