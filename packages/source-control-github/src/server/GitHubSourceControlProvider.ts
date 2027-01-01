import { TrimmedNonEmptyString, trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import { requireSettingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import {
  SourceControlFailureReason,
  SourceControlProviderKind,
  SourceControlProviderError,
  type ChangeRequest,
  type SourceControlProviderDiscoveryItem,
  type SourceControlRepositoryCloneUrls,
} from "@t3tools/contracts/sourceControl";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as GraphQL from "effect/graphql/GraphQL";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQLClientError from "effect/graphql/GraphQLClientError";
import * as GraphQLGroup from "effect/graphql/GraphQLGroup";
import * as GraphQLResolver from "effect/graphql/GraphQLResolver";
import * as Option from "effect/Option";
import * as RequestResolver from "effect/RequestResolver";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as NodePath from "@effect/platform-node/NodePath";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { isWindowsGhExecutable, LOGIN } from "./gitCredential.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubChangeRequestTemplate from "./gitHubChangeRequestTemplate.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import {
  normalizeGitHubPullRequestRecord,
  type NormalizedGitHubPullRequestRecord,
} from "./gitHubPullRequests.ts";
import {
  gitHubApiHostForRemote,
  parseFetchRemotes,
  parseGitHubRepositorySelector,
  parsePullRequestReference,
  resolveGitHubRepository,
  type GitHubRepositoryLocator,
} from "./gitHubRepositoryResolution.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  effectiveGitHubAccount,
  findAuthenticatedGitHubAccount,
  parseGitHubAuthStatus,
  type GitHubAuthStatusAccount,
} from "./gitHubAuthStatus.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  combinedAuthOutput,
  firstSafeAuthLine,
  probeSourceControlProvider,
  providerAuth,
  type SourceControlAuthProbeInput,
  type SourceControlCliDiscoverySpec,
  type SourceControlManagedCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  parseGitRemoteHost,
  readSourceControlHostSettings,
  unknownRemoteProvider,
} from "@t3tools/source-control-core/shared/definition";

import * as GitHubClient from "../shared/definition.ts";
import { makeGhProcess, makeShouldDisableGhBus } from "./gitHubCliProcess.ts";
import {
  PullRequestByNumber,
  PullRequestNode,
  PullRequestsByHead,
} from "./sourceControlProvider.graphql.ts";

// Decode rows separately to isolate malformed PRs within shared documents.
const LenientPullRequestsByHead = GraphQL.query(PullRequestsByHead.name, {
  // `GraphQLResolver.aliased` needs a template per lookup.
  document: PullRequestsByHead.template!,
  variables: PullRequestsByHead.variables,
  result: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        pullRequests: Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.Unknown)) }),
      }),
    ),
  }),
});
const decodePullRequestNode = Schema.decodeUnknownOption(PullRequestNode);

const decodeLinkSubject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ title: Schema.String, body: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
);

function toChangeRequest(record: NormalizedGitHubPullRequestRecord): ChangeRequest {
  return { provider: SourceControlProviderKind.make("github"), ...record };
}

function authAccounts(accounts: ReadonlyArray<GitHubAuthStatusAccount>) {
  return accounts.map((entry) => ({
    host: entry.host,
    account: entry.account,
    active: entry.active,
    authenticated: entry.authenticated,
    ...(entry.error === null ? {} : { error: entry.error }),
    ...(entry.environmentVariable === null
      ? {}
      : { environmentVariable: entry.environmentVariable }),
  }));
}

export function parseGitHubAuth(
  input: SourceControlAuthProbeInput,
  settings: GitHubClient.GitHubSettings = readSourceControlHostSettings(GitHubClient.settings, {}),
) {
  const output = combinedAuthOutput(input);
  const authStatus = parseGitHubAuthStatus(input.stdout);
  const hosts = [...new Set(authStatus.accounts.map((entry) => entry.host))];
  const fallback = findAuthenticatedGitHubAccount(authStatus.accounts);
  const orderedHosts = fallback
    ? [fallback.host, ...hosts.filter((host) => host !== fallback.host)]
    : hosts;
  const chosen = orderedHosts
    .map((host) => effectiveGitHubAccount(host, authStatus.accounts, settings))
    .find((entry) => entry !== undefined);
  const accounts = authStatus.parsed ? { accounts: authAccounts(authStatus.accounts) } : {};

  if (chosen) {
    return {
      ...providerAuth({
        status: "authenticated",
        account: chosen.account,
        host: chosen.host,
        detail:
          chosen.environmentVariable === null
            ? undefined
            : `Using ${chosen.environmentVariable} from the server environment; it overrides the account chosen in Settings.`,
      }),
      ...accounts,
    };
  }

  if (fallback) {
    return {
      ...providerAuth({
        status: "unauthenticated",
        host: fallback.host,
        detail:
          "Every GitHub host gh is signed in to is turned off in Settings → Source control & issues.",
      }),
      ...accounts,
    };
  }

  const failedAccount = authStatus.accounts.find((entry) => entry.active) ?? authStatus.accounts[0];
  if (authStatus.parsed) {
    return {
      ...providerAuth({
        status: "unauthenticated",
        host: failedAccount?.host,
        detail:
          failedAccount?.error ??
          "Run `gh auth login` to authenticate GitHub CLI with an active account.",
      }),
      ...accounts,
    };
  }

  // gh before 2.81.0 rejects --json with a nonzero exit that resembles a signed-out CLI.
  if (input.exitCode !== 0 && output.includes("unknown flag: --json")) {
    return providerAuth({
      status: "unknown",
      detail:
        "GitHub CLI is too old to report sign-in status. Update `gh` to 2.81.0 or newer (for example `brew upgrade gh`) and rescan.",
    });
  }

  if (input.exitCode !== 0) {
    return providerAuth({
      status: "unauthenticated",
      detail: firstSafeAuthLine(output) ?? "Run `gh auth login` to authenticate GitHub CLI.",
    });
  }

  return providerAuth({
    status: "unknown",
    detail: firstSafeAuthLine(output) ?? "GitHub CLI auth status could not be parsed.",
  });
}

export const discovery = {
  type: "cli",
  kind: SourceControlProviderKind.make("github"),
  label: "GitHub",
  executable: "gh",
  versionArgs: ["--version"],
  authArgs: ["auth", "status", "--json", "hosts"],
  parseAuth: parseGitHubAuth,
  installHint:
    "Install the GitHub command-line tool (`gh`) via https://cli.github.com/ or your package manager (for example `brew install gh`).",
} satisfies SourceControlCliDiscoverySpec;

const decodeViewer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ login: Schema.String })),
);

function environmentTokenVariable(environment: NodeJS.ProcessEnv): string | null {
  return ["GH_TOKEN", "GITHUB_TOKEN"].find((name) => environment[name]?.trim()) ?? null;
}

// `gh auth status` may not know environment tokens; check the API.
export const makeDiscovery = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const process = yield* makeGhProcess;
  const environment = yield* HostProcess.Environment;
  const appSignIn = yield* GitHubAppSignIn.GitHubAppSignIn;
  const offerAppSignIn = <A extends SourceControlProviderDiscoveryItem>(item: A): A =>
    appSignIn.enabled ? { ...item, appSignIn: true } : item;

  return {
    type: "managed-cli",
    kind: discovery.kind,
    label: discovery.label,
    installHint: discovery.installHint,
    probe: Effect.fn("GitHubSourceControlProvider.discovery")(function* (cwd: string) {
      const current = yield* sourceControlHost.settings
        .getWithSecrets(GitHubClient.definition.kind)
        .pipe(Effect.orElseSucceed(() => undefined));
      const settings = readSourceControlHostSettings(
        GitHubClient.settings,
        current?.sourceControlHosts[GitHubClient.definition.kind],
      );
      const cli = yield* probeSourceControlProvider({
        cwd,
        process: {
          run: (input) =>
            process.run({ ...input, concurrency: GitHubCredentials.GH_PROCESS_CONCURRENCY }),
        },
        spec: { ...discovery, parseAuth: (input) => parseGitHubAuth(input, settings) },
      });
      const saved = yield* Effect.result(
        requireSettingsSecretLiteral(settings.tokens["github.com"], current?.secretProviders ?? {}),
      );
      if (Result.isFailure(saved) && settings.hosts["github.com"]?.enabled !== false) {
        return offerAppSignIn({
          ...cli,
          status: "available" as const,
          auth: providerAuth({
            status: "unauthenticated",
            host: "github.com",
            detail: saved.failure.message,
          }),
        });
      }
      const savedToken = Result.isSuccess(saved) && saved.success.trim() !== "";
      const signedIn =
        appSignIn.enabled && !savedToken && (settings.signIns["github.com"] ?? "").trim() !== "";
      const variable = environmentTokenVariable(environment);
      const appName = GitHubClient.APP_SIGN_IN.appName;
      const tokenSource = savedToken
        ? "the token saved in Settings"
        : signedIn
          ? `the ${appName} sign-in`
          : variable;
      if (tokenSource === null || settings.hosts["github.com"]?.enabled === false) {
        return offerAppSignIn(cli);
      }
      const viewer = yield* api
        .rest({ host: "github.com", operation: "discovery", path: "user" })
        .pipe(Effect.result);
      const login = Result.isSuccess(viewer)
        ? Option.getOrUndefined(decodeViewer(viewer.success.body))?.login
        : undefined;
      const accounts = cli.auth.accounts === undefined ? {} : { accounts: cli.auth.accounts };
      return offerAppSignIn({
        ...cli,
        status: "available" as const,
        auth: {
          ...(login !== undefined
            ? providerAuth({
                status: "authenticated",
                account: login,
                host: "github.com",
                detail: savedToken
                  ? "Using the token saved in Settings; it overrides GH_TOKEN and the gh login."
                  : signedIn
                    ? `Signed in with ${appName}.`
                    : `Using ${variable} from the server environment; it overrides the account chosen in Settings.`,
              })
            : Result.isFailure(viewer) && viewer.failure._tag !== "GitHubApiAuthenticationError"
              ? providerAuth({
                  status: "unknown",
                  host: "github.com",
                  detail: `Could not check ${savedToken || signedIn ? tokenSource : `the token in ${tokenSource}`}: ${viewer.failure.message}`,
                })
              : providerAuth({
                  status: "unauthenticated",
                  host: "github.com",
                  detail: savedToken
                    ? "GitHub refused the token saved in Settings. Replace or remove it in Settings → Source control & issues."
                    : signedIn
                      ? `GitHub refused the ${appName} sign-in. Sign in again in Settings → Source control & issues.`
                      : `GitHub refused the token in ${tokenSource}. Replace it, or unset it to use \`gh auth login\`.`,
                })),
          ...accounts,
        },
      } satisfies SourceControlProviderDiscoveryItem);
    }),
    // Claim disabled hosts so errors identify the setting.
    refineUnknownRemote: ({ context }) => {
      const url = URL.parse(context.provider.baseUrl);
      if (!url?.host) return Effect.succeed(null);
      const host = gitHubApiHostForRemote(context.remoteUrl) ?? url.host;
      // A timeout or keyring failure propagates: the registry does not keep that answer.
      return api.credential(host).pipe(
        Effect.as(true),
        Effect.catchTags({
          GitHubCliMissingError: () => Effect.succeed(false),
          GitHubHostDisabledError: () => Effect.succeed(true),
          GitHubNotSignedInError: () => Effect.succeed(false),
        }),
        Effect.map((known) =>
          known
            ? ({
                kind: SourceControlProviderKind.make("github"),
                name: host === "github.com" ? "GitHub" : "GitHub Self-Hosted",
                baseUrl: host === url.host ? context.provider.baseUrl : `https://${host}`,
              } as const)
            : null,
        ),
      );
    },
  } satisfies SourceControlManagedCliDiscoverySpec;
});

class GitHubFailure extends Schema.TaggedError<GitHubFailure>()("GitHubFailure", {
  detail: Schema.String,
  reason: Schema.optional(SourceControlFailureReason),
  cause: Schema.Defect(),
}) {}

class GitHubRepositoryLookupError extends Schema.TaggedError<GitHubRepositoryLookupError>()(
  "GitHubRepositoryLookupError",
  {
    userFacingDetail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const failure = (detail: string, cause?: unknown, reason?: SourceControlFailureReason) =>
  new GitHubFailure({ detail, cause, ...(reason === undefined ? {} : { reason }) });

// A gh login confirms a GitHub Enterprise Server whose hostname does not identify its provider.
const refineRepositoryIdentity: NonNullable<
  SourceControlProvider.SourceControlProvider["Service"]["refineRepositoryIdentity"]
> = Effect.fn("GitHubSourceControlProvider.refineRepositoryIdentity")(function* ({
  identity,
  resolveContext,
}) {
  if (!identity.rootPath || (identity.provider !== undefined && identity.provider !== "unknown"))
    return identity;
  const remote = parseGitRemoteHost(identity.locator.remoteUrl);
  if (remote === null) return identity;
  const context = yield* resolveContext({
    cwd: identity.rootPath,
    context: {
      provider: unknownRemoteProvider(remote),
      remoteName: identity.locator.remoteName,
      remoteUrl: identity.locator.remoteUrl,
    },
  });
  return context?.provider.kind === "github"
    ? { ...identity, provider: SourceControlProviderKind.make("github") }
    : identity;
});

const PULL_REQUEST_NOT_FOUND = "Pull request not found. Check the PR number or URL and try again.";
const REPOSITORY_NOT_FOUND = "Repository not found. Check the owner and name and try again.";
/** For lookups that name no pull request: only the repository can be what GitHub would not show. */
const repositoryUnreadable = (locator: GitHubRepositoryLocator) =>
  `GitHub could not find the repository ${locator.owner}/${locator.name} on ${locator.host}, or the credential cannot see it.`;
const isGitHubApiNotFoundError = Schema.is(GitHubRequestPolicy.GitHubApiNotFoundError);

function rateLimitReset(retryAt: number | undefined): string {
  return Option.match(Option.flatMap(Option.fromNullishOr(retryAt), DateTime.make), {
    onNone: () => "when the limit resets",
    onSome: (reset) => `at ${DateTime.formatIso(reset).slice(0, 19).replace("T", " ")} UTC`,
  });
}

function fromGitHubApiError(
  error: GitHubRequestPolicy.GitHubApiError,
  notFound = PULL_REQUEST_NOT_FOUND,
): GitHubFailure {
  switch (error._tag) {
    case "GitHubCliMissingError":
      return failure(
        GitHubCredentials.isGitHubDotCom(error.host)
          ? "No GitHub credential on the server. Set GH_TOKEN, or install the GitHub CLI and run `gh auth login`."
          : GitHubCredentials.missingCredentialMessage(error.host),
        error,
        "missing-tool",
      );
    case "GitHubNotSignedInError":
    case "GitHubHostDisabledError":
    case "SettingsSecretUnresolvedError":
      return failure(error.message, error, "unauthenticated");
    case "GitHubApiAuthenticationError":
      return failure(
        GitHubCredentials.isGitHubDotCom(error.host) &&
          error.credential !== "settings" &&
          error.credential !== "env"
          ? "GitHub is not authenticated. Run `gh auth login` (or set GH_TOKEN) and retry."
          : GitHubRequestPolicy.refusedCredentialMessage(error.host, error.credential),
        error,
        "unauthenticated",
      );
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return failure(
        `GitHub API rate limit exceeded. Requests resume ${rateLimitReset(error.retryAt)}.`,
        error,
        "rate-limited",
      );
    case "GitHubApiNotFoundError":
      return failure(
        error.accessHint === undefined
          ? notFound
          : `${notFound} ${error.accessHint} ${GitHubCredentials.ACCESS_HINT_STAKES}`,
        error,
        "not-found",
      );
    case "GitHubApiResponseError":
      return failure(
        error.message.trim() || "GitHub request failed.",
        error,
        // 422 is GitHub's validation refusal: no commits between the branches, an unknown base or head.
        GitHubRequestPolicy.isForbiddenResponse(error)
          ? "forbidden"
          : error.status === 422
            ? "invalid"
            : undefined,
      );
    case "GitHubApiRequestError":
      return failure(error.message.trim() || "GitHub request failed.", error, "unreachable");
    case "GitHubCliFailedError":
    case "GitHubCliOutdatedError":
    case "GitHubCliTimeoutError":
    case "GitHubAppSessionError":
      return failure(error.message.trim() || "GitHub request failed.", error);
  }
}

const notFound = (cause: string) => failure(PULL_REQUEST_NOT_FOUND, new Error(cause));

const RawRepositorySchema = Schema.Struct({
  full_name: TrimmedNonEmptyString,
  html_url: TrimmedNonEmptyString,
  ssh_url: TrimmedNonEmptyString,
  default_branch: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeRawRepository = decodeJsonResult(RawRepositorySchema);
const decodeRepositoryId = decodeJsonResult(Schema.Struct({ id: Schema.Number }));

function repositoryCloneUrls(
  raw: typeof RawRepositorySchema.Type,
): SourceControlRepositoryCloneUrls {
  return { nameWithOwner: raw.full_name, url: raw.html_url, sshUrl: raw.ssh_url };
}

const decodeViewerLogin = decodeJsonResult(Schema.Struct({ login: TrimmedNonEmptyString }));

const decodeJsonBody = decodeJsonResult(Schema.Unknown);
const decodeRestPullRequests = decodeJsonResult(Schema.Array(Schema.Unknown));
const decodeRestPullRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    number: Schema.Number,
    title: Schema.String,
    html_url: Schema.String,
    state: Schema.String,
    draft: Schema.optional(Schema.Boolean),
    merged_at: Schema.NullOr(Schema.String),
    closed_at: Schema.NullOr(Schema.String),
    updated_at: Schema.String,
    base: Schema.Struct({ ref: Schema.String, repo: Schema.Struct({ full_name: Schema.String }) }),
    head: Schema.Struct({
      ref: Schema.String,
      sha: Schema.String,
      repo: Schema.NullOr(
        Schema.Struct({
          name: Schema.String,
          full_name: Schema.String,
          owner: Schema.Struct({ login: Schema.String, type: Schema.String }),
        }),
      ),
    }),
  }),
);

const decodeCreatedBase = Schema.decodeUnknownOption(
  Schema.Struct({
    base: Schema.Struct({
      ref: Schema.String,
      repo: Schema.Struct({ default_branch: Schema.String }),
    }),
  }),
);

/** Reshapes a REST pull request into the GraphQL node so both decode the same way. */
function restPullRequestNode(entry: unknown) {
  const pr = Option.getOrNull(decodeRestPullRequest(entry));
  if (pr === null) return null;
  return {
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    baseRefName: pr.base.ref,
    headRefName: pr.head.ref,
    headRefOid: pr.head.sha,
    state: pr.merged_at === null ? pr.state.toUpperCase() : "MERGED",
    isDraft: pr.draft === true,
    mergedAt: pr.merged_at,
    closedAt: pr.closed_at,
    updatedAt: pr.updated_at,
    isCrossRepository: pr.head.repo?.full_name !== pr.base.repo.full_name,
    headRepository: pr.head.repo && {
      name: pr.head.repo.name,
      nameWithOwner: pr.head.repo.full_name,
    },
    headRepositoryOwner: pr.head.repo && {
      __typename: pr.head.repo.owner.type,
      login: pr.head.repo.owner.login,
    },
  };
}

type PullRequestListState = "open" | "closed" | "merged" | "all";

const GRAPHQL_STATES: Record<
  PullRequestListState,
  NonNullable<PullRequestsByHead.Variables["states"]>
> = {
  open: ["OPEN"],
  closed: ["CLOSED"],
  merged: ["MERGED"],
  all: ["OPEN", "CLOSED", "MERGED"],
};
const REPOSITORY_ID_TTL = Duration.minutes(10);
const REPOSITORY_ID_FAILURE_TTL = Duration.seconds(30);

/** 50 lookups keeps responses near 0.5s at the same one-point cost as 100. */
const HEAD_LOOKUPS_PER_DOCUMENT = 50;
/** Git reads stagger background lookups by ~300ms; gather batches before spending quota. */
const HEAD_LOOKUP_BATCH_WINDOW = "50 millis";
const BACKGROUND_HEAD_LOOKUP_BATCH_WINDOW = "500 millis";
/** For heads matching 100 PRs each, 50 lookups approached GitHub's ~10s limit; 25 took ~7s. */
const BACKGROUND_HEAD_LOOKUPS_PER_DOCUMENT = 25;
const HEAD_LOOKUP_MAX_RESPONSE_BYTES = 16_000_000;
const OWNER_HEAD_SCAN_LIMIT = 100;

function trimmed(value: string): string | null {
  const text = value.trim();
  return text.length > 0 ? text : null;
}

/** Null isolates unusable PRs from the rest of a listing. */
function toPullRequestRecord(node: PullRequestNode): NormalizedGitHubPullRequestRecord | null {
  const title = trimmed(node.title);
  const url = trimmed(node.url);
  const baseRefName = trimAsciiWhitespace(node.baseRefName) || null;
  const headRefName = trimAsciiWhitespace(node.headRefName) || null;
  const updatedAt = DateTime.make(node.updatedAt);
  if (node.number < 1 || !title || !url || !baseRefName || !headRefName) return null;
  if (Option.isNone(updatedAt)) return null;
  return normalizeGitHubPullRequestRecord({
    ...node,
    title,
    url,
    baseRefName,
    headRefName,
    updatedAt: Option.some(DateTime.toUtc(updatedAt.value)),
  });
}

function restPullRequestRecord(entry: unknown): NormalizedGitHubPullRequestRecord | null {
  const node = Option.getOrNull(decodePullRequestNode(restPullRequestNode(entry)));
  return node === null ? null : toPullRequestRecord(node);
}

export function pullRequestCheckoutBranchName(input: {
  readonly headRefName: string;
  readonly headOwner: string | null;
  readonly isCrossRepository: boolean;
  readonly defaultBranch: string | null;
}): string {
  return input.isCrossRepository &&
    input.headOwner !== null &&
    input.defaultBranch !== null &&
    input.headRefName === input.defaultBranch
    ? `${input.headOwner}/${input.headRefName}`
    : input.headRefName;
}

const contextHost = (context: SourceControlProvider.SourceControlProviderContext | undefined) =>
  context === undefined ? undefined : new URL(context.provider.baseUrl).host;

export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const process = sourceControlHost.process;
  const environment = yield* HostProcess.Environment;
  const git = sourceControlHost.git;
  const shouldDisableBus = yield* makeShouldDisableGhBus;
  const invocation = yield* resolveSelfInvocation().pipe(Effect.provide(NodePath.layer));
  const fileSystem = yield* FileSystem.FileSystem;

  const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
    process.run({
      operation: "GitHubSourceControlProvider.resolveRepository",
      command: "git",
      args,
      cwd,
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    });

  const readRemotes = (cwd: string) =>
    Effect.all([
      gitRead(cwd, ["remote", "-v"]),
      gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
    ]).pipe(
      Effect.orElseSucceed(() => [null, null] as const),
      Effect.map(([remotes, resolved]) => ({
        remotes: remotes?.exitCode === 0 ? remotes.stdout : "",
        resolved: resolved?.exitCode === 0 ? resolved.stdout : "",
        // `git config` exits 1 when no remote is marked.
        complete: remotes?.exitCode === 0 && resolved !== null && resolved.exitCode <= 1,
      })),
    );

  type Remotes = Effect.Success<ReturnType<typeof readRemotes>>;
  const remotesByLookup = new WeakMap<object, Remotes>();
  /** Only the first listing takes them: a later one follows a request, and git may have changed. */
  const takeLookupRemotes = Effect.map(SourceControlProvider.BranchLookup, (lookup) => {
    if (lookup === null) return undefined;
    const remotes = remotesByLookup.get(lookup);
    remotesByLookup.delete(lookup);
    return remotes;
  });

  const resolveRepository = Effect.fn("GitHubSourceControlProvider.resolveRepository")(
    function* (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      readonly context?: SourceControlProvider.SourceControlProviderContext | undefined;
      readonly remotes?: Remotes | undefined;
    }) {
      const envRepository = environment.GH_REPO?.trim();
      const hostHint = input.host ?? contextHost(input.context);
      const defaultHost = (hostHint ?? environment.GH_HOST ?? "github.com").toLowerCase();
      if (envRepository) {
        const locator = parseGitHubRepositorySelector(envRepository, defaultHost);
        if (locator !== null) return locator;
      }
      const { host, locator } = resolveGitHubRepository({
        ...(input.remotes ?? (yield* readRemotes(input.cwd))),
        hostHint,
        defaultHost,
      });
      if (locator !== null) return locator;
      if (input.context) {
        const remote = normalizeGitRemoteUrl(input.context.remoteUrl);
        const fallback = parseGitHubRepositorySelector(
          `${host}/${remote.slice(remote.indexOf("/") + 1)}`,
          host,
        );
        if (fallback !== null) return fallback;
      }
      return yield* failure(
        `No GitHub repository on ${host} was found among this checkout's git remotes.`,
      );
    },
  );

  const client = yield* GraphQLClient.make(
    GraphQLGroup.make(LenientPullRequestsByHead, PullRequestByNumber).middleware(
      GitHubGraphQlClient.GitHubGraphQlAuth,
    ),
  ).pipe(Effect.provide(GitHubGraphQlClient.layer));

  const graphqlRead = <A, E, R>(
    target: GitHubGraphQlClient.GitHubGraphQlTarget["Service"],
    decodeDetail: string,
    effect: Effect.Effect<A, E, R>,
    notFoundDetail?: string,
  ) =>
    effect.pipe(
      GitHubGraphQlClient.call(target),
      Effect.mapError((error) =>
        GraphQLClientError.isGraphQLClientError(error)
          ? failure(decodeDetail, error)
          : fromGitHubApiError(error as GitHubRequestPolicy.GitHubApiError, notFoundDetail),
      ),
    );

  const rest = (input: GitHubRest.GitHubRestInput, notFoundDetail?: string) =>
    api.rest(input).pipe(Effect.mapError((error) => fromGitHubApiError(error, notFoundDetail)));

  /** Runs `effect` as the account Settings choose for the repository. */
  const asAccountOf = <A, E, R>(
    locator: Pick<GitHubRepositoryLocator, "host" | "owner" | "name">,
    effect: Effect.Effect<A, E, R>,
  ) =>
    api.withRepositoryAccount(
      { host: locator.host, repository: `${locator.owner}/${locator.name}` },
      effect,
    );

  // Batch by host/credential; isolate missing repositories and interactive/background reserves.
  const headResolver = GraphQLResolver.aliased(client.PullRequestsByHead, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(HEAD_LOOKUPS_PER_DOCUMENT));
  const interactiveHeadResolver = headResolver.pipe(
    RequestResolver.setDelay(HEAD_LOOKUP_BATCH_WINDOW),
  );
  const backgroundHeadResolver = headResolver.pipe(
    RequestResolver.batchN(BACKGROUND_HEAD_LOOKUPS_PER_DOCUMENT),
    RequestResolver.setDelay(BACKGROUND_HEAD_LOOKUP_BATCH_WINDOW),
  );

  const listByHead = Effect.fn("GitHubSourceControlProvider.listByHead")(function* (input: {
    readonly cwd: string;
    readonly headSelector: string;
    readonly state: PullRequestListState;
    readonly limit: number;
    readonly context?: SourceControlProvider.SourceControlProviderContext | undefined;
    readonly host?: string | undefined;
    readonly repository?: string | undefined;
    readonly remotes?: Remotes | undefined;
    readonly allowReserve: boolean;
    readonly base?: GitHubRepositoryLocator;
  }) {
    const base = input.base ?? (yield* resolveRepository(input));
    const locator =
      input.repository === undefined
        ? base
        : parseGitHubRepositorySelector(input.repository, base.host);
    if (locator === null) return yield* failure(`${input.repository} is not a GitHub repository.`);
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 100);
    const selector = trimAsciiWhitespace(input.headSelector);
    const ownerMatch = /^([^:/\s]+):([^\r\n]+)$/u.exec(selector);
    const headRefName = ownerMatch?.[2] ?? selector;
    if (ownerMatch) {
      // GraphQL cannot filter heads by owner, and names like a fork's `main` match thousands.
      const query = new URLSearchParams({
        head: `${ownerMatch[1]}:${headRefName}`,
        state: input.state === "all" || input.state === "open" ? input.state : "closed",
        sort: "created",
        direction: "desc",
        per_page: String(OWNER_HEAD_SCAN_LIMIT),
      });
      const response = yield* asAccountOf(
        locator,
        rest(
          {
            host: locator.host,
            operation: "listPullRequestsByHead",
            allowReserve: input.allowReserve,
            path: `repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.name)}/pulls?${query}`,
          },
          repositoryUnreadable(locator),
        ),
      );
      const decoded = decodeRestPullRequests(response.body);
      if (Result.isFailure(decoded)) {
        return yield* failure("GitHub returned an invalid change request list.", decoded.failure);
      }
      return decoded.success
        .flatMap((entry) => restPullRequestRecord(entry) ?? [])
        .filter((row) => input.state === "all" || row.state === input.state)
        .slice(0, limit);
    }
    const result = yield* asAccountOf(
      locator,
      graphqlRead(
        {
          host: locator.host,
          operation: "listPullRequestsByHead",
          allowReserve: input.allowReserve,
          // 50 default-branch lookups can each match 100 fork PRs and exceed the usual cap.
          maxResponseBytes: HEAD_LOOKUP_MAX_RESPONSE_BYTES,
        },
        "GitHub returned an invalid change request list.",
        GraphQLResolver.request(
          {
            owner: locator.owner,
            name: locator.name,
            head: headRefName,
            states: GRAPHQL_STATES[input.state],
            first: limit,
          },
          input.allowReserve ? interactiveHeadResolver : backgroundHeadResolver,
        ),
        repositoryUnreadable(locator),
      ),
    );
    if (result.repository === null) {
      return yield* fromGitHubApiError(
        new GitHubRequestPolicy.GitHubApiNotFoundError({
          host: locator.host,
          operation: "listPullRequestsByHead",
        }),
        repositoryUnreadable(locator),
      );
    }
    return (result.repository.pullRequests.nodes ?? []).flatMap((entry) => {
      const node = Option.getOrNull(decodePullRequestNode(entry));
      const record = node === null ? null : toPullRequestRecord(node);
      return record === null ? [] : [record];
    });
  });

  const readPullRequest = Effect.fn("GitHubSourceControlProvider.readPullRequest")(
    function* (input: {
      readonly cwd: string;
      readonly reference: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext | undefined;
      readonly host?: string | undefined;
    }) {
      const parsed = parsePullRequestReference(input.reference);
      const locator = parsed.kind === "url" ? parsed.locator : yield* resolveRepository(input);
      if (parsed.kind === "branch") {
        // `gh pr view <branch>` prefers an open pull request, then the newest of any state.
        const lookup = (state: PullRequestListState) =>
          listByHead({
            cwd: input.cwd,
            base: locator,
            headSelector: parsed.headSelector,
            state,
            limit: 1,
            host: input.host,
            context: input.context,
            allowReserve: true,
          });
        const [open] = yield* lookup("open");
        const found = open ?? (yield* lookup("all"))[0];
        if (found === undefined) return yield* notFound("No pull request has this head branch.");
        return { record: found, locator };
      }
      const decodeDetail = "GitHub returned an invalid pull request.";
      const result = yield* asAccountOf(
        locator,
        graphqlRead(
          { host: locator.host, operation: "getPullRequest", allowReserve: true },
          decodeDetail,
          client.PullRequestByNumber({
            owner: locator.owner,
            name: locator.name,
            number: parsed.number,
          }),
        ),
      );
      const node = result.repository?.pullRequest;
      if (node == null) return yield* notFound("The pull request does not exist.");
      const record = toPullRequestRecord(node);
      if (record === null)
        return yield* failure(decodeDetail, new Error("Malformed pull request."));
      return { record, locator };
    },
  );

  const readRepository = Effect.fn("GitHubSourceControlProvider.readRepository")(function* (
    locator: GitHubRepositoryLocator,
  ) {
    const response = yield* asAccountOf(
      locator,
      rest(
        {
          host: locator.host,
          operation: "getRepository",
          path: `repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.name)}`,
          allowReserve: true,
        },
        REPOSITORY_NOT_FOUND,
      ),
    );
    const decoded = decodeRawRepository(response.body);
    if (Result.isFailure(decoded)) {
      return yield* failure("GitHub returned an invalid repository.", decoded.failure);
    }
    return decoded.success;
  });

  // GitHub serves a renamed repository under its old name too, with the same id.
  const repositoryIds = yield* Cache.makeWith(
    (key: string) => {
      const [host = "", owner = "", name = ""] = key.split("/");
      return rest({
        host,
        operation: "getRepository",
        path: `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
        allowReserve: true,
      }).pipe(
        Effect.flatMap((response) => {
          const decoded = decodeRepositoryId(response.body);
          return Result.isSuccess(decoded)
            ? Effect.succeed(decoded.success.id)
            : Effect.fail(failure("GitHub returned an invalid repository.", decoded.failure));
        }),
      );
    },
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? REPOSITORY_ID_TTL : REPOSITORY_ID_FAILURE_TTL),
    },
  );
  const sameRepository = (host: string, left: string, right: string) =>
    Effect.all([
      Cache.get(repositoryIds, `${host}/${left}`),
      Cache.get(repositoryIds, `${host}/${right}`),
    ]).pipe(
      Effect.map(([a, b]) => a === b),
      Effect.orElseSucceed(() => false),
    );

  const readViewerLogin = Effect.fn("GitHubSourceControlProvider.readViewerLogin")(function* (
    host: string,
  ) {
    const response = yield* rest({
      host,
      operation: "getViewer",
      path: "user",
      allowReserve: true,
    });
    const decoded = decodeViewerLogin(response.body);
    if (Result.isFailure(decoded)) {
      return yield* failure("GitHub request failed.", decoded.failure);
    }
    return decoded.success.login;
  });

  // Keep paths, argv and stderr in cause; expose only a fixed checkout error to clients.
  const gitFailure = (cause: unknown) =>
    failure("The pull request could not be checked out with git.", cause);

  const runGit = (cwd: string, operation: string, args: ReadonlyArray<string>) =>
    git.execute({
      operation: `GitHubSourceControlProvider.checkoutPullRequest.${operation}`,
      cwd,
      args,
    });

  const checkoutPullRequest = Effect.fn("GitHubSourceControlProvider.checkoutPullRequest")(
    function* (input: {
      readonly cwd: string;
      readonly reference: string;
      readonly force?: boolean;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
    }) {
      const { record: pullRequest, locator: base } = yield* readPullRequest(input);
      const baseNameWithOwner = `${base.owner}/${base.name}`.toLowerCase();
      const headNameWithOwner = pullRequest.headRepositoryNameWithOwner ?? null;
      const isCrossRepository =
        pullRequest.isCrossRepository ??
        (headNameWithOwner !== null && headNameWithOwner.toLowerCase() !== baseNameWithOwner);
      const headOwner =
        pullRequest.headRepositoryOwnerLogin ?? headNameWithOwner?.split("/")[0] ?? null;

      const remotes = yield* gitRead(input.cwd, ["remote", "-v"]).pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
        Effect.mapError(gitFailure),
      );
      const remoteFor = (nameWithOwner: string) =>
        parseFetchRemotes(remotes).find(
          (remote) =>
            (gitHubApiHostForRemote(remote.url) ??
              normalizeGitRemoteUrl(remote.url).split("/")[0]) === base.host &&
            normalizeGitRemoteUrl(remote.url).split("/").slice(1).join("/") ===
              nameWithOwner.toLowerCase(),
        )?.name ?? null;
      const baseRemote = Effect.suspend(() => {
        const known = remoteFor(baseNameWithOwner);
        return known === null ? git.resolvePrimaryRemoteName(input.cwd) : Effect.succeed(known);
      });
      // Avoid resetting the default branch; prefix colliding forks and fail if it is unknown.
      const defaultBranch = isCrossRepository
        ? yield* readRepository(base).pipe(
            Effect.map((repository) => repository.default_branch ?? null),
          )
        : null;
      const localBranch = pullRequestCheckoutBranchName({
        headRefName: pullRequest.headRefName,
        headOwner,
        isCrossRepository,
        defaultBranch,
      });

      const headRemote = Effect.gen(function* () {
        if (!isCrossRepository) return yield* baseRemote;
        if (headNameWithOwner === null) return yield* failure("The fork is gone.");
        const known = remoteFor(headNameWithOwner);
        if (known !== null) return known;
        const [owner, name] = headNameWithOwner.split("/");
        // A private fork is visible to whoever can see the repository it was opened against.
        const fork = yield* asAccountOf(
          base,
          readRepository({ host: base.host, owner: owner!, name: name! }),
        );
        // Git fetches from a remote's first URL; `config --get` returns the last of several, and
        // `git remote -v` applies `insteadOf` rewrites.
        const originUrl = yield* runGit(input.cwd, "readOriginUrl", [
          "config",
          "--get-all",
          "remote.origin.url",
        ]).pipe(
          Effect.map((result) => result.stdout.split("\n", 1)[0]?.trim() || null),
          Effect.orElseSucceed(() => null),
        );
        return yield* git.ensureRemote({
          cwd: input.cwd,
          preferredName: headOwner ?? "fork",
          url: originUrl !== null && isSshRemoteUrl(originUrl) ? fork.ssh_url : fork.html_url,
        });
      });

      const exists = (yield* git
        .listLocalBranchNames(input.cwd)
        .pipe(Effect.mapError(gitFailure))).includes(localBranch);

      const target = yield* Effect.gen(function* () {
        const remoteName = yield* headRemote;
        yield* git.fetchRemoteTrackingBranch({
          cwd: input.cwd,
          remoteName,
          remoteBranch: pullRequest.headRefName,
        });
        return {
          ref: `refs/remotes/${remoteName}/${pullRequest.headRefName}`,
          upstream: { remoteName, remoteBranch: pullRequest.headRefName },
        };
      }).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            yield* runGit(input.cwd, "fetchPullRef", [
              "fetch",
              "--quiet",
              "--no-tags",
              "--",
              yield* baseRemote,
              `refs/pull/${pullRequest.number}/head`,
            ]);
            const { commitSha } = yield* git.resolveCommit({
              cwd: input.cwd,
              revision: "FETCH_HEAD",
            });
            return { ref: commitSha, upstream: null };
          }),
        ),
        Effect.mapError(gitFailure),
      );

      yield* Effect.gen(function* () {
        if (!exists) {
          yield* git.createBranch({ cwd: input.cwd, branch: localBranch, startPoint: target.ref });
        }
        yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
        if (exists) {
          yield* runGit(
            input.cwd,
            "sync",
            input.force === true
              ? ["reset", "--hard", "--quiet", target.ref]
              : ["merge", "--ff-only", "--quiet", target.ref],
          );
        }
        // Set tracking after sync succeeds so a failed checkout preserves the existing upstream.
        if (target.upstream !== null) {
          yield* git.setBranchUpstream({ cwd: input.cwd, branch: localBranch, ...target.upstream });
        }
      }).pipe(Effect.mapError(gitFailure));
    },
  );

  const providerError =
    (
      operation: string,
      cwd: string,
      context?: { readonly reference?: string; readonly repository?: string },
    ) =>
    (error: GitHubFailure) =>
      new SourceControlProviderError({
        provider: SourceControlProviderKind.make("github"),
        operation,
        cwd,
        ...(context?.reference === undefined
          ? {}
          : {
              reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                context.reference,
              ),
            }),
        ...(context?.repository === undefined
          ? {}
          : {
              repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                context.repository,
              ),
            }),
        ...(error.reason === undefined ? {} : { reason: error.reason }),
        detail: error.detail,
        cause: error.cause,
      });

  const readLinkSubject = Effect.fn("GitHubSourceControlProvider.readLinkSubject")(function* (
    input: { readonly cwd: string; readonly url: URL },
    repository: string,
    endpoint: string,
  ) {
    // The deadline covers choosing the account too, which can ask `gh` for a token.
    const result = yield* api
      .withRepositoryAccount(
        { host: input.url.host, repository },
        api.rest({
          host: input.url.host,
          operation: "resolveLink",
          path: endpoint,
          maxResponseBytes: 1_000_000,
        }),
      )
      .pipe(
        Effect.timeout("3 seconds"),
        Effect.mapError(
          (cause) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("github"),
              operation: "resolveLink",
              cwd: input.cwd,
              detail: "The linked subject could not be read.",
              cause,
            }),
        ),
      );
    const subject = yield* decodeLinkSubject(result.body).pipe(
      Effect.mapError(
        (cause) =>
          new SourceControlProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "resolveLink.decode",
            cwd: input.cwd,
            detail: "The linked subject could not be read.",
            cause,
          }),
      ),
    );
    return { title: subject.title, body: subject.body ?? null };
  });

  const lookupChangeRequest = (input: SourceControlProvider.ChangeRequestLookup) =>
    readPullRequest({ ...input, host: contextHost(input.context) }).pipe(
      Effect.mapError(providerError("getChangeRequest", input.cwd, { reference: input.reference })),
    );

  const loginHelper = Effect.fnUntraced(function* (repository: string, push = false) {
    // An app session can serve API reads, but Git needs the selected personal login.
    const held = yield* api.credential("github.com", { personal: true, repository }).pipe(
      Effect.catchTags({
        GitHubCliMissingError: () => Effect.succeed(null),
        GitHubCliOutdatedError: () => Effect.succeed(null),
        GitHubNotSignedInError: ({ account }) =>
          Effect.succeed({ passedOver: account, namedLogin: undefined, account: undefined }),
        GitHubHostDisabledError: () => Effect.succeed(null),
      }),
      Effect.mapError((cause) => {
        const account =
          cause._tag === "GitHubCliTimeoutError" || cause._tag === "GitHubCliFailedError"
            ? cause.account
            : undefined;
        return new SourceControlProvider.GitCredentialLookupError({
          cause,
          ...(account && LOGIN.test(account) ? { account } : {}),
        });
      }),
    );
    // gh answers a locked keyring like a login it never had. Publishing as whoever is next
    // would be worse than stopping.
    const passedOver = held?.passedOver;
    if (push && passedOver !== undefined)
      return yield* new SourceControlProvider.GitCredentialLookupError(
        LOGIN.test(passedOver) ? { account: passedOver } : {},
      );
    if (!held?.namedLogin) return null;
    const account = held.account;
    if (!account || !LOGIN.test(account))
      return yield* new SourceControlProvider.GitCredentialLookupError();
    const args = ["__github-git-credential", account];
    // Git runs the helper in the worktree, where Windows searches before PATH for a bare name.
    if ((yield* HostProcess.Platform) === "win32") {
      const resolve = yield* SpawnExecutableResolution;
      const executable = yield* Effect.promise(async () =>
        resolve("gh.exe", "win32", { ...environment, PATHEXT: ".EXE" }),
      );
      if (!isWindowsGhExecutable(executable))
        return yield* new SourceControlProvider.GitCredentialLookupError({ account });
      args.push(executable);
    }
    const bus = (yield* shouldDisableBus()) ? "DBUS_SESSION_BUS_ADDRESS=disabled: " : "";
    const command = [invocation.command, ...selfInvocationArgs(invocation, args)]
      .map((value) => `'${value.replaceAll("'", `'"'"'`)}'`)
      .join(" ");
    return {
      account,
      command: `!f() { test "$1" = get || return 0; ${bus}ELECTRON_RUN_AS_NODE=1 ${command}; }; f`,
    };
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind: SourceControlProviderKind.make("github"),
    gitCredentialHelper: Effect.fn("GitHubSourceControlProvider.gitCredentialHelper")(
      function* (url, push) {
        const repository = SourceControlProvider.httpsCredentialRepository(url, "github.com");
        return repository ? yield* loginHelper(repository, push) : null;
      },
    ),
    withChangeRequestCheckout: Effect.fn("GitHubSourceControlProvider.withChangeRequestCheckout")(
      function* <A, E, R>(
        input: SourceControlProvider.ChangeRequestLookup,
        checkout: (request: ChangeRequest) => Effect.Effect<A, E, R>,
      ) {
        const { record, locator } = yield* lookupChangeRequest(input);
        const request = toChangeRequest(record);
        const parsed = parsePullRequestReference(request.url);
        if (
          locator.host !== "github.com" ||
          parsed.kind !== "url" ||
          parsed.locator.host !== locator.host
        )
          return yield* checkout(request);
        // GitHub redirects old names and returns the canonical PR URL. Keep the account
        // that resolved the original name for both aliases and the PR's fork.
        const base = `${locator.owner}/${locator.name}`.toLowerCase();
        const canonicalPath = `${parsed.locator.owner}/${parsed.locator.name}`;
        const canonical = canonicalPath.toLowerCase();
        const canonicalUrl = `https://github.com/${canonicalPath}`;
        const head = request.headRepositoryNameWithOwner?.toLowerCase();
        return yield* asAccountOf(
          locator,
          Effect.provideService(
            checkout(request),
            SourceControlProvider.FetchCredentialHelper,
            Effect.fnUntraced(function* (url: string) {
              const repository = SourceControlProvider.httpsCredentialRepository(url, "github.com");
              if (repository !== base && repository !== canonical && repository !== head)
                return null;
              const login = yield* loginHelper(base);
              if (
                !login ||
                repository !== base ||
                base === canonical ||
                SourceControlProvider.httpsCredentialRepository(canonicalUrl, "github.com") !==
                  canonical
              )
                return login;
              return { ...login, redirectUrls: [canonicalUrl, `${canonicalUrl}.git`] };
            }),
          ),
        );
      },
    ),
    refineRepositoryIdentity,
    resolveRemoteWebHost: Effect.fn("GitHubSourceControlProvider.resolveRemoteWebHost")(
      ({ context }) => Effect.succeed(gitHubApiHostForRemote(context.remoteUrl)),
    ),
    // GitHub matches bare heads; read a full page to disambiguate forks by owner. A default branch
    // collides with most forks, so its owner-qualified lookup has GitHub filter by owner instead.
    headBranchProbe: ({ headSelectors, ownerHeadSelector }) => ({
      headSelectors: ownerHeadSelector
        ? [ownerHeadSelector]
        : headSelectors.filter((selector) => !selector.includes(":")),
      limit: 100,
      batches: !ownerHeadSelector,
    }),
    readChangeRequestTemplate: Effect.fn("GitHubSourceControlProvider.readChangeRequestTemplate")(
      function ({ cwd, treeish }) {
        return GitHubChangeRequestTemplate.detect(cwd, treeish, git.execute);
      },
    ),
    // `createChangeRequest` targets what `resolveRepository` picks: GH_REPO when it parses, else
    // gh's pick among the checkout's remotes, led by the one `gh repo set-default` marked
    // (`gh-resolved`). An HTTPS remote keeps a non-default port in the context's host, and the
    // mark is then ignored.
    createsChangeRequestsIn: Effect.fn("GitHubSourceControlProvider.createsChangeRequestsIn")(
      function* ({ cwd, context, repository }) {
        const host = URL.canParse(context.provider.baseUrl)
          ? new URL(context.provider.baseUrl).host
          : null;
        const target = repository?.toLowerCase();
        const fromEnvironment = parseGitHubRepositorySelector(
          environment.GH_REPO ?? "",
          host ?? "",
        );
        if (fromEnvironment !== null) {
          const { host: targetHost, owner, name } = fromEnvironment;
          if (
            host === null ||
            target === undefined ||
            !URL.canParse(`https://${targetHost}`) ||
            new URL(`https://${targetHost}`).host !== host
          ) {
            return false;
          }
          const selected = `${owner}/${name}`.toLowerCase();
          return selected === target || (yield* sameRepository(host, selected, target));
        }
        const remotes = yield* readRemotes(cwd);
        const lookup = yield* SourceControlProvider.BranchLookup;
        if (lookup !== null) {
          if (remotes.complete) remotesByLookup.set(lookup, remotes);
          else remotesByLookup.delete(lookup);
        }
        const { locator } = resolveGitHubRepository({
          ...remotes,
          hostHint: host ?? undefined,
          defaultHost: host ?? "github.com",
        });
        return locator === null || `${locator.owner}/${locator.name}`.toLowerCase() === target;
      },
    ),
    // `gh pr create` run in the checkout, as an agent in a T3 worktree often does, takes its base
    // from this key.
    recordBranchBase: Effect.fn("GitHubSourceControlProvider.recordBranchBase")(function ({
      cwd,
      branch,
      baseBranch,
    }) {
      return git
        .writeConfigValue({ cwd, key: `branch.${branch}.gh-merge-base`, value: baseBranch })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not record the branch base for gh", { cause }),
          ),
        );
    }),
    resolveLink: (input) => {
      // Automatic enrichment must not send ambient CLI credentials to a host from message text.
      if (input.url.host !== "github.com") return undefined;
      const match = /^\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/([1-9]\d*)(?:\/.*)?$/.exec(
        input.url.pathname,
      );
      if (!match) return undefined;
      return readLinkSubject(
        input,
        `${match[1]}/${match[2]}`,
        `repos/${match[1]}/${match[2]}/issues/${match[3]}`,
      );
    },
    listChangeRequests: Effect.fn("GitHubSourceControlProvider.listChangeRequests")(
      function (input) {
        // Background branch refreshes also look up open PRs. Only user actions may use the reserve.
        return Effect.all([SourceControlRateLimit.Interactive, takeLookupRemotes]).pipe(
          Effect.flatMap(([allowReserve, remotes]) =>
            listByHead({
              cwd: input.cwd,
              headSelector: input.headSelector,
              state: input.state,
              limit: input.limit ?? (input.state === "open" ? 1 : 20),
              host: contextHost(input.context),
              context: input.context,
              repository: input.repository,
              remotes,
              allowReserve,
            }),
          ),
          Effect.map((records) => records.map(toChangeRequest)),
          Effect.mapError(
            providerError("listChangeRequests", input.cwd, { reference: input.headSelector }),
          ),
        );
      },
    ),
    getChangeRequest: Effect.fn("GitHubSourceControlProvider.getChangeRequest")(function (input) {
      return lookupChangeRequest(input).pipe(Effect.map(({ record }) => toChangeRequest(record)));
    }),
    createsDraftChangeRequests: true,
    refusesDuplicateChangeRequests: true,
    createChangeRequest: Effect.fn("GitHubSourceControlProvider.createChangeRequest")(
      function* (input) {
        const locator = yield* resolveRepository(input);
        const body = yield* fileSystem
          .readFileString(input.bodyFile)
          .pipe(
            Effect.mapError((cause) =>
              failure("The pull request description could not be read.", cause),
            ),
          );
        const response = yield* asAccountOf(
          locator,
          rest(
            {
              host: locator.host,
              operation: "createPullRequest",
              method: "POST",
              allowReserve: true,
              path: `repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.name)}/pulls`,
              // Explicitly allow maintainer edits to match gh; the API default is undocumented.
              body: {
                base: input.baseRefName,
                head: input.headSelector,
                title: input.title,
                body,
                maintainer_can_modify: true,
                ...(input.draft === true ? { draft: true } : {}),
              },
            },
            repositoryUnreadable(locator),
          ),
        );
        // The pull request is open now, so a reply that cannot be read must not fail this.
        const decoded = decodeJsonBody(response.body);
        const record = Result.isSuccess(decoded) ? restPullRequestRecord(decoded.success) : null;
        if (record === null) return undefined;
        const base = Result.isSuccess(decoded)
          ? Option.getOrUndefined(decodeCreatedBase(decoded.success))?.base
          : undefined;
        return {
          ...toChangeRequest(record),
          ...(base === undefined
            ? {}
            : { intoDefaultBranch: base.ref === base.repo.default_branch }),
        };
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            providerError("createChangeRequest", input.cwd, { reference: input.headSelector }),
          ),
        ),
    ),
    getRepositoryCloneUrls: Effect.fn("GitHubSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const fallbackHost = (
          input.host ??
          (yield* resolveRepository(input).pipe(
            Effect.map((locator) => locator.host),
            Effect.orElseSucceed(() => environment.GH_HOST ?? "github.com"),
          ))
        ).toLowerCase();
        const bareName = input.repository.trim().replace(/\.git$/i, "");
        const locator =
          parseGitHubRepositorySelector(input.repository, fallbackHost) ??
          (/^[^/\s]+$/.test(bareName)
            ? {
                host: fallbackHost,
                owner: yield* readViewerLogin(fallbackHost),
                name: bareName,
              }
            : null);
        if (locator === null) {
          const detail = "Repositories are named owner/name.";
          return yield* failure(
            detail,
            new GitHubRepositoryLookupError({ userFacingDetail: detail }),
          );
        }
        return repositoryCloneUrls(
          yield* readRepository(locator).pipe(
            Effect.mapError((error) => {
              if (!isGitHubApiNotFoundError(error.cause)) return error;
              const detail = SourceControlProvider.repositoryNotFoundDetail(
                `${locator.owner}/${locator.name}`,
              );
              return failure(
                detail,
                new GitHubRepositoryLookupError({ userFacingDetail: detail, cause: error.cause }),
              );
            }),
          ),
        );
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            providerError("getRepositoryCloneUrls", input.cwd, {
              repository: input.repository,
            }),
          ),
        ),
    ),
    createRepository: Effect.fn("GitHubSourceControlProvider.createRepository")(
      function* (input) {
        const locator = parseGitHubRepositorySelector(
          input.repository,
          (environment.GH_HOST ?? "github.com").toLowerCase(),
        );
        if (locator === null && input.repository.includes("/")) {
          const detail = "Repositories are named owner/name.";
          return yield* failure(
            detail,
            new GitHubRepositoryLookupError({ userFacingDetail: detail }),
          );
        }
        // An organization's repository is created by the account Settings choose for its owner.
        const asOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          locator === null
            ? effect
            : api.withRepositoryAccount({ host: locator.host, repository: locator.owner }, effect);
        const viewer = locator === null ? null : yield* asOwner(readViewerLogin(locator.host));
        const owner = locator?.owner ?? viewer;
        const name = locator?.name ?? input.repository.trim();
        const host = locator?.host ?? (environment.GH_HOST?.trim().toLowerCase() || "github.com");
        const isViewer = viewer !== null && owner?.toLowerCase() === viewer.toLowerCase();
        const response = yield* asOwner(
          rest(
            {
              host,
              operation: "createRepository",
              method: "POST",
              allowReserve: true,
              path:
                isViewer || owner === null
                  ? "user/repos"
                  : `orgs/${encodeURIComponent(owner)}/repos`,
              body: { name, private: input.visibility === "private" },
            },
            `No organization named ${owner ?? "that"} that this account can create repositories in.`,
          ),
        );
        const decoded = decodeRawRepository(response.body);
        if (Result.isFailure(decoded)) {
          return yield* failure("GitHub returned an invalid repository.", decoded.failure);
        }
        return repositoryCloneUrls(decoded.success);
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            providerError("createRepository", input.cwd, { repository: input.repository }),
          ),
        ),
    ),
    getDefaultBranch: Effect.fn("GitHubSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const locator = yield* resolveRepository({
          cwd: input.cwd,
          host: contextHost(input.context),
          context: input.context,
        });
        const repository = yield* readRepository(locator);
        const branch = trimAsciiWhitespace(repository.default_branch ?? "");
        return branch.length > 0 ? branch : null;
      },
      (effect, input) => effect.pipe(Effect.mapError(providerError("getDefaultBranch", input.cwd))),
    ),
    checkoutChangeRequest: Effect.fn("GitHubSourceControlProvider.checkoutChangeRequest")(
      function (input) {
        return checkoutPullRequest(input).pipe(
          Effect.mapError(
            providerError("checkoutChangeRequest", input.cwd, { reference: input.reference }),
          ),
        );
      },
    ),
  });
});
